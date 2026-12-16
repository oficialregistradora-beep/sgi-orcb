import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { getPool, query, queryOne } from '../../../src/server/db.ts';
import type { Ctx } from '../../../src/server/context.ts';
import { addMovement, createDeposit } from '../../../src/server/modules/prepaid.ts';
import {
  closingChecklist, downloadBook, generateDefinitive, signDeadline, getInstitution, importSigned, listBooks, previewBook, rectifyBook, saveInstitution, setPresentation, validateBook, zipMonth,
} from '../../../src/server/modules/books.ts';
import { readZip } from '../../../src/server/xlsx.ts';
import { verifyAuditChain } from '../../../src/server/audit.ts';
import { todayLocal } from '../../../src/domain/time.ts';
import { closePool, ctxFor, ids, makePerson, resetDatabase } from '../../helpers.ts';

// Central de Livros: PDF preliminar com marca d'água, definitivo só após o mês e com identificação completa,
// imutabilidade, retificação (nova versão), importação do PDF assinado fora do SGI e ZIP do mês. Dados fictícios.
const today = todayLocal();
const [ty, tm] = today.split('-').map(Number) as [number, number];
const prev = tm === 1 ? `${ty - 1}-12` : `${ty}-${String(tm - 1).padStart(2, '0')}`;
const current = today.slice(0, 7);
let cOwner: Ctx, cSubst: Ctx, cColab: Ctx;

/** Texto visível do PDF (descomprime os fluxos e decodifica as strings hexadecimais do pdf-lib). */
function pdfText(bytes: Uint8Array): string {
  const s = Buffer.from(bytes).toString('latin1');
  let out = '';
  for (const m of s.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    let body: string;
    try { body = inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1'); } catch { body = m[1]!; }
    for (const h of body.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out += `${Buffer.from(h[1]!, 'hex').toString('latin1')}\n`;
  }
  return out;
}
/** Simula a assinatura PAdES feita fora do SGI: atualização incremental anexada ao final do PDF original. */
const fakeSign = (pdf: Uint8Array) => Buffer.concat([Buffer.from(pdf),
  Buffer.from('\n99 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 100 200 300] /Contents <3082ABCDEF> >>\nendobj\n%%EOF\n', 'latin1')]);

beforeAll(async () => {
  await resetDatabase();
  const I = await ids();
  cOwner = await ctxFor((await makePerson({ name: 'Oficial', sectorId: I.sectors.DIR, jobId: I.jobs.oficial, roles: [{ roleId: I.roles.OFICIAL }], owner: true })).userId);
  cSubst = await ctxFor((await makePerson({ name: 'Substituta', sectorId: I.sectors.DIR, jobId: I.jobs.substituta, roles: [{ roleId: I.roles.SUBSTITUTA_LEGAL }] })).userId);
  cColab = await ctxFor((await makePerson({ name: 'Colab', sectorId: I.sectors.RI, jobId: I.jobs.escrevente, roles: [{ roleId: I.roles.COLABORADOR }] })).userId);
  const dep = await createDeposit(cSubst, { specialty: 'RI', protocol: '10.001', interestedName: 'Interessada Fictícia', receivedOn: `${prev}-10`, amountCents: 150000, method: 'PIX' });
  await addMovement(cSubst, dep, { kind: 'CONVERSAO', occurredOn: `${prev}-12`, amountCents: 90000, reference: 'Registro R.1 (fictício)' });
});
afterAll(closePool);

describe('Central de Livros', () => {
  it('só a administração acessa; a identificação da serventia é alterada só pela Oficial', async () => {
    await expect(previewBook(cColab, 'DEPOSITO_PREVIO', prev, null)).rejects.toThrow();
    await expect(listBooks(cColab, prev)).rejects.toThrow();
    await expect(saveInstitution(cSubst, { nome: 'Serventia Fictícia', cns: '00.000-0', comarca: 'Comarca X', municipio: 'Cidade/SC', titular: 'Titular Fictícia', cargo: 'Oficial Registradora' }))
      .rejects.toThrow(/Somente a Oficial/);
    await expect(saveInstitution(cOwner, { nome: 'Serventia Fictícia', cns: 'abc', comarca: 'Comarca X', municipio: 'Cidade/SC', titular: 'Titular Fictícia', cargo: 'Oficial Registradora' }))
      .rejects.toThrow(/CNS/);
  });

  it('preliminar tem marca d\'água, termos de abertura e encerramento e não é guardado', async () => {
    const p = await previewBook(cSubst, 'DEPOSITO_PREVIO', prev, null);
    expect(p.filename).toBe(`PRELIMINAR_LIVRO_DEPOSITO_PREVIO_${prev.replace('-', '_')}_CONSOLIDADO_V01.pdf`);
    const doc = await PDFDocument.load(p.bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(3);
    const t = pdfText(p.bytes);
    expect(t).toContain('DOCUMENTO PRELIMINAR');
    expect(t).toContain('TERMO DE ABERTURA');
    expect(t).toContain('TERMO DE ENCERRAMENTO');
    expect(t).toContain('10.001');
    expect(t).toMatch(/Identifica.{1,3}o da serventia incompleta/);
    expect((await queryOne<{ n: number }>(getPool(), 'SELECT count(*)::int AS n FROM book_documents'))!.n).toBe(0);
  });

  it('definitivo bloqueado sem identificação e com o mês em curso', async () => {
    const v = await validateBook(cOwner, 'DEPOSITO_PREVIO', prev, null);
    expect(v.blocked).toBe(true);
    await expect(generateDefinitive(cOwner, 'DEPOSITO_PREVIO', prev, null)).rejects.toThrow(/Identificação da serventia incompleta/);
    await saveInstitution(cOwner, { nome: 'Ofício de Registros Fictício', cns: '12.345-6', comarca: 'Comarca Fictícia', municipio: 'Cidade Fictícia/SC', titular: 'Titular Fictícia', cargo: 'Oficial Registradora' });
    expect((await getInstitution()).cns).toBe('12.345-6');
    expect((await validateBook(cOwner, 'DEPOSITO_PREVIO', prev, null)).blocked).toBe(false);
    await expect(generateDefinitive(cOwner, 'DEPOSITO_PREVIO', current, null)).rejects.toThrow(/ainda não terminou/);
    await expect(generateDefinitive(cSubst, 'DEPOSITO_PREVIO', prev, null)).rejects.toThrow();
    await expect(generateDefinitive(cOwner, 'LDARD', prev, 'RI')).rejects.toThrow(/consolidado/);
    await expect(generateDefinitive(cOwner, 'DEPOSITO_PREVIO', prev, 'RI')).rejects.toThrow(/livro único|é único/);
  });

  it('LDARD, Livro Caixa e Diário Resumido ficam bloqueados até a importação das receitas', async () => {
    for (const t of ['LDARD', 'LIVRO_CAIXA', 'DIARIO_RESUMIDO'] as const) {
      const v = await validateBook(cOwner, t, prev);
      expect(v.blocked).toBe(true);
      expect(v.issues.map((i) => i.message).join(' ')).toMatch(/receitas/i);
      await expect(generateDefinitive(cOwner, t, prev)).rejects.toThrow(/bloqueado/);
      const p = await previewBook(cOwner, t, prev);
      expect(pdfText(p.bytes)).toContain('DOCUMENTO PRELIMINAR');
    }
  });

  let dpId: string, rfId: string, dpV2: string;
  it('gera o definitivo, guarda com hash e é imutável; não gera outro sem retificação', async () => {
    dpId = await generateDefinitive(cOwner, 'DEPOSITO_PREVIO', prev, null, 'Livro 1');
    rfId = await generateDefinitive(cOwner, 'REGISTROS_FINANCEIROS', prev);
    const list = await listBooks(cSubst, prev);
    expect(list.map((b) => b.filename).sort()).toEqual([
      `LIVRO_DEPOSITO_PREVIO_${prev.replace('-', '_')}_CONSOLIDADO_V01.pdf`, `LIVRO_REGISTROS_FINANCEIROS_${prev.replace('-', '_')}_CONSOLIDADO_V01.pdf`]);
    expect(list.find((b) => b.id === dpId)).toMatchObject({ status: 'AGUARDANDO_ASSINATURA', version: 1, entries: 2 });
    const d = await downloadBook(cSubst, dpId, false);
    const t = pdfText(d.bytes);
    expect(t).not.toContain('DOCUMENTO PRELIMINAR');
    expect(t).toContain('12.345-6');
    expect(t).toContain('Livro nº Livro 1');
    await expect(generateDefinitive(cOwner, 'DEPOSITO_PREVIO', prev, null)).rejects.toThrow(/já tem versão definitiva/);
    await expect(query(getPool(), 'UPDATE book_documents SET pdf = $2 WHERE id = $1', [dpId, Buffer.from('%PDF-x')])).rejects.toThrow(/imutável/);
    await expect(query(getPool(), 'DELETE FROM book_documents WHERE id = $1', [dpId])).rejects.toThrow(/não é excluído/);
  });

  it('PDF assinado: aceita a assinatura incremental do mesmo PDF; recusa outro arquivo; registra a apresentação', async () => {
    const orig = (await downloadBook(cOwner, rfId, false)).bytes;
    await expect(importSigned(cOwner, rfId, { name: 'x.pdf', bytes: Buffer.from('não é pdf') }, {})).rejects.toThrow(/não é um PDF/);
    const other = (await downloadBook(cOwner, dpId, false)).bytes;
    await expect(importSigned(cOwner, rfId, { name: 'x.pdf', bytes: fakeSign(other) }, {})).rejects.toThrow(/não corresponde/);
    await expect(importSigned(cOwner, rfId, { name: 'x.pdf', bytes: Buffer.concat([Buffer.from(orig), Buffer.from('\n%%EOF\n')]) }, {})).rejects.toThrow(/assinatura digital/);
    await expect(setPresentation(cOwner, rfId, { status: 'APRESENTADO', date: today })).rejects.toThrow(/Importe o PDF assinado/);
    await expect(importSigned(cSubst, rfId, { name: 'x.pdf', bytes: fakeSign(orig) }, {})).rejects.toThrow();
    await importSigned(cOwner, rfId, { name: 'livro assinado.pdf', bytes: fakeSign(orig) }, { signer: 'Titular Fictícia', check: 'Aprovado no verificador (teste)' });
    await expect(importSigned(cOwner, rfId, { name: 'y.pdf', bytes: fakeSign(orig) }, {})).rejects.toThrow(/já foi importado/);
    await expect(query(getPool(), 'UPDATE book_documents SET signed_pdf = $2 WHERE id = $1', [rfId, Buffer.from('%PDF-y')])).rejects.toThrow(/não é substituído/);
    const s = await downloadBook(cOwner, rfId, true);
    expect(s.filename).toMatch(/_V01_ASSINADO\.pdf$/);
    expect(Buffer.from(s.bytes).equals(fakeSign(orig))).toBe(true);
    await setPresentation(cOwner, rfId, { status: 'APRESENTADO', date: today, ref: 'Procedimento 0001 (fictício)' });
    await setPresentation(cOwner, rfId, { status: 'VISADO', date: today });
    expect((await listBooks(cOwner, prev)).find((b) => b.id === rfId)).toMatchObject({ status: 'VISADO', presented_ref: 'Procedimento 0001 (fictício)', signed_by_name: 'Titular Fictícia' });
  });

  it('retificação gera V02 com motivo, preserva a V01 como substituída', async () => {
    await expect(rectifyBook(cSubst, dpId, 'Motivo qualquer')).rejects.toThrow();
    await expect(rectifyBook(cOwner, dpId, 'abc')).rejects.toThrow(/motivo/);
    await addMovement(cOwner, (await queryOne<{ id: string }>(getPool(), 'SELECT id FROM prepaid_deposits LIMIT 1'))!.id,
      { kind: 'POSTAGEM', occurredOn: `${prev}-20`, amountCents: 1000 });
    dpV2 = await rectifyBook(cOwner, dpId, 'Postagem lançada após a geração (teste)');
    const list = await listBooks(cOwner, prev);
    expect(list.find((b) => b.id === dpId)!.status).toBe('SUBSTITUIDO');
    expect(list.find((b) => b.id === dpV2)).toMatchObject({ version: 2, status: 'AGUARDANDO_ASSINATURA', entries: 3, rectify_reason: 'Postagem lançada após a geração (teste)' });
    await expect(rectifyBook(cOwner, dpId, 'Outra retificação')).rejects.toThrow(/versão vigente/);
    const v1 = (await downloadBook(cOwner, dpId, false)).bytes;
    await expect(importSigned(cOwner, dpId, { name: 'x.pdf', bytes: fakeSign(v1) }, {})).rejects.toThrow(/substituída/);
  });

  it('ZIP do mês reúne as versões vigentes (assinada quando houver) e a trilha de auditoria fecha', async () => {
    const z = await zipMonth(cSubst, prev);
    expect(z.filename).toBe(`LIVROS_${prev.replace('-', '_')}.zip`);
    const names = [...readZip(z.bytes).keys()].sort();
    expect(names).toEqual([`LIVRO_DEPOSITO_PREVIO_${prev.replace('-', '_')}_CONSOLIDADO_V02.pdf`, `LIVRO_REGISTROS_FINANCEIROS_${prev.replace('-', '_')}_CONSOLIDADO_V01_ASSINADO.pdf`]);
    await expect(zipMonth(cOwner, current)).rejects.toThrow(/Nenhum livro/);
    expect((await verifyAuditChain(getPool())).ok).toBe(true);
  });

  it('fechamento do mês calculado e prazo no 5º dia útil do mês seguinte', async () => {
    const items = await closingChecklist(cSubst, prev);
    const by = Object.fromEntries(items.map((i) => [i.key, i]));
    expect(by.mes!.ok).toBe(true);
    expect(by.extratos!.ok).toBe(false);
    expect(by.livros).toMatchObject({ ok: false, detail: '1 de 2 livro(s) assinado(s) ou anexado(s).' });
    expect((await closingChecklist(cOwner, current)).find((i) => i.key === 'mes')!.ok).toBe(false);
    await expect(closingChecklist(cColab, prev)).rejects.toThrow();
    // Janeiro de 2027: 1º é feriado (se cadastrado) e 2-3 são fim de semana; o 5º dia útil cai entre 7 e 8.
    const d = await signDeadline('2026-12');
    expect(d >= '2027-01-07' && d <= '2027-01-08').toBe(true);
  });
});
