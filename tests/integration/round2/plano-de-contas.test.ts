import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, query, queryOne } from '../../../src/server/db.ts';
import type { Ctx } from '../../../src/server/context.ts';
import {
  addFinanceAttachment, decideExpense, listFinanceCategories, registerPayment, requestExpense, saveCostCenter,
} from '../../../src/server/modules/finance.ts';
import { categoryHistory, exportPlanCsv, listPlan, saveCategory } from '../../../src/server/modules/financePlan.ts';
import { generateExport, previewMonth, uploadTemplate } from '../../../src/server/modules/asgard.ts';
import { verifyAuditChain } from '../../../src/server/audit.ts';
import { todayLocal } from '../../../src/domain/time.ts';
import { asgardTemplate } from '../../fixtures/asgardTemplate.ts';
import { closePool, ctxFor, ids, makePerson, resetDatabase } from '../../helpers.ts';

// Plano de contas (Etapa 1): rubricas do Asgard classificadas; segregação de repasses; alterações com justificativa e histórico;
// classificação congelada no pagamento; planilha do Asgard só com o Livro de Receita e Despesa.
const today = todayLocal();
const month = today.slice(0, 7);
const RECEIPT = { name: 'c.pdf', bytes: new TextEncoder().encode('%PDF-1.4\n%fictício\n%%EOF') };
let cOwner: Ctx, cSubst: Ctx, cc: string;
const cat = async (name: string) => (await listFinanceCategories()).find((c) => c.name === name)!.id;

async function paid(desc: string, cents: number, categoryId: string) {
  const id = await requestExpense(cOwner, { kind: 'VARIAVEL', description: desc, costCenterId: cc, categoryId, amountCents: cents, competence: month, dueDate: today });
  await decideExpense(cOwner, id, true);
  await addFinanceAttachment(cOwner, { expenseId: id }, 'COMPROVANTE', RECEIPT);
  await registerPayment(cOwner, id, { paidOn: today, amountCents: cents, method: 'PIX' });
  return id;
}

beforeAll(async () => {
  await resetDatabase();
  const I = await ids();
  cOwner = await ctxFor((await makePerson({ name: 'Oficial', sectorId: I.sectors.DIR, jobId: I.jobs.oficial, roles: [{ roleId: I.roles.OFICIAL }], owner: true })).userId);
  cSubst = await ctxFor((await makePerson({ name: 'Substituta', sectorId: I.sectors.DIR, jobId: I.jobs.substituta, roles: [{ roleId: I.roles.SUBSTITUTA_LEGAL }] })).userId);
  await query(getPool(), 'UPDATE users SET finance_all = true WHERE id = $1', [cSubst.principal.userId]);
  cc = await saveCostCenter(cOwner, { code: 'ADM', name: 'ADM', sectorId: I.sectors.DIR, active: true });
});
afterAll(closePool);

describe('Carga do plano de contas', () => {
  it('265 rubricas com o nome exato do Asgard, em 21 Categorias Pai; sem "bens permanentes"', async () => {
    const asgard = readFileSync('docs/plano-de-contas/asgard-configuracao.txt', 'utf8').split('\n').filter((l) => l && l !== 'Categoria');
    const { rows, parents } = await listPlan(cOwner);
    const plan = rows.filter((r) => !r.legacy);
    expect(plan).toHaveLength(265);
    expect(parents).toHaveLength(21);
    expect(parents.some((p) => /bens permanentes/i.test(p.name))).toBe(false);
    for (const r of plan) expect(asgard).toContain(r.name);
    for (const r of plan) expect(r.asgard_type).toBe(r.name);
    const salarios = plan.find((r) => r.name === 'Salários')!;
    expect(salarios).toMatchObject({ parent_code: '01', deductible: true, in_ldard: true, in_livro_caixa: true, in_diario_resumido: true, cnj_category: 'DESPESAS_FUNCIONAMENTO', needs_review: false });
    expect(plan.find((r) => r.name === 'Vale-alimentação')).toMatchObject({ deductible: true, needs_review: true, original_flags: 'CSCS' });
    expect(plan.find((r) => r.name === 'Reforma estrutural')).toMatchObject({ parent_code: '05', deductible: false, in_ldard: true, in_livro_caixa: false });
    expect(plan.find((r) => r.name === 'Mensalidade ANOREG')).toMatchObject({ cnj_category: 'OUTRAS_DESPESAS', deductible: false, in_ldard: true });
  });

  it('repasses, retenções, devoluções e movimentações nunca são despesa própria nem dedutíveis', async () => {
    const { rows } = await listPlan(cOwner);
    for (const code of ['15', '18', '20']) {
      for (const r of rows.filter((x) => x.parent_code === code)) expect([r.deductible, r.in_ldard, r.in_livro_caixa]).toEqual([false, false, false]);
    }
    expect(rows.find((r) => r.name === 'Recolhimento de FRJ arrecadado')).toMatchObject({ nature: 'REPASSE_LEGAL', in_ldard: false, deductible: false });
    expect(rows.find((r) => r.name === 'Restituição de emolumentos')).toMatchObject({ nature: 'RESTITUICAO', in_ldard: true, deductible: false });
    // Também no banco: repasse dedutível é recusado.
    await expect(query(getPool(), "UPDATE finance_categories SET deductible = true WHERE name = 'Repasse ao juiz de paz'")).rejects.toThrow(/segregation/);
  });
});

describe('Alteração com justificativa e histórico', () => {
  it('só a Oficial altera; justificativa obrigatória; histórico com antes e depois; conclusão da validação', async () => {
    const id = await cat('Vale-alimentação');
    const r = (await listPlan(cOwner)).rows.find((x) => x.id === id)!;
    const base = { id, name: r.name, parentId: r.parent_id!, active: true, deductible: true, inLdard: true, inLivroCaixa: true, inDiarioResumido: true,
      cnjCategory: 'DESPESAS_FUNCIONAMENTO' as const, nature: 'DESPESA_DEDUTIVEL' as const, asgardType: r.asgard_type! };
    await expect(saveCategory(cSubst, { ...base, reason: 'Teste' })).rejects.toThrow(/Oficial/);
    await expect(saveCategory(cOwner, base)).rejects.toThrow(/justificativa/);
    await expect(saveCategory(cOwner, { ...base, nature: 'REPASSE_TERCEIROS', reason: 'Teste inválido' })).rejects.toThrow(/não é despesa própria/);
    await saveCategory(cOwner, { ...base, reviewed: true, legalBasis: 'Lei 8.134/1990, art. 6º, I (fictício de teste)', reason: 'Conferido com o contador (teste)' });
    const h = await categoryHistory(cOwner, id);
    expect(h[0]).toMatchObject({ reason: 'Conferido com o contador (teste)' });
    expect(h[0]!.changes).toMatchObject({ needs_review: { de: true, para: false } });
    expect(h).toHaveLength(2);
    const csv = (await exportPlanCsv(cOwner)).toString('utf8');
    expect(csv).toContain('Despesas de Funcionamento');
    expect(csv.split('\r\n')[0]).toContain('Apresentar no Livro Caixa — Carnê-Leão?');
  });
});

describe('Pagamentos e planilha do Asgard', () => {
  it('classificação congelada no pagamento; repasse fica fora da planilha; só elegíveis exportados', async () => {
    await uploadTemplate(cOwner, { name: 'modelo.xls', bytes: asgardTemplate({ types: ['Material de expediente', 'Repasse ao juiz de paz', 'Energia elétrica'] }) });
    const mat = await paid('Papel A4 (fictício)', 25000, await cat('Material de expediente'));
    const rep = await paid('Juiz de paz — casamento (fictício)', 9000, await cat('Repasse ao juiz de paz'));
    const frozen = await queryOne<{ classification: { ldard: boolean; natureza: string } }>(getPool(), 'SELECT classification FROM expense_payments WHERE expense_id = $1', [rep]);
    expect(frozen!.classification).toMatchObject({ ldard: false, natureza: 'REPASSE_TERCEIROS' });
    // Alterar a rubrica depois não muda o pagamento já registrado.
    const id = await cat('Material de expediente');
    const r = (await listPlan(cOwner)).rows.find((x) => x.id === id)!;
    await saveCategory(cOwner, { id, name: r.name, parentId: r.parent_id!, active: true, deductible: true, inLdard: false, inLivroCaixa: true, inDiarioResumido: true,
      cnjCategory: 'DESPESAS_FUNCIONAMENTO', nature: 'DESPESA_DEDUTIVEL', asgardType: r.asgard_type!, reason: 'Teste de congelamento' });
    const pv = await previewMonth(cOwner, month);
    expect(pv.eligible.map((x) => x.expense_id)).toEqual([mat]);
    expect(pv.excluded.map((x) => x.expense_id)).toEqual([rep]);
    expect(pv.excluded[0]!.reason).toMatch(/Repasse de terceiros/);
    const g = await generateExport(cOwner, month);
    expect(g.rows).toBe(1);
    expect((await queryOne<{ expense_ids: string[] }>(getPool(), 'SELECT expense_ids FROM asgard_exports WHERE id = $1', [g.id]))!.expense_ids).toEqual([mat]);
    expect((await verifyAuditChain(getPool())).ok).toBe(true);
  });
});
