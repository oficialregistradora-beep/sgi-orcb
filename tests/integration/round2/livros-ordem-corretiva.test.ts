import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, query, queryOne } from '../../../src/server/db.ts';
import type { Ctx } from '../../../src/server/context.ts';
import {
  addFinanceAttachment, cancelExpense, decideExpense, listFinanceCategories, registerPayment, requestExpense, saveCostCenter,
} from '../../../src/server/modules/finance.ts';
import { legacyCounts, listReclassifiable, reclassHistory, reclassifyExpenses, setFiscalTreatment } from '../../../src/server/modules/reclassify.ts';
import {
  attachExternalBook, booksReconciliation, closingChecklist, generateDefinitive, monthOverview, previewBook, saveInstitution, setVisitas, validateBook,
} from '../../../src/server/modules/books.ts';
import { verifyAuditChain } from '../../../src/server/audit.ts';
import { todayLocal } from '../../../src/domain/time.ts';
import { closePool, ctxFor, ids, makePerson, resetDatabase } from '../../helpers.ts';

// Ordem corretiva da Central de Livros (15/12/2026): ajustes 3 (reclassificação), 4 (livro único de depósito prévio e
// anexo do Asgard), 5 (Livro Caixa, juros da guia, tratamento fiscal distinto), 6 (termos, prazo) e 8 (lista de livros).
// Dados fictícios.
const today = todayLocal();
const month = today.slice(0, 7);
const [ty, tm] = today.split('-').map(Number) as [number, number];
const prev = tm === 1 ? `${ty - 1}-12` : `${ty}-${String(tm - 1).padStart(2, '0')}`;
const prev2 = tm <= 2 ? `${ty - 1}-${String(tm + 10).padStart(2, '0')}` : `${ty}-${String(tm - 2).padStart(2, '0')}`;
const RECEIPT = { name: 'c.pdf', bytes: new TextEncoder().encode('%PDF-1.4\n%fictício\n%%EOF') };
const PDF = (tag: string) => ({ name: `livro-asgard-${tag}.pdf`, bytes: new TextEncoder().encode(`%PDF-1.4\n%livro do Asgard fictício ${tag}\n%%EOF`) });
let cOwner: Ctx, cSubst: Ctx, cColab: Ctx, cc: string;
const cat = async (name: string) => (await listFinanceCategories()).find((c) => c.name === name)!.id;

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
async function expense(desc: string, cents: number, categoryId: string, opts: { pay?: boolean; late?: number; approve?: boolean } = {}) {
  const id = await requestExpense(cOwner, { kind: 'VARIAVEL', description: desc, costCenterId: cc, categoryId, amountCents: cents, competence: `${month}-01`.slice(0, 7), dueDate: today });
  if (opts.approve === false) return id;
  await decideExpense(cOwner, id, true);
  if (opts.pay === false) return id;
  await addFinanceAttachment(cOwner, { expenseId: id }, 'COMPROVANTE', RECEIPT);
  await registerPayment(cOwner, id, { paidOn: today, amountCents: cents, method: 'PIX', lateChargesCents: opts.late });
  return id;
}

let legacyPaid: string, legacySolic: string, legacyCanc: string, frj: string, fic: string;
beforeAll(async () => {
  await resetDatabase();
  const I = await ids();
  cOwner = await ctxFor((await makePerson({ name: 'Oficial', sectorId: I.sectors.DIR, jobId: I.jobs.oficial, roles: [{ roleId: I.roles.OFICIAL }], owner: true })).userId);
  cSubst = await ctxFor((await makePerson({ name: 'Substituta', sectorId: I.sectors.DIR, jobId: I.jobs.substituta, roles: [{ roleId: I.roles.SUBSTITUTA_LEGAL }] })).userId);
  cColab = await ctxFor((await makePerson({ name: 'Colab', sectorId: I.sectors.RI, jobId: I.jobs.escrevente, roles: [{ roleId: I.roles.COLABORADOR }] })).userId);
  await query(getPool(), 'UPDATE users SET finance_all = true WHERE id = $1', [cSubst.principal.userId]);
  cc = await saveCostCenter(cOwner, { code: 'ADM', name: 'ADM', sectorId: I.sectors.DIR, active: true });
  const old = await cat('Material de expediente e consumo');
  legacyPaid = await expense('Papel A4 (fictício)', 12000, old);
  legacySolic = await expense('Toner solicitado (fictício)', 30000, old, { approve: false });
  legacyCanc = await expense('Caneta cancelada (fictícia)', 5000, old, { pay: false });
  await cancelExpense(cOwner, legacyCanc, 'Compra desistida (teste)');
  frj = await expense('FRJ do mês (fictício)', 80000, await cat('Recolhimento de FRJ arrecadado'));
  fic = await expense('Guia FIC-SREI do ONR (fictícia)', 10000, await cat('FIC-SREI — ONR'), { late: 250 });
  await saveInstitution(cOwner, { nome: 'Ofício Fictício', cns: '12.345-6', comarca: 'Comarca Fictícia', municipio: 'Cidade Fictícia/SC', titular: 'Titular Fictícia', cargo: 'Oficial Registradora' });
});
afterAll(closePool);

describe('Ordem corretiva — ajuste 3 (despesas) e 5 (Livro Caixa)', () => {
  it('causa dos 0 lançamentos: despesa paga em categoria antiga está no LDARD e fora do Livro Caixa; só despesa paga entra; FRJ fica fora', async () => {
    const r = await booksReconciliation(cOwner, month);
    const by = (id: string) => r.rows.find((x) => x.expense_id === id);
    expect(by(legacyPaid)).toMatchObject({ ldard: 12000, livroCaixa: 0, legacy: true, reason: 'Categoria antiga (legado)' });
    expect(by(legacySolic)).toBeUndefined();
    expect(by(legacyCanc)).toBeUndefined();
    expect(by(frj)).toMatchObject({ ldard: 0, livroCaixa: 0 });
    const v = await validateBook(cOwner, 'LIVRO_CAIXA', month);
    expect(v.issues.map((i) => i.message).join(' ')).toMatch(/categoria antiga não entram no Livro Caixa/);
    expect((await legacyCounts(month)).map((x) => x.status).sort()).toEqual(['CANCELADA', 'PAGA', 'SOLICITADA']);
  });

  it('reclassificação: lista só não cancelada/rejeitada; recusa categoria antiga e quem não tem permissão; grava de → para sem alterar o pagamento', async () => {
    const list = await listReclassifiable(cOwner, { month });
    expect(list.map((x) => x.id).sort()).toEqual([legacyPaid, legacySolic].sort());
    const mat = await cat('Material de expediente');
    await expect(reclassifyExpenses(cOwner, { expenseIds: [legacyPaid], toCategoryId: await cat('Aluguel e condomínio'), reason: 'Teste de recusa' })).rejects.toThrow(/categoria antiga/);
    await expect(reclassifyExpenses(cOwner, { expenseIds: [legacyCanc], toCategoryId: mat, reason: 'Teste de recusa' })).rejects.toThrow(/cancelada/);
    await expect(reclassifyExpenses(cSubst, { expenseIds: [legacyPaid], toCategoryId: mat, reason: 'Sem permissão' })).rejects.toThrow();
    await expect(reclassifyExpenses(cColab, { expenseIds: [legacyPaid], toCategoryId: mat, reason: 'Sem permissão' })).rejects.toThrow();
    const before = await queryOne<{ classification: unknown; amount: string }>(getPool(), 'SELECT classification, amount::text FROM expense_payments WHERE expense_id = $1', [legacyPaid]);
    expect(await reclassifyExpenses(cOwner, { expenseIds: [legacyPaid, legacySolic], toCategoryId: mat, reason: 'Reclassificação da categoria antiga para o plano de contas' })).toBe(2);
    const after = await queryOne<{ classification: unknown; amount: string }>(getPool(), 'SELECT classification, amount::text FROM expense_payments WHERE expense_id = $1', [legacyPaid]);
    expect(after).toEqual(before);
    expect(await reclassHistory(cOwner, legacyPaid)).toMatchObject([{ from_name: 'Material de expediente e consumo', to_name: 'Material de expediente' }]);
    const a = await queryOne<{ data: { de: { categoria: string }; para: { categoria: string } } }>(getPool(),
      "SELECT data FROM audit_log WHERE action = 'DESPESA_RECLASSIFICADA' AND entity_id = $1", [legacyPaid]);
    expect(a!.data.de.categoria).toBe('Material de expediente e consumo');
    expect(a!.data.para.categoria).toBe('Material de expediente');
    await expect(query(getPool(), 'DELETE FROM expense_reclassifications')).rejects.toThrow();
    const r = await booksReconciliation(cOwner, month);
    expect(r.rows.find((x) => x.expense_id === legacyPaid)).toMatchObject({ ldard: 12000, livroCaixa: 12000, legacy: false, reason: '' });
    expect((await listReclassifiable(cOwner, { month })).length).toBe(0);
  });

  it('despesa aprovada reclassificada e paga depois congela a rubrica nova no pagamento', async () => {
    const id = await expense('Clips aprovados (fictício)', 700, await cat('Material de expediente e consumo'), { pay: false });
    await reclassifyExpenses(cOwner, { expenseIds: [id], toCategoryId: await cat('Material de expediente'), reason: 'Reclassificação antes do pagamento' });
    await addFinanceAttachment(cOwner, { expenseId: id }, 'COMPROVANTE', RECEIPT);
    await registerPayment(cOwner, id, { paidOn: today, amountCents: 700, method: 'PIX' });
    const p = await queryOne<{ classification: { categoria: string; livroCaixa: boolean } }>(getPool(), 'SELECT classification FROM expense_payments WHERE expense_id = $1', [id]);
    expect(p!.classification).toMatchObject({ categoria: 'Material de expediente', livroCaixa: true });
  });

  it('guia do ONR com juros: LDARD com a guia, Livro Caixa com guia + juros; juros recusados em outra rubrica', async () => {
    const other = await requestExpense(cOwner, { kind: 'VARIAVEL', description: 'Outra (fictícia)', costCenterId: cc, categoryId: await cat('Material de expediente'), amountCents: 1000, competence: month, dueDate: today });
    await decideExpense(cOwner, other, true);
    await addFinanceAttachment(cOwner, { expenseId: other }, 'COMPROVANTE', RECEIPT);
    await expect(registerPayment(cOwner, other, { paidOn: today, amountCents: 1000, method: 'PIX', lateChargesCents: 10 })).rejects.toThrow(/ONR/);
    const r = await booksReconciliation(cOwner, month);
    expect(r.rows.find((x) => x.expense_id === fic)).toMatchObject({ ldard: 10000, livroCaixa: 10250, reason: 'Juros de atraso da guia (só no Livro Caixa)' });
    const lc = pdfText((await previewBook(cOwner, 'LIVRO_CAIXA', month)).bytes);
    expect(lc).toContain('juros de atraso 2,50');
  });

  it('tratamento fiscal distinto: exige descrição; aparece na conciliação; cada marcação é um registro novo', async () => {
    await expect(setFiscalTreatment(cOwner, fic, { differs: true, note: 'x' })).rejects.toThrow(/Descreva/);
    await setFiscalTreatment(cOwner, fic, { differs: true, note: 'Juros de mora deduzidos só no Livro Caixa (teste)' });
    const r = await booksReconciliation(cOwner, month);
    expect(r.rows.find((x) => x.expense_id === fic)).toMatchObject({ differs: true, note: 'Juros de mora deduzidos só no Livro Caixa (teste)' });
    expect(r.unflagged).toBe(0);
    await setFiscalTreatment(cOwner, fic, { differs: false });
    expect((await queryOne<{ n: number }>(getPool(), 'SELECT count(*)::int AS n FROM expense_fiscal_treatments WHERE expense_id = $1', [fic]))!.n).toBe(2);
  });
});

describe('Ordem corretiva — ajustes 4, 6 e 8 (Central de Livros)', () => {
  it('um só Livro de Controle de Depósito Prévio; Diário Resumido como relatório gerencial; prazo vencido em destaque', async () => {
    const o = await monthOverview(cOwner, prev);
    expect(o.rows.filter((r) => r.type === 'DEPOSITO_PREVIO')).toHaveLength(1);
    expect(o.rows).toHaveLength(5);
    expect(o.rows.find((r) => r.type === 'DIARIO_RESUMIDO')!.managementOnly).toBe(true);
    expect(o.overdue).toBe(o.deadline < today);
    expect(o.pendingSign).not.toContain(o.rows.find((r) => r.type === 'DIARIO_RESUMIDO')!.title);
  });

  it('livro do Asgard anexado bloqueia o definitivo do SGI; substituição exige motivo; com definitivo do SGI não anexa', async () => {
    await expect(attachExternalBook(cSubst, 'DEPOSITO_PREVIO', prev, PDF('a'), { sentOn: today })).rejects.toThrow();
    await expect(attachExternalBook(cOwner, 'DEPOSITO_PREVIO', prev, { name: 'x.pdf', bytes: new TextEncoder().encode('não') }, { sentOn: today })).rejects.toThrow(/não é um PDF/);
    await attachExternalBook(cOwner, 'DEPOSITO_PREVIO', prev, PDF('a'), { sentOn: today, notes: 'Enviado pelo Asgard (teste)' });
    await expect(generateDefinitive(cOwner, 'DEPOSITO_PREVIO', prev)).rejects.toThrow(/já foi anexado/);
    await expect(attachExternalBook(cOwner, 'DEPOSITO_PREVIO', prev, PDF('b'), { sentOn: today })).rejects.toThrow(/motivo da substituição/);
    await attachExternalBook(cOwner, 'DEPOSITO_PREVIO', prev, PDF('b'), { sentOn: today, replaceReason: 'Arquivo anterior incompleto (teste)' });
    const o = await monthOverview(cOwner, prev);
    expect(o.rows.find((r) => r.type === 'DEPOSITO_PREVIO')!.external!.filename).toBe('livro-asgard-b.pdf');
    expect((await queryOne<{ n: number }>(getPool(), "SELECT count(*)::int AS n FROM book_external_files WHERE period = $1", [prev]))!.n).toBe(2);
    await expect(query(getPool(), 'DELETE FROM book_external_files')).rejects.toThrow();
    expect((await closingChecklist(cOwner, prev)).find((i) => i.key === 'livros')!.detail).toBe('1 de 1 livro(s) assinado(s) ou anexado(s).');
    // Outro mês: definitivo gerado pelo SGI primeiro impede anexar o do Asgard (dois livros do mesmo mês).
    await generateDefinitive(cOwner, 'DEPOSITO_PREVIO', prev2);
    await expect(attachExternalBook(cOwner, 'DEPOSITO_PREVIO', prev2, PDF('c'), { sentOn: today })).rejects.toThrow(/Já existe definitivo/);
  });

  it('termos com as datas do primeiro e do último dia do mês', async () => {
    const t = pdfText((await previewBook(cOwner, 'REGISTROS_FINANCEIROS', prev)).bytes);
    const [y, m] = prev.split('-');
    const last = new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate();
    expect(t.replace(/\n/g, ' ')).toContain(`Cidade Fictícia/SC, 01/${m}/${y}.`);
    expect(t.replace(/\n/g, ' ')).toMatch(new RegExp(`Cidade Fictícia/SC, ${last}/${m}/${y}\\.`));
  });

  it('Livro de Visitas e Correições: só a Oficial informa a situação; auditoria íntegra', async () => {
    await expect(setVisitas(cSubst, 'SCI')).rejects.toThrow(/Somente a Oficial/);
    await expect(setVisitas(cOwner, 'X')).rejects.toThrow(/inválida/);
    await setVisitas(cOwner, 'SCI');
    expect((await monthOverview(cSubst, prev)).visitas).toBe('SCI');
    expect((await verifyAuditChain(getPool())).ok).toBe(true);
  });
});
