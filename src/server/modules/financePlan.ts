import { z } from 'zod';
import { getPool, query, queryOne, tx } from '../db.ts';
import type { Ctx } from '../context.ts';
import { can } from '../authz.ts';
import { audit } from '../audit.ts';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../errors.ts';
import { requireFullFinance } from './financeAccess.ts';
import { getTemplate } from './asgard.ts';

// Plano de contas financeiro (Etapa 1 do módulo de Gestão Financeira). Cada rubrica tem, de forma independente:
// dedutibilidade no IR, presença no Livro de Receita e Despesa (LDARD), no Livro Caixa (Carnê-Leão) e no Livro Diário
// Resumido, Categoria CNJ e natureza financeira. Configuração não autoriza dedução: as "condicionadas" ficam com
// validação pendente até a conferência jurídica e tributária. Alterações exigem justificativa e geram histórico.

export const CNJ_LABEL = {
  DESPESAS_LEGAIS: 'Despesas Legais',
  DESPESAS_FUNCIONAMENTO: 'Despesas de Funcionamento',
  OUTRAS_DESPESAS: 'Outras Despesas',
  NAO_SE_APLICA: 'Não se aplica (não é despesa)',
} as const;
export type CnjCategory = keyof typeof CNJ_LABEL;

export const NATURE_LABEL = {
  RECEITA_PROPRIA: 'Receita própria', DESPESA_DEDUTIVEL: 'Despesa própria dedutível', DESPESA_NAO_DEDUTIVEL: 'Despesa própria não dedutível',
  DEPOSITO_PREVIO: 'Depósito prévio', REPASSE_TERCEIROS: 'Repasse de terceiros', REPASSE_LEGAL: 'Repasse legal', TRIBUTO_PROPRIO: 'Tributo próprio',
  RETENCAO: 'Retenção', RESTITUICAO: 'Restituição', ESTORNO: 'Estorno', TRANSFERENCIA_INTERNA: 'Transferência interna', ADIANTAMENTO: 'Adiantamento',
  APORTE: 'Aporte', RETIRADA_RESULTADO: 'Retirada de resultado', MOVIMENTACAO_FINANCEIRA: 'Movimentação exclusivamente financeira',
} as const;
export type Nature = keyof typeof NATURE_LABEL;
/** Naturezas que são despesa própria da serventia (podem ser dedutíveis e entrar no Livro Caixa). */
export const OWN_EXPENSE: Nature[] = ['DESPESA_DEDUTIVEL', 'DESPESA_NAO_DEDUTIVEL', 'TRIBUTO_PROPRIO'];

export type PlanRow = {
  id: string; code: string; name: string; active: boolean; legacy: boolean; parent_id: string | null; parent_code: string | null; parent_name: string | null;
  deductible: boolean; in_ldard: boolean; in_livro_caixa: boolean; in_diario_resumido: boolean; cnj_category: CnjCategory | null; nature: Nature | null;
  legal_basis: string | null; notes: string | null; officer_code: string | null; asgard_type: string | null; valid_from: string | null; valid_until: string | null;
  needs_review: boolean; original_flags: string | null; used: number;
};

const SELECT = `SELECT c.id, c.code, c.name, c.active, c.legacy, c.parent_id, p.code AS parent_code, p.name AS parent_name, c.deductible, c.in_ldard,
       c.in_livro_caixa, c.in_diario_resumido, c.cnj_category, c.nature, c.legal_basis, c.notes, c.officer_code, c.asgard_type, c.valid_from, c.valid_until,
       c.needs_review, c.original_flags, (SELECT count(*)::int FROM expenses e WHERE e.category_id = c.id) AS used
  FROM finance_categories c LEFT JOIN finance_parent_categories p ON p.id = c.parent_id`;

/** Quem vê o plano: quem vê todo o financeiro. Quem altera: a Oficial ou quem tem "financeiro.plano_contas". */
async function requireView(ctx: Ctx) {
  if (!ctx.principal.isOwner && !can(ctx.principal, 'financeiro.cadastros') && !can(ctx.principal, 'financeiro.plano_contas')) throw new ForbiddenError();
  await requireFullFinance(getPool(), ctx.principal);
}
export function canEditPlan(ctx: Ctx): boolean {
  return ctx.principal.isOwner || can(ctx.principal, 'financeiro.plano_contas');
}

/** Alertas de coerência de uma rubrica (não acusam irregularidade: indicam o que conferir). */
export function planWarnings(r: Pick<PlanRow, 'deductible' | 'in_ldard' | 'in_livro_caixa' | 'nature' | 'cnj_category' | 'needs_review' | 'asgard_type' | 'parent_id' | 'legacy'>, asgardTypes?: Set<string>): string[] {
  const w: string[] = [];
  if (r.legacy) return ['Categoria anterior ao plano de contas (legado).'];
  if (r.needs_review) w.push('Validação jurídica e tributária pendente.');
  if (!r.parent_id) w.push('Sem Categoria Pai.');
  if (!r.nature) w.push('Sem natureza financeira.');
  if (!r.cnj_category) w.push('Sem Categoria CNJ.');
  if (r.deductible && !r.in_livro_caixa) w.push('Marcada como dedutível, mas fora do Livro Caixa.');
  if (r.in_livro_caixa && !r.deductible && r.nature !== 'RESTITUICAO') w.push('No Livro Caixa sem ser dedutível.');
  if (r.nature && !OWN_EXPENSE.includes(r.nature) && r.in_ldard && !['RESTITUICAO'].includes(r.nature)) w.push('Natureza que não é despesa própria marcada para o LDARD.');
  if (r.nature && OWN_EXPENSE.includes(r.nature) && r.cnj_category === 'NAO_SE_APLICA') w.push('Despesa própria sem Categoria CNJ aplicável.');
  if (asgardTypes && !r.asgard_type) w.push('Sem correspondência no Asgard.');
  else if (asgardTypes && r.asgard_type && !asgardTypes.has(r.asgard_type)) w.push('Tipo do Asgard ausente do modelo em uso.');
  return w;
}

export async function listPlan(ctx: Ctx, f: { q?: string; parent?: string; pending?: boolean; includeLegacy?: boolean } = {}) {
  await requireView(ctx);
  const db = getPool();
  const rows = await query<PlanRow>(db, `${SELECT} WHERE c.kind <> 'RECEITA' ORDER BY p.code NULLS LAST, c.name`);
  const tpl = await getTemplate(db);
  const types = tpl ? new Set(tpl.types) : undefined;
  const q = f.q?.trim().toLowerCase();
  const parents = await query<{ id: string; code: string; name: string }>(db, 'SELECT id, code, name FROM finance_parent_categories ORDER BY code');
  const out = rows
    .filter((r) => f.includeLegacy || !r.legacy)
    .filter((r) => !f.parent || r.parent_id === f.parent)
    .filter((r) => !q || r.name.toLowerCase().includes(q) || r.code.toLowerCase().includes(q))
    .map((r) => ({ ...r, warnings: planWarnings(r, types) }))
    .filter((r) => !f.pending || r.warnings.length > 0);
  return { rows: out, parents, template: !!tpl };
}

const flags = {
  deductible: z.boolean(), inLdard: z.boolean(), inLivroCaixa: z.boolean(), inDiarioResumido: z.boolean(),
  cnjCategory: z.enum(Object.keys(CNJ_LABEL) as [CnjCategory, ...CnjCategory[]], { error: 'Escolha a Categoria CNJ.' }),
  nature: z.enum(Object.keys(NATURE_LABEL) as [Nature, ...Nature[]], { error: 'Escolha a natureza financeira.' }),
};
const categorySchema = z.object({
  id: z.uuid().optional(),
  name: z.string().trim().min(3, 'Informe o nome da rubrica.').max(160),
  parentId: z.uuid({ error: 'Escolha a Categoria Pai.' }),
  active: z.boolean(),
  ...flags,
  legalBasis: z.string().trim().max(2000).optional(),
  notes: z.string().trim().max(2000).optional(),
  officerCode: z.string().trim().max(60).optional(),
  asgardType: z.string().trim().max(200).optional(),
  validFrom: z.iso.date().nullable().optional(),
  validUntil: z.iso.date().nullable().optional(),
  reviewed: z.boolean().default(false),
  reason: z.string().trim().max(1000).optional(),
});
export type CategoryInput = z.input<typeof categorySchema>;

/** Cria ou altera uma rubrica. Toda alteração exige justificativa; a versão anterior fica no histórico. */
export async function saveCategory(ctx: Ctx, input: CategoryInput): Promise<string> {
  if (!canEditPlan(ctx)) throw new ForbiddenError('Alterar o plano de contas cabe à Oficial (ou a quem ela autorizar).');
  await requireFullFinance(getPool(), ctx.principal);
  const d = categorySchema.parse(input);
  if (d.id && (!d.reason || d.reason.length < 5)) throw new AppError('Informe a justificativa da alteração (fica no histórico e na Auditoria).');
  if (d.validFrom && d.validUntil && d.validUntil < d.validFrom) throw new AppError('O fim da vigência é anterior ao início.');
  if (!OWN_EXPENSE.includes(d.nature) && (d.deductible || (d.inLivroCaixa && d.nature !== 'RESTITUICAO'))) {
    throw new AppError(`${NATURE_LABEL[d.nature]} não é despesa própria: não pode ser dedutível nem entrar no Livro Caixa.`);
  }
  if (d.asgardType) {
    const tpl = await getTemplate();
    if (tpl && !tpl.types.includes(d.asgardType)) throw new AppError('Tipo inexistente no modelo do Asgard em uso.');
  }
  return tx(async (c) => {
    const before = d.id ? await queryOne<PlanRow>(c, `${SELECT} WHERE c.id = $1 FOR UPDATE OF c`, [d.id]) : null;
    if (d.id && !before) throw new NotFoundError('Rubrica não encontrada.');
    const params = [d.name, d.parentId, d.active, d.deductible, d.inLdard, d.inLivroCaixa, d.inDiarioResumido, d.cnjCategory, d.nature,
      d.legalBasis || null, d.notes || null, d.officerCode || null, d.asgardType || null, d.validFrom ?? null, d.validUntil ?? null];
    const needsReview = d.reviewed ? false : before ? before.needs_review : false;
    const id = d.id
      ? (await queryOne<{ id: string }>(c, `UPDATE finance_categories SET name=$1, parent_id=$2, active=$3, deductible=$4, in_ldard=$5, in_livro_caixa=$6,
           in_diario_resumido=$7, cnj_category=$8, nature=$9, legal_basis=$10, notes=$11, officer_code=$12, asgard_type=$13, valid_from=$14, valid_until=$15,
           needs_review=$16, legacy=false WHERE id=$17 RETURNING id`, [...params, needsReview, d.id]).catch(dup))!.id
      : (await queryOne<{ id: string }>(c, `INSERT INTO finance_categories (code, name, kind, parent_id, active, deductible, in_ldard, in_livro_caixa,
           in_diario_resumido, cnj_category, nature, legal_basis, notes, officer_code, asgard_type, valid_from, valid_until, sort_order)
           VALUES ((SELECT 'PC' || p.code || '_' || lpad((coalesce(max(substring(x.code from '_(\d+)$')::int), 0) + 1)::text, 3, '0')
                      FROM finance_parent_categories p LEFT JOIN finance_categories x ON x.code LIKE 'PC' || p.code || '\_%'
                     WHERE p.id = $2 GROUP BY p.code),
                   $1, CASE WHEN (SELECT code FROM finance_parent_categories WHERE id = $2) = '01' THEN 'PESSOAL' ELSE 'DESPESA_VARIAVEL' END,
                   $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, 0) RETURNING id`, params).catch(dup))!.id;
    const after = await queryOne<PlanRow>(c, `${SELECT} WHERE c.id = $1`, [id]);
    const changes: Record<string, { de: unknown; para: unknown }> = {};
    if (before) {
      for (const k of ['name', 'parent_code', 'active', 'deductible', 'in_ldard', 'in_livro_caixa', 'in_diario_resumido', 'cnj_category', 'nature',
        'legal_basis', 'officer_code', 'asgard_type', 'valid_from', 'valid_until', 'needs_review'] as const) {
        if (JSON.stringify(before[k]) !== JSON.stringify(after![k])) changes[k] = { de: before[k], para: after![k] };
      }
    }
    await query(c, 'INSERT INTO finance_category_history (category_id, snapshot, changes, reason, changed_by) VALUES ($1,$2,$3,$4,$5)',
      [id, JSON.stringify(after), JSON.stringify(changes), d.reason || (before ? null : 'Rubrica criada'), ctx.principal.userId]);
    await audit(c, ctx, { action: before ? 'PLANO_CONTAS_ALTERADO' : 'PLANO_CONTAS_CRIADO', entityType: 'finance_category', entityId: id,
      summary: `${before ? 'Rubrica alterada' : 'Rubrica criada'}: ${d.name}${Object.keys(changes).length ? ` (${Object.keys(changes).join(', ')})` : ''}${d.reason ? ` — ${d.reason}` : ''}`,
      data: { changes } });
    return id;
  });
}
function dup(e: { code?: string }): never {
  if (e.code === '23505') throw new ConflictError('Já existe rubrica com este nome.');
  if (e.code === '23514') throw new AppError('Combinação inválida: repasse, retenção ou movimentação financeira não podem ser dedutíveis nem entrar no Livro Caixa.');
  throw e;
}

export async function categoryHistory(ctx: Ctx, id: string) {
  await requireView(ctx);
  return query<{ id: string; changes: Record<string, { de: unknown; para: unknown }>; reason: string | null; changed_by_name: string | null; changed_at: Date }>(getPool(),
    `SELECT h.id, h.changes, h.reason, u.display_name AS changed_by_name, h.changed_at FROM finance_category_history h LEFT JOIN users u ON u.id = h.changed_by
      WHERE h.category_id = $1 ORDER BY h.changed_at DESC`, [z.uuid().parse(id)]);
}

const yn = (b: boolean) => (b ? 'Sim' : 'Não');
const csvCell = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function toCsv(rows: unknown[][]): Buffer {
  return Buffer.from(`﻿${rows.map((r) => r.map(csvCell).join(';')).join('\r\n')}\r\n`, 'utf8');
}

/** Exportação integral do plano de contas (CSV para Excel), com a Categoria CNJ por extenso. Auditada. */
export async function exportPlanCsv(ctx: Ctx): Promise<Buffer> {
  const { rows } = await listPlan(ctx, { includeLegacy: true });
  await audit(getPool(), ctx, { action: 'PLANO_CONTAS_EXPORTADO', entityType: 'relatorio', entityId: 'plano-de-contas', summary: `Plano de contas exportado (${rows.length} rubricas)` });
  return toCsv([
    ['Código', 'Categoria Pai', 'Nome da categoria', 'Registro ativo?', 'Dedutível do IR?', 'Apresentar no Livro de Receita e Despesa?',
      'Apresentar no Livro Caixa — Carnê-Leão?', 'Apresentar no Livro Diário Resumido?', 'Categoria CNJ', 'Natureza financeira', 'Fundamento normativo',
      'Observações', 'Código ASGARD', 'Código Officer', 'Início da vigência', 'Fim da vigência', 'Validação pendente', 'Classificação original', 'Alertas'],
    ...rows.map((r) => [r.code, r.parent_code ? `${r.parent_code} — ${r.parent_name}` : (r.legacy ? 'Legado' : ''), r.name, yn(r.active), yn(r.deductible),
      yn(r.in_ldard), yn(r.in_livro_caixa), yn(r.in_diario_resumido), r.cnj_category ? CNJ_LABEL[r.cnj_category] : '', r.nature ? NATURE_LABEL[r.nature] : '',
      r.legal_basis, r.notes, r.asgard_type, r.officer_code, r.valid_from, r.valid_until, yn(r.needs_review), r.original_flags, r.warnings.join(' ')]),
  ]);
}

/** Classificação da rubrica no momento do pagamento (congelada em expense_payments.classification). */
export async function classificationOf(db: Parameters<typeof queryOne>[0], categoryId: string) {
  const r = await queryOne<PlanRow>(db, `${SELECT} WHERE c.id = $1`, [categoryId]);
  if (!r) return null;
  return {
    categoria: r.name, codigo: r.code, categoriaPai: r.parent_code ? `${r.parent_code} — ${r.parent_name}` : null, dedutivel: r.deductible, ldard: r.in_ldard,
    livroCaixa: r.in_livro_caixa, diarioResumido: r.in_diario_resumido, cnj: r.cnj_category, natureza: r.nature, validacaoPendente: r.needs_review, asgard: r.asgard_type,
  };
}
export type Classification = NonNullable<Awaited<ReturnType<typeof classificationOf>>>;
