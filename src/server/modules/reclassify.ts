import { z } from 'zod';
import { getPool, query, queryOne, tx } from '../db.ts';
import type { Ctx } from '../context.ts';
import { can } from '../authz.ts';
import { audit } from '../audit.ts';
import { AppError, ForbiddenError, NotFoundError } from '../errors.ts';
import { requireFullFinance } from './financeAccess.ts';
import { canEditPlan, classificationOf } from './financePlan.ts';

// Reclassificação de despesas (ordem corretiva da Central de Livros, ajuste 3). Só rubricas que já existem no plano
// (ativas, não legado). O pagamento gravado não muda: a reclassificação é um registro novo (de → para), imutável e
// auditado com o valor anterior e o novo; os livros usam a reclassificação mais recente.

async function requireView(ctx: Ctx) {
  if (!ctx.principal.isOwner && !can(ctx.principal, 'financeiro.cadastros') && !can(ctx.principal, 'financeiro.plano_contas')) throw new ForbiddenError();
  await requireFullFinance(getPool(), ctx.principal);
}

export type ReclassRow = {
  id: string; description: string; supplier: string | null; status: string; amount: string; competence: string; paid_on: string | null;
  category_id: string; category: string; legacy: boolean; reclassified: number;
};

/** Despesas para reclassificar (padrão: só as em categoria antiga). Cancelada e rejeitada ficam fora (não entram nos livros). */
export async function listReclassifiable(ctx: Ctx, f: { onlyLegacy?: boolean; month?: string; q?: string } = {}): Promise<ReclassRow[]> {
  await requireView(ctx);
  const where = ["e.status NOT IN ('CANCELADA','REJEITADA')"];
  const params: unknown[] = [];
  if (f.onlyLegacy !== false) where.push('fc.legacy');
  if (f.month && /^\d{4}-\d{2}$/.test(f.month)) {
    params.push(`${f.month}-01`);
    where.push(`(e.competence = $${params.length}::date OR date_trunc('month', p.paid_on)::date = $${params.length}::date)`);
  }
  if (f.q?.trim()) { params.push(`%${f.q.trim()}%`); where.push(`(e.description ILIKE $${params.length} OR s.name ILIKE $${params.length})`); }
  return query<ReclassRow>(getPool(),
    `SELECT e.id, e.description, s.name AS supplier, e.status, e.amount::text, e.competence, p.paid_on, vc.category_id, fc.name AS category, fc.legacy,
            (SELECT count(*)::int FROM expense_reclassifications r WHERE r.expense_id = e.id) AS reclassified
       FROM expenses e JOIN v_expense_category vc ON vc.expense_id = e.id JOIN finance_categories fc ON fc.id = vc.category_id LEFT JOIN suppliers s ON s.id = e.supplier_id
       LEFT JOIN expense_payments p ON p.expense_id = e.id
      WHERE ${where.join(' AND ')} ORDER BY coalesce(p.paid_on, e.due_date) DESC, e.description LIMIT 500`, params);
}

/** Situação das despesas do mês para o aviso da Central: quantas estão em categoria antiga, por situação. */
export async function legacyCounts(month: string) {
  return query<{ status: string; n: number }>(getPool(),
    `SELECT e.status, count(*)::int AS n FROM expenses e JOIN v_expense_category vc ON vc.expense_id = e.id JOIN finance_categories fc ON fc.id = vc.category_id LEFT JOIN expense_payments p ON p.expense_id = e.id
      WHERE fc.legacy AND (e.competence = $1::date OR date_trunc('month', p.paid_on)::date = $1::date) GROUP BY e.status ORDER BY e.status`, [`${month}-01`]);
}

const reclassSchema = z.object({
  expenseIds: z.array(z.uuid()).min(1, 'Escolha ao menos uma despesa.').max(500),
  toCategoryId: z.uuid('Escolha a rubrica.'),
  reason: z.string().trim().min(5, 'Informe o motivo (mínimo 5 caracteres).').max(500),
});

/** Reclassifica uma ou várias despesas (lote) para uma rubrica existente do plano. */
export async function reclassifyExpenses(ctx: Ctx, input: z.input<typeof reclassSchema>): Promise<number> {
  if (!canEditPlan(ctx)) throw new ForbiddenError('Reclassificar exige a permissão do plano de contas.');
  await requireView(ctx);
  const d = reclassSchema.parse(input);
  return tx(async (c) => {
    const to = await queryOne<{ name: string; legacy: boolean; active: boolean }>(c, 'SELECT name, legacy, active FROM finance_categories WHERE id = $1', [d.toCategoryId]);
    if (!to) throw new NotFoundError('Rubrica não encontrada.');
    if (to.legacy || !to.active) throw new AppError('Escolha uma rubrica ativa do plano de contas (não uma categoria antiga).');
    const toCls = await classificationOf(c, d.toCategoryId);
    const batch = (await queryOne<{ id: string }>(c, 'SELECT gen_random_uuid() AS id'))!.id;
    let n = 0;
    for (const id of [...new Set(d.expenseIds)]) {
      const e = await queryOne<{ description: string; status: string; category_id: string; category: string; paid_cls: unknown }>(c,
        `SELECT e.description, e.status, vc.category_id, fc.name AS category, p.classification AS paid_cls
           FROM expenses e JOIN v_expense_category vc ON vc.expense_id = e.id JOIN finance_categories fc ON fc.id = vc.category_id LEFT JOIN expense_payments p ON p.expense_id = e.id
          WHERE e.id = $1 FOR UPDATE OF e`, [id]);
      if (!e) throw new NotFoundError('Despesa não encontrada.');
      if (e.status === 'CANCELADA' || e.status === 'REJEITADA') throw new AppError(`"${e.description}" está ${e.status.toLowerCase()} e não entra nos livros: não é reclassificada.`);
      if (e.category_id === d.toCategoryId) continue;
      const last = await queryOne<{ to_classification: unknown }>(c, 'SELECT to_classification FROM expense_reclassifications WHERE expense_id = $1 ORDER BY created_at DESC LIMIT 1', [id]);
      const fromCls = last?.to_classification ?? e.paid_cls ?? (await classificationOf(c, e.category_id));
      await query(c, `INSERT INTO expense_reclassifications (expense_id, batch_id, from_category_id, to_category_id, from_classification, to_classification, reason, created_by)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, batch, e.category_id, d.toCategoryId, JSON.stringify(fromCls), JSON.stringify(toCls), d.reason, ctx.principal.userId]);
      // Despesa aprovada ou paga é imutável: vale a reclassificação registrada (v_expense_category). Solicitada: a rubrica nova vai também para a despesa
      // (o pagamento congela a classificação vigente).
      if (e.status === 'SOLICITADA') await query(c, 'UPDATE expenses SET category_id = $2, updated_at = now() WHERE id = $1', [id, d.toCategoryId]);
      await query(c, "INSERT INTO expense_events (expense_id, user_id, event, details) VALUES ($1,$2,'RECLASSIFICADA',$3)",
        [id, ctx.principal.userId, JSON.stringify({ de: e.category, para: to.name, motivo: d.reason })]);
      await audit(c, ctx, {
        action: 'DESPESA_RECLASSIFICADA', entityType: 'expense', entityId: id,
        summary: `${e.description}: rubrica "${e.category}" → "${to.name}" — ${d.reason}`,
        data: { de: { categoria: e.category, classificacao: fromCls }, para: { categoria: to.name, classificacao: toCls }, lote: batch },
      });
      n++;
    }
    return n;
  });
}

export async function reclassHistory(ctx: Ctx, expenseId: string) {
  await requireView(ctx);
  return query<{ created_at: Date; from_name: string; to_name: string; reason: string; who: string }>(getPool(),
    `SELECT r.created_at, f.name AS from_name, t.name AS to_name, r.reason, u.display_name AS who FROM expense_reclassifications r
       JOIN finance_categories f ON f.id = r.from_category_id JOIN finance_categories t ON t.id = r.to_category_id JOIN users u ON u.id = r.created_by
      WHERE r.expense_id = $1 ORDER BY r.created_at DESC`, [z.uuid().parse(expenseId)]);
}

// ---------------------------------------------------------------------------
// Tratamento fiscal distinto (ajuste 5; CNN, art. 193-A, § 2º): despesa cujo tratamento no Livro Caixa difere do LDARD.

const fiscalSchema = z.object({ differs: z.boolean(), note: z.string().trim().max(500).optional() });
export async function setFiscalTreatment(ctx: Ctx, expenseId: string, input: z.input<typeof fiscalSchema>): Promise<void> {
  if (!canEditPlan(ctx)) throw new ForbiddenError();
  await requireView(ctx);
  const d = fiscalSchema.parse(input);
  if (d.differs && (d.note?.length ?? 0) < 5) throw new AppError('Descreva o tratamento fiscal diferente (mínimo 5 caracteres).');
  await tx(async (c) => {
    const e = await queryOne<{ description: string }>(c, 'SELECT description FROM expenses WHERE id = $1', [z.uuid().parse(expenseId)]);
    if (!e) throw new NotFoundError('Despesa não encontrada.');
    const prev = await queryOne<{ differs: boolean; note: string | null }>(c, 'SELECT differs, note FROM expense_fiscal_treatments WHERE expense_id = $1 ORDER BY created_at DESC LIMIT 1', [expenseId]);
    await query(c, 'INSERT INTO expense_fiscal_treatments (expense_id, differs, note, created_by) VALUES ($1,$2,$3,$4)', [expenseId, d.differs, d.note || null, ctx.principal.userId]);
    await audit(c, ctx, {
      action: 'DESPESA_TRATAMENTO_FISCAL', entityType: 'expense', entityId: expenseId,
      summary: `${e.description}: ${d.differs ? `tratamento fiscal distinto do LDARD — ${d.note}` : 'mesmo tratamento do LDARD'}`,
      data: { de: prev ?? null, para: { differs: d.differs, note: d.note ?? null } },
    });
  });
}

export async function currentFiscalTreatment(expenseId: string) {
  return queryOne<{ differs: boolean; note: string | null; created_at: Date; who: string }>(getPool(),
    `SELECT t.differs, t.note, t.created_at, u.display_name AS who FROM expense_fiscal_treatments t JOIN users u ON u.id = t.created_by
      WHERE t.expense_id = $1 ORDER BY t.created_at DESC LIMIT 1`, [z.uuid().parse(expenseId)]);
}
