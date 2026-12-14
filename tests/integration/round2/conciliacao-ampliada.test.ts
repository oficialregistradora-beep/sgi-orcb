import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, query } from '../../../src/server/db.ts';
import type { Ctx } from '../../../src/server/context.ts';
import { addEntry, openSession, saveRegister } from '../../../src/server/modules/cash.ts';
import { cardReport, getStatement, importStatement, lineCandidates, linkLines, setLineReview, unlinkLine } from '../../../src/server/modules/cashReconcile.ts';
import { addFinanceAttachment, decideExpense, listFinanceCategories, registerPayment, requestExpense, saveCostCenter } from '../../../src/server/modules/finance.ts';
import { addMovement, createDeposit } from '../../../src/server/modules/prepaid.ts';
import { verifyAuditChain } from '../../../src/server/audit.ts';
import { todayLocal } from '../../../src/domain/time.ts';
import { closePool, ctxFor, ids, makePerson, resetDatabase } from '../../helpers.ts';

// Conciliação ampliada: uma linha ↔ vários lançamentos, várias linhas ↔ um lançamento, débitos com despesas pagas
// e restituições, créditos com depósitos prévios, situações das linhas, duplicidade e taxas de cartão.
const today = todayLocal();
const month = today.slice(0, 7);
const br = today.split('-').reverse().join('/');
const ymd = today.replace(/-/g, '');
let cOwner: Ctx, cOp: Ctx, day: string;
const ofx = (rows: [number, string, string][]) => `<OFX>${rows.map(([v, id, memo]) => `<STMTTRN><DTPOSTED>${ymd}<TRNAMT>${v.toFixed(2)}<FITID>${id}<MEMO>${memo}</STMTTRN>`).join('')}</OFX>`;

beforeAll(async () => {
  await resetDatabase();
  const I = await ids();
  cOwner = await ctxFor((await makePerson({ name: 'Oficial', sectorId: I.sectors.DIR, jobId: I.jobs.oficial, roles: [{ roleId: I.roles.OFICIAL }], owner: true })).userId);
  cOp = await ctxFor((await makePerson({ name: 'Operadora', sectorId: I.sectors.ATD, jobId: I.jobs.atendente, roles: [{ roleId: I.roles.COLABORADOR }] })).userId);
  const reg = await saveRegister(cOwner, { code: 'OP', name: 'Caixa Op', sectorId: I.sectors.ATD, shared: false, defaultFloatCents: 0, operatorIds: [cOp.principal.userId] });
  day = await openSession(cOp, reg);
  for (const [p, v] of [['101', 10000], ['102', 20000], ['103', 5000]] as const) await addEntry(cOp, day, { kind: 'ENTRADA', method: 'PIX', protocol: p, amountCents: v });
  await addEntry(cOp, day, { kind: 'ENTRADA', method: 'PIX', protocol: '104', amountCents: 40000 });
  await addEntry(cOp, day, { kind: 'ENTRADA', method: 'CARTAO_CREDITO', protocol: '105', amountCents: 12000, reference: 'NSU 555' });
  // Despesa paga (débito do banco) e depósito prévio por PIX (crédito do banco).
  const cc = await saveCostCenter(cOwner, { code: 'ADM', name: 'ADM', sectorId: I.sectors.DIR, active: true });
  const cat = (await listFinanceCategories()).find((c) => c.name === 'Energia elétrica')!.id;
  const e = await requestExpense(cOwner, { kind: 'VARIAVEL', description: 'Conta de luz (fictícia)', costCenterId: cc, categoryId: cat, amountCents: 33300, competence: month, dueDate: today });
  await decideExpense(cOwner, e, true);
  await addFinanceAttachment(cOwner, { expenseId: e }, 'COMPROVANTE', { name: 'c.pdf', bytes: new TextEncoder().encode('%PDF-1.4\n%x\n%%EOF') });
  await registerPayment(cOwner, e, { paidOn: today, amountCents: 33300, method: 'PIX' });
  const d = await createDeposit(cOwner, { specialty: 'RI', protocol: '9001', interestedName: 'Fictício', receivedOn: today, amountCents: 77700, method: 'PIX' });
  await addMovement(cOwner, d, { kind: 'RESTITUICAO', occurredOn: today, amountCents: 7700, reference: 'PIX dev (fictício)' });
});
afterAll(closePool);

describe('Conciliação ampliada', () => {
  let st: string;
  it('automática: crédito com caixa e com depósito prévio; débito com despesa paga e com restituição', async () => {
    const r = await importStatement(cOwner, { name: 'banco.ofx', bytes: Buffer.from(ofx([[350, 'a', 'DEP DIA'], [777, 'b', 'PIX DEP PREVIO'], [-333, 'c', 'LUZ'], [-77, 'd', 'PIX DEVOL'],
      [250, 'e', 'PARTE 1'], [150, 'f', 'PARTE 2'], [-12.5, 'g', 'TARIFA'], [-12.5, 'g2', 'TARIFA']])) }, { source: 'BANCO', month });
    st = r.id;
    const v = await getStatement(cOwner, st);
    const by = (memo: string) => v.lines.find((l) => l.description === memo)!;
    expect(by('PIX DEP PREVIO')).toMatchObject({ status: 'CONCILIADA' });
    expect(by('PIX DEP PREVIO').links[0]!.type).toBe('DEPOSITO');
    expect(by('LUZ').links[0]!.type).toBe('DESPESA');
    expect(by('PIX DEVOL').links[0]!.type).toBe('RESTITUICAO');
    expect(by('DEP DIA').status).toBe('NAO_CONCILIADA');
    expect(by('TARIFA').status).toBe('NAO_CONCILIADA');
  });

  it('uma linha com vários lançamentos (depósito do dia = 3 PIX); soma diferente exige justificativa', async () => {
    const v = await getStatement(cOwner, st);
    const dep = v.lines.find((l) => l.description === 'DEP DIA')!;
    const c = await lineCandidates(cOwner, dep.id);
    const pix = (cents: number) => c.candidates.find((t) => t.type === 'CAIXA' && t.cents === cents)!;
    await expect(linkLines(cOwner, { lineIds: [dep.id], targets: [pix(10000), pix(20000)].map((t) => ({ type: t.type, id: t.id })) })).rejects.toThrow(/justificativa/);
    expect(await linkLines(cOwner, { lineIds: [dep.id], targets: [pix(10000), pix(20000), pix(5000)].map((t) => ({ type: t.type, id: t.id })) })).toEqual({ status: 'CONCILIADA' });
    const after = (await getStatement(cOwner, st)).lines.find((l) => l.id === dep.id)!;
    expect(after.links).toHaveLength(3);
    expect(after.status).toBe('CONCILIADA');
    await expect(linkLines(cOwner, { lineIds: [dep.id], targets: [{ type: 'CAIXA', id: pix(5000).id }] })).rejects.toThrow(/já está conciliada/);
  });

  it('várias linhas com um lançamento (valor recebido em partes); desfazer desfaz o grupo', async () => {
    const v = await getStatement(cOwner, st);
    const p1 = v.lines.find((l) => l.description === 'PARTE 1')!, p2 = v.lines.find((l) => l.description === 'PARTE 2')!;
    const target = v.unmatched.find((t) => t.type === 'CAIXA' && t.cents === 40000)!;
    await expect(linkLines(cOwner, { lineIds: [p1.id, p2.id], targets: [{ type: 'CAIXA', id: target.id }, { type: 'CAIXA', id: target.id }] })).rejects.toThrow(/uma linha e vários/);
    expect(await linkLines(cOwner, { lineIds: [p1.id, p2.id], targets: [{ type: 'CAIXA', id: target.id }] })).toEqual({ status: 'CONCILIADA' });
    await unlinkLine(cOwner, p1.id);
    const again = (await getStatement(cOwner, st)).lines;
    expect(again.find((l) => l.id === p2.id)!.status).toBe('NAO_CONCILIADA');
    // Parcial: só uma parte, com justificativa.
    expect(await linkLines(cOwner, { lineIds: [p1.id], targets: [{ type: 'CAIXA', id: target.id }], note: 'Restante recebido em outra conta' })).toEqual({ status: 'DIVERGENTE' });
    expect((await getStatement(cOwner, st)).lines.find((l) => l.id === p1.id)!.status).toBe('DIVERGENTE');
  });

  it('duplicidade, pendente de identificação e justificada', async () => {
    const v = await getStatement(cOwner, st);
    const tarifas = v.lines.filter((l) => l.description === 'TARIFA');
    // Mesma data e valor, documentos diferentes: não é duplicidade.
    expect(tarifas.every((l) => l.status === 'NAO_CONCILIADA')).toBe(true);
    await importStatement(cOwner, { name: 'banco-copia.ofx', bytes: Buffer.from(ofx([[-12.5, 'g', 'TARIFA']])) }, { source: 'BANCO', month });
    expect((await getStatement(cOwner, st)).lines.filter((l) => l.status === 'DUPLICADA')).toHaveLength(1);
    await expect(setLineReview(cOwner, tarifas[0]!.id, 'JUSTIFICADA')).rejects.toThrow(/observação/);
    await setLineReview(cOwner, tarifas[0]!.id, 'JUSTIFICADA', 'Tarifa bancária do mês (lançar como despesa)');
    await setLineReview(cOwner, tarifas[1]!.id, 'A_IDENTIFICAR', 'Conferir com o banco');
    const counts = (await getStatement(cOwner, st)).counts;
    expect(counts.JUSTIFICADA).toBe(1);
    expect(counts.A_IDENTIFICAR).toBe(1);
  });

  it('cartões: taxa (bruto − líquido) e diferença de liquidação por dia', async () => {
    await importStatement(cOwner, { name: 'cartao.csv', bytes: Buffer.from(`Data da venda;Valor bruto;Valor líquido;NSU\n${br};120,00;116,40;555\n${br};30,00;29,10;556\n`) }, { source: 'CARTAO', month });
    const r = await cardReport(cOwner, month);
    expect(r.rows).toEqual([{ date: today, caixa: 12000, gross: 15000, net: 14550, fee: 450, difference: 3000 }]);
    expect(r.totals).toMatchObject({ fee: 450, feePct: 3, difference: 3000 });
    await expect(cardReport(cOp, month)).rejects.toThrow();
    expect((await verifyAuditChain(getPool())).ok).toBe(true);
    expect((await query(getPool(), 'SELECT 1 FROM cash_recon_links')).length).toBeGreaterThan(5);
  });
});
