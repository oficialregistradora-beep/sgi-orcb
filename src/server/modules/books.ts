import { z } from 'zod';
import { type Db, getPool, query, queryOne, tx } from '../db.ts';
import type { Ctx } from '../context.ts';
import { can } from '../authz.ts';
import { audit } from '../audit.ts';
import { AppError, ForbiddenError, NotFoundError } from '../errors.ts';
import { canonicalJson, sha256Hex } from '../crypto.ts';
import { getNumberSetting, getSetting, invalidateSettingsCache } from '../settings.ts';
import { formatCents, toCents } from '../../domain/money.ts';
import { addDays, todayLocal, weekdayOf } from '../../domain/time.ts';
import { writeZip } from '../xlsx.ts';
import { renderBook, type BookColumn, type BookRow, type Institution } from '../pdf/book.ts';
import { bookMonth, listDeposits, SPECIALTIES, type Specialty } from './prepaid.ts';

// Central de Livros Digitais (Etapa 3). Os livros são montados a partir dos lançamentos gravados (nunca de valores da
// tela). Preliminar: qualquer momento, com marca d'água. Definitivo: só com o mês encerrado, a identificação da serventia
// completa e sem pendência impeditiva; fica guardado com hash e versão. Retificação: nova versão, a anterior é preservada.

export const BOOKS = {
  LDARD: { title: 'Livro Diário Auxiliar da Receita e da Despesa', prefix: 'LDARD', orientation: 'landscape' as const, perSpecialty: false },
  LIVRO_CAIXA: { title: 'Livro Caixa — Carnê-Leão (escrituração fiscal)', prefix: 'LIVRO_CAIXA_FISCAL', orientation: 'portrait' as const, perSpecialty: false },
  DEPOSITO_PREVIO: { title: 'Livro de Controle de Depósito Prévio', prefix: 'LIVRO_DEPOSITO_PREVIO', orientation: 'landscape' as const, perSpecialty: false },
  REGISTROS_FINANCEIROS: { title: 'Livro de Registros Financeiros', prefix: 'LIVRO_REGISTROS_FINANCEIROS', orientation: 'landscape' as const, perSpecialty: false },
  DIARIO_RESUMIDO: { title: 'Livro Diário Resumido (relatório gerencial)', prefix: 'LIVRO_DIARIO_RESUMIDO', orientation: 'portrait' as const, perSpecialty: false },
} as const;
export type BookType = keyof typeof BOOKS;
/** Relatórios gerenciais: não há norma que os exija (ordem corretiva, ajuste 8). */
export const MANAGEMENT_ONLY: BookType[] = ['DIARIO_RESUMIDO'];
export type Issue = { level: 'BLOQUEIO' | 'ALERTA'; message: string };
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

export function bookAccess(ctx: Ctx) {
  const p = ctx.principal;
  return { ver: p.isOwner || can(p, 'livros.ver'), gerar: p.isOwner || can(p, 'livros.gerar'), retificar: p.isOwner || can(p, 'livros.retificar') };
}
function requireView(ctx: Ctx) { if (!bookAccess(ctx).ver) throw new ForbiddenError(); }

export async function getInstitution(db: Db = getPool()): Promise<Institution> {
  const g = (k: string) => getSetting<string>(db, `serventia.${k}`, '');
  return { nome: await g('nome'), cns: await g('cns'), comarca: await g('comarca'), municipio: await g('municipio'), titular: await g('titular'), cargo: (await g('cargo')) || 'Oficial Registradora' };
}

const instSchema = z.object({
  nome: z.string().trim().min(5, 'Informe o nome da serventia.').max(200), cns: z.string().trim().regex(/^\d{2}\.?\d{3}-?\d$|^\d{6}$/, 'CNS no formato 00.000-0.'),
  comarca: z.string().trim().min(2).max(100), municipio: z.string().trim().min(2).max(100), titular: z.string().trim().min(3).max(200), cargo: z.string().trim().min(3).max(100),
});
export async function saveInstitution(ctx: Ctx, input: z.input<typeof instSchema>): Promise<void> {
  if (!ctx.principal.isOwner) throw new ForbiddenError('Somente a Oficial altera a identificação da serventia nos livros.');
  const d = instSchema.parse(input);
  await tx(async (c) => {
    for (const [k, v] of Object.entries(d)) await query(c, 'UPDATE settings SET value = $2, updated_by = $3, updated_at = now() WHERE key = $1', [`serventia.${k}`, JSON.stringify(v), ctx.principal.userId]);
    await audit(c, ctx, { action: 'LIVROS_IDENTIFICACAO', entityType: 'setting', entityId: 'serventia', summary: `Identificação da serventia nos livros: ${d.nome}, CNS ${d.cns}` });
  });
  invalidateSettingsCache();
}

function monthBounds(period: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new AppError('Período inválido.');
  const [y, m] = period.split('-').map(Number) as [number, number];
  return { from: `${period}-01`, to: `${period}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`, label: `${MONTHS[m - 1]![0]!.toUpperCase()}${MONTHS[m - 1]!.slice(1)} de ${y}` };
}
const br = (iso: string) => iso.split('-').reverse().join('/');
const money = (c: number) => formatCents(c).replace('R$', '').trim();

type Built = { columns: BookColumn[]; rows: BookRow[]; entries: number; issues: Issue[]; data: unknown; notes?: string[] };

/** Despesas pagas no mês com a classificação congelada no pagamento (ou a atual, para pagamentos anteriores ao plano). */
async function paidExpenses(db: Db, from: string, to: string) {
  const rows = await query<{ expense_id: string; paid_on: string; amount: string; description: string; supplier: string | null; fiscal_doc: string | null;
    has_nf: boolean; has_receipt: boolean; cls: Record<string, unknown> | null; late: string; differs: boolean | null; fiscal_note: string | null; reclassified: boolean; cur_ldard: boolean; cur_lc: boolean; cur_dr: boolean; cur_review: boolean; legacy: boolean; parent: string | null; category: string }>(db,
    `SELECT p.expense_id, p.paid_on, p.amount::text, e.description, s.name AS supplier, x.fiscal_doc,
            EXISTS (SELECT 1 FROM finance_attachments a WHERE a.expense_id = e.id AND a.kind = 'NOTA_FISCAL') AS has_nf,
            EXISTS (SELECT 1 FROM finance_attachments a WHERE a.expense_id = e.id AND a.kind = 'COMPROVANTE') AS has_receipt,
            coalesce((SELECT r.to_classification FROM expense_reclassifications r WHERE r.expense_id = e.id ORDER BY r.created_at DESC LIMIT 1), p.classification) AS cls,
            EXISTS (SELECT 1 FROM expense_reclassifications r WHERE r.expense_id = e.id) AS reclassified, p.late_charges::text AS late,
            (SELECT t.differs FROM expense_fiscal_treatments t WHERE t.expense_id = e.id ORDER BY t.created_at DESC LIMIT 1) AS differs,
            (SELECT t.note FROM expense_fiscal_treatments t WHERE t.expense_id = e.id ORDER BY t.created_at DESC LIMIT 1) AS fiscal_note,
            fc.in_ldard AS cur_ldard, fc.in_livro_caixa AS cur_lc, fc.in_diario_resumido AS cur_dr, fc.needs_review AS cur_review, fc.legacy,
            CASE WHEN pc.code IS NULL THEN NULL ELSE pc.code || ' — ' || pc.name END AS parent, fc.name AS category
       FROM expense_payments p JOIN expenses e ON e.id = p.expense_id JOIN v_expense_category vc ON vc.expense_id = e.id JOIN finance_categories fc ON fc.id = vc.category_id
       LEFT JOIN finance_parent_categories pc ON pc.id = fc.parent_id LEFT JOIN suppliers s ON s.id = e.supplier_id LEFT JOIN expense_asgard x ON x.expense_id = e.id
      WHERE p.paid_on BETWEEN $1 AND $2 ORDER BY p.paid_on, e.description`, [from, to]);
  return rows.map((r) => ({
    ...r, cents: toCents(r.amount), lateCents: toCents(r.late), history: r.supplier && !r.description.includes(r.supplier) ? `${r.description} — ${r.supplier}` : r.description,
    ldard: r.cls ? Boolean(r.cls.ldard) : r.cur_ldard, livroCaixa: r.cls ? Boolean(r.cls.livroCaixa) : r.cur_lc, diario: r.cls ? Boolean(r.cls.diarioResumido) : r.cur_dr,
    review: r.cls ? Boolean(r.cls.validacaoPendente) : r.cur_review, docKind: r.has_nf ? 'Nota fiscal' : r.fiscal_doc ? 'Documento fiscal' : r.has_receipt ? 'Recibo/comprovante' : '—',
  }));
}

const RECEITAS_PENDENTES: Issue = { level: 'BLOQUEIO', message: 'Receitas dos atos (código do ato, selo, emolumentos, FRJ, ISSQN, por especialidade) ainda não importadas do Asgard: o livro definitivo depende delas.' };

function withDailyTotals<T extends { date: string }>(items: T[], line: (x: T) => BookRow, total: (xs: T[], label: string) => BookRow): BookRow[] {
  const rows: BookRow[] = [];
  const days = [...new Set(items.map((i) => i.date))];
  for (const d of days) {
    const xs = items.filter((i) => i.date === d);
    rows.push(...xs.map(line), { ...total(xs, `Total do dia ${br(d)}`), kind: 'subtotal' });
  }
  return rows;
}

async function build(db: Db, type: BookType, period: string, specialty: Specialty | null): Promise<Built> {
  const { from, to } = monthBounds(period);
  if (type === 'DEPOSITO_PREVIO') {
    const b = await bookMonth({ principal: { isOwner: true } } as Ctx, period, specialty ?? undefined);
    const cell = (c: number) => (c ? money(c) : '');
    const rows: BookRow[] = [{ cells: { hist: 'Saldo anterior', saldo: money(b.opening) }, kind: 'section' },
      ...b.lines.map((l) => ({ cells: { data: br(l.date), num: l.number, prot: `${l.specialty} · ${l.protocol}`, hist: l.history, dep: cell(l.received), conv: cell(l.converted),
        rep: cell(l.passed), rest: cell(l.refunded), est: cell(l.reversed), saldo: money(l.balanceAfter) } })),
      { cells: { hist: 'Totais do mês', dep: cell(b.totals.received), conv: cell(b.totals.converted), rep: cell(b.totals.passed), rest: cell(b.totals.refunded), est: cell(b.totals.reversed) }, kind: 'total' },
      { cells: { hist: 'Saldo final (soma dos saldos dos protocolos)', saldo: money(b.closing) }, kind: 'total' }];
    const overdue = (await query<{ n: number }>(db, `SELECT count(*)::int AS n FROM prepaid_deposits d WHERE d.refund_due_on < $1 AND d.amount > coalesce((SELECT sum(m.amount) FROM prepaid_movements m
      WHERE m.deposit_id = d.id AND m.kind <> 'ESTORNO' AND NOT EXISTS (SELECT 1 FROM prepaid_movements e WHERE e.reverses_id = m.id)), 0)`, [todayLocal()]))[0]!.n;
    return {
      columns: [{ key: 'data', title: 'Data', width: 7 }, { key: 'num', title: 'Nº', width: 10 }, { key: 'prot', title: 'Protocolo', width: 10 }, { key: 'hist', title: 'Histórico', width: 26 },
        { key: 'dep', title: 'Depósito', width: 8, align: 'right' }, { key: 'conv', title: 'Conversão', width: 8, align: 'right' }, { key: 'rep', title: 'Repasses e destinações', width: 9, align: 'right' },
        { key: 'rest', title: 'Restituição', width: 8, align: 'right' }, { key: 'est', title: 'Estorno', width: 7, align: 'right' }, { key: 'saldo', title: 'Saldo do protocolo', width: 9, align: 'right' }],
      rows, entries: b.lines.length, data: b,
      issues: overdue ? [{ level: 'ALERTA', message: `${overdue} depósito(s) com restituição vencida (art. 256-B, § 3º).` }] : [],
    };
  }
  if (type === 'REGISTROS_FINANCEIROS') {
    type Mv = { date: string; origin: string; history: string; how: string; inC: number; outC: number; who: string };
    const cash = await query<{ d: string; kind: string; method: string; amount: string; protocol: string | null; payee: string | null; description: string | null; code: string; who: string }>(db,
      `SELECT s.work_date AS d, e.kind, e.method, e.amount::text, e.protocol, e.payee, e.description, r.code, u.display_name AS who
         FROM cash_entries e JOIN cash_sessions s ON s.id = e.session_id JOIN cash_registers r ON r.id = s.register_id JOIN users u ON u.id = e.operator_id
        WHERE s.work_date BETWEEN $1 AND $2 ORDER BY s.work_date, e.created_at`, [from, to]);
    const IN = new Set(['ENTRADA', 'SUPRIMENTO']);
    const mv: Mv[] = cash.map((e) => {
      const c = toCents(e.amount);
      const isIn = e.kind === 'ESTORNO' ? false : IN.has(e.kind);
      return { date: e.d, origin: `Caixa ${e.code}`, history: `${e.kind.replace('_', ' ').toLowerCase()}${e.protocol ? ` · prot. ${e.protocol}` : ''}${e.payee ? ` · ${e.payee}` : ''}${e.description ? ` · ${e.description}` : ''}`,
        how: e.method.replace('_', ' ').toLowerCase(), inC: isIn ? c : 0, outC: isIn ? 0 : c, who: e.who };
    });
    for (const p of await paidExpenses(db, from, to)) mv.push({ date: p.paid_on, origin: 'Pagamento', history: `${p.history} (${p.category})`, how: '', inC: 0, outC: p.cents, who: '' });
    const dep = await query<{ d: string; number: string; protocol: string; amount: string; method: string; who: string }>(db,
      `SELECT d.received_on AS d, d.number, d.protocol, d.amount::text, d.method, u.display_name AS who FROM prepaid_deposits d JOIN users u ON u.id = d.created_by
        WHERE d.received_on BETWEEN $1 AND $2`, [from, to]);
    for (const d of dep) mv.push({ date: d.d, origin: 'Depósito prévio', history: `${d.number} · prot. ${d.protocol}`, how: d.method.toLowerCase(), inC: toCents(d.amount), outC: 0, who: d.who });
    const movs = await query<{ d: string; kind: string; amount: string; number: string; who: string }>(db,
      `SELECT m.occurred_on AS d, m.kind, m.amount::text, d.number, u.display_name AS who FROM prepaid_movements m JOIN prepaid_deposits d ON d.id = m.deposit_id JOIN users u ON u.id = m.created_by
        WHERE m.occurred_on BETWEEN $1 AND $2 AND m.kind IN ('RESTITUICAO','CONSIGNACAO','REPASSE','DILIGENCIA','PUBLICACAO','POSTAGEM')`, [from, to]);
    for (const m of movs) mv.push({ date: m.d, origin: 'Depósito prévio', history: `${m.kind.toLowerCase()} · ${m.number}`, how: '', inC: 0, outC: toCents(m.amount), who: m.who });
    mv.sort((a, b) => a.date.localeCompare(b.date));
    const tot = (xs: Mv[], label: string): BookRow => ({ cells: { hist: label, in: money(xs.reduce((a, x) => a + x.inC, 0)), out: money(xs.reduce((a, x) => a + x.outC, 0)) } });
    return {
      columns: [{ key: 'data', title: 'Data', width: 7 }, { key: 'orig', title: 'Origem', width: 11 }, { key: 'hist', title: 'Histórico', width: 38 }, { key: 'how', title: 'Forma', width: 9 },
        { key: 'in', title: 'Entrada', width: 9, align: 'right' }, { key: 'out', title: 'Saída', width: 9, align: 'right' }, { key: 'who', title: 'Responsável', width: 13 }],
      rows: [...withDailyTotals(mv, (x) => ({ cells: { data: br(x.date), orig: x.origin, hist: x.history, how: x.how, in: x.inC ? money(x.inC) : '', out: x.outC ? money(x.outC) : '', who: x.who } }), tot),
        { ...tot(mv, 'Total do mês'), kind: 'total' }],
      entries: mv.length, data: mv, issues: [],
      notes: ['Registro de todas as movimentações financeiras do mês (caixa, pagamentos e depósitos prévios), inclusive as que não integram o Livro Diário Auxiliar. Não se confunde com a receita líquida administrativa.'],
    };
  }
  const exp = await paidExpenses(db, from, to);
  if (type === 'LDARD') {
    const list = exp.filter((e) => e.ldard).map((e) => ({ ...e, date: e.paid_on }));
    const issues: Issue[] = [RECEITAS_PENDENTES];
    const noDoc = list.filter((e) => e.docKind === '—').length;
    if (noDoc) issues.push({ level: 'ALERTA', message: `${noDoc} despesa(s) sem documento comprobatório identificado.` });
    const rev = list.filter((e) => e.review).length;
    if (rev) issues.push({ level: 'ALERTA', message: `${rev} despesa(s) em rubrica com validação jurídica e tributária pendente.` });
    const leg = list.filter((e) => e.legacy).length;
    if (leg) issues.push({ level: 'ALERTA', message: `${leg} despesa(s) em categoria antiga (legado), sem classificação do plano de contas: reclassifique em Financeiro → Plano de contas → Reclassificar despesas. Enquanto isso, elas não entram no Livro Caixa.` });
    const tot = (xs: typeof list, label: string): BookRow => ({ cells: { hist: label, valor: money(xs.reduce((a, x) => a + x.cents, 0)) } });
    return {
      columns: [{ key: 'data', title: 'Data do pagamento', width: 9 }, { key: 'hist', title: 'Histórico', width: 46 }, { key: 'esp', title: 'Espécie do documento', width: 13 },
        { key: 'num', title: 'Número', width: 12 }, { key: 'valor', title: 'Valor', width: 10, align: 'right' }],
      rows: [{ cells: { hist: 'RECEITAS — pendentes de importação do sistema de atos (Asgard)' }, kind: 'section' }, { cells: { hist: 'DESPESAS (CNFE-SC, art. 243, II)' }, kind: 'section' },
        ...withDailyTotals(list, (x) => ({ cells: { data: br(x.paid_on), hist: x.history, esp: x.docKind, num: x.fiscal_doc ?? '', valor: money(x.cents) } }), tot),
        { ...tot(list, 'Total das despesas do mês'), kind: 'total' }],
      entries: list.length, data: list.map(({ cls: _c, ...x }) => x), issues,
    };
  }
  if (type === 'LIVRO_CAIXA') {
    const list = exp.filter((e) => e.livroCaixa).map((e) => ({ ...e, date: e.paid_on, lcCents: e.cents + e.lateCents }));
    const tot = (xs: typeof list, label: string): BookRow => ({ cells: { hist: label, valor: money(xs.reduce((a, x) => a + x.lcCents, 0)) } });
    const rev = list.filter((e) => e.review).length;
    const legacyOut = exp.filter((e) => e.legacy && !e.livroCaixa).length;
    return {
      columns: [{ key: 'data', title: 'Data', width: 10 }, { key: 'hist', title: 'Histórico', width: 52 }, { key: 'num', title: 'Documento', width: 14 }, { key: 'valor', title: 'Despesa dedutível', width: 14, align: 'right' }],
      rows: [{ cells: { hist: 'RENDIMENTOS — pendentes de importação do sistema de atos (Asgard)' }, kind: 'section' }, { cells: { hist: 'DESPESAS ESCRITURADAS NO LIVRO CAIXA (Lei 8.134/1990, art. 6º)' }, kind: 'section' },
        ...withDailyTotals(list, (x) => ({ cells: { data: br(x.paid_on), hist: x.lateCents ? `${x.history} (guia ${money(x.cents)} + juros de atraso ${money(x.lateCents)})` : x.history,
          num: x.fiscal_doc ?? x.docKind, valor: money(x.lcCents) } }), tot), { ...tot(list, 'Total do mês'), kind: 'total' }],
      entries: list.length, data: list.map(({ cls: _c, ...x }) => x),
      issues: [RECEITAS_PENDENTES,
        ...(legacyOut ? [{ level: 'ALERTA' as const, message: `${legacyOut} despesa(s) paga(s) em categoria antiga não entram no Livro Caixa: reclassifique em Financeiro → Plano de contas → Reclassificar despesas.` }] : []),
        ...(rev ? [{ level: 'ALERTA' as const, message: `${rev} despesa(s) com dedutibilidade pendente de validação: confira com o contador antes de lançar no Carnê-Leão.` }] : [])],
      notes: ['Relatório auxiliar para conferência do contador e lançamento pelos meios oficiais da Receita Federal. A configuração da rubrica, sozinha, não autoriza dedução.'],
    };
  }
  // DIARIO_RESUMIDO
  const list = exp.filter((e) => e.diario);
  const byDay = [...new Set(list.map((e) => e.paid_on))];
  let acc = 0;
  return {
    columns: [{ key: 'data', title: 'Data', width: 14 }, { key: 'rec', title: 'Receitas', width: 18, align: 'right' }, { key: 'desp', title: 'Despesas', width: 18, align: 'right' },
      { key: 'res', title: 'Resultado do dia', width: 18, align: 'right' }, { key: 'acc', title: 'Acumulado', width: 18, align: 'right' }],
    rows: [...byDay.map((d) => { const v = list.filter((e) => e.paid_on === d).reduce((a, e) => a + e.cents, 0); acc -= v; return { cells: { data: br(d), rec: '—', desp: money(v), res: money(-v), acc: money(acc) } }; }),
      { cells: { data: 'Total do mês', rec: '—', desp: money(list.reduce((a, e) => a + e.cents, 0)) }, kind: 'total' }],
    entries: list.length, data: list.map(({ cls: _c, ...x }) => x), issues: [RECEITAS_PENDENTES],
    notes: ['Relatório gerencial: não foi localizada norma que exija este livro. Não substitui o Livro Diário Auxiliar da Receita e da Despesa.'],
  };
}

/** Pendências impeditivas e alertas do livro (identificação, mês encerrado, dados de origem). */
export async function validateBook(ctx: Ctx, type: BookType, period: string, specialty: Specialty | null = null) {
  requireView(ctx);
  const db = getPool();
  const b = await build(db, type, period, specialty);
  const inst = await getInstitution(db);
  const issues: Issue[] = [...b.issues];
  if (!inst.nome || !inst.cns || !inst.titular || !inst.comarca) issues.unshift({ level: 'BLOQUEIO', message: 'Identificação da serventia incompleta (nome, CNS, comarca, titular): preencha em Central de Livros → Identificação.' });
  if (monthBounds(period).to >= todayLocal()) issues.unshift({ level: 'BLOQUEIO', message: 'O mês ainda não terminou: o livro definitivo só é gerado após o encerramento do período.' });
  return { issues, entries: b.entries, blocked: issues.some((i) => i.level === 'BLOQUEIO') };
}

async function renderFor(db: Db, type: BookType, period: string, specialty: Specialty | null, version: number, preliminary: boolean, bookNumber: string | null) {
  const b = await build(db, type, period, specialty);
  const inst = await getInstitution(db);
  const { label, from, to } = monthBounds(period);
  const def = BOOKS[type];
  const scope = specialty ? SPECIALTIES[specialty] : 'Consolidado (todas as especialidades)';
  const integrity = sha256Hex(canonicalJson({ type, period, specialty, data: b.data }));
  const { bytes, pages } = await renderBook({
    title: def.title, period: label, scope, bookNumber, orientation: def.orientation, columns: b.columns, rows: b.rows, institution: inst, version, generatedAt: new Date(), integrity, preliminary,
    notes: [...(b.notes ?? []), ...(preliminary ? (await validateBookIssues(db, b, inst, period)).map((i) => `${i.level === 'BLOQUEIO' ? 'Pendência impeditiva' : 'Alerta'}: ${i.message}`) : [])],
    opening: `Este livro contém os registros de ${def.title}, referentes ao período de ${label} (${scope}), da serventia ${inst.nome || '—'}, CNS ${inst.cns || '—'}, `
      + `comarca de ${inst.comarca || '—'}, ${inst.municipio || '—'}, gerado pelo sistema informatizado da serventia (SGI) a partir dos lançamentos registrados, conforme as normas da `
      + `Corregedoria-Geral do Foro Extrajudicial de Santa Catarina e do Conselho Nacional de Justiça. ${inst.municipio || '—'}, ${br(from)}.`,
    closing: (n) => `Contém este livro ${n} página(s) numeradas sequencialmente, com ${b.entries} lançamento(s) referentes a ${label} (${scope}). `
      + `Código de integridade dos lançamentos (SHA-256): ${integrity}. Versão V${String(version).padStart(2, '0')}. ${inst.municipio || '—'}, ${br(to)}.`,
  });
  return { bytes, pages, integrity, entries: b.entries };
}
async function validateBookIssues(db: Db, b: Built, inst: Institution, period: string): Promise<Issue[]> {
  const out = [...b.issues];
  if (!inst.nome || !inst.cns || !inst.titular || !inst.comarca) out.unshift({ level: 'BLOQUEIO', message: 'Identificação da serventia incompleta.' });
  if (monthBounds(period).to >= todayLocal()) out.unshift({ level: 'BLOQUEIO', message: 'Mês ainda não encerrado.' });
  void db;
  return out;
}

const fileName = (type: BookType, period: string, specialty: Specialty | null, version: number) =>
  `${BOOKS[type].prefix}_${period.replace('-', '_')}_${specialty ?? 'CONSOLIDADO'}_V${String(version).padStart(2, '0')}.pdf`;

/** PDF preliminar (marca d'água; não é guardado). Acesso auditado. */
export async function previewBook(ctx: Ctx, type: BookType, period: string, specialty: Specialty | null = null) {
  requireView(ctx);
  const db = getPool();
  const next = ((await queryOne<{ v: number }>(db, 'SELECT max(version) AS v FROM book_documents WHERE book_type = $1 AND period = $2 AND specialty IS NOT DISTINCT FROM $3', [type, period, specialty]))?.v ?? 0) + 1;
  const r = await renderFor(db, type, period, specialty, next, true, null);
  await audit(db, ctx, { action: 'LIVRO_PRELIMINAR', entityType: 'livro', entityId: `${type}:${period}:${specialty ?? 'CONS'}`, summary: `${BOOKS[type].title} ${period}: PDF preliminar gerado` });
  return { filename: `PRELIMINAR_${fileName(type, period, specialty, next)}`, bytes: r.bytes };
}

/** Gera e guarda o PDF definitivo. Bloqueia com pendência impeditiva. Se já existe versão vigente, use a retificação. */
export async function generateDefinitive(ctx: Ctx, type: BookType, period: string, specialty: Specialty | null = null, bookNumber?: string | null, rectify?: { id: string; reason: string }): Promise<string> {
  const a = bookAccess(ctx);
  if (!(rectify ? a.retificar : a.gerar)) throw new ForbiddenError();
  if (specialty && !BOOKS[type].perSpecialty) throw new AppError(type === 'DEPOSITO_PREVIO' ? 'O Livro de Controle de Depósito Prévio é único (o do Asgard já discrimina as especialidades).' : 'Este livro é consolidado.');
  if (await currentExternal(getPool(), type, period)) throw new AppError('O livro deste mês já foi anexado (impresso pelo Asgard): o SGI não gera outro definitivo do mesmo livro e mês.');
  const v = await validateBook(ctx, type, period, specialty);
  if (v.blocked) throw new AppError(`Livro definitivo bloqueado: ${v.issues.filter((i) => i.level === 'BLOQUEIO').map((i) => i.message).join(' ')}`);
  return tx(async (c) => {
    await query(c, 'SELECT pg_advisory_xact_lock(hashtext($1))', [`livro:${type}:${period}:${specialty ?? ''}`]);
    const current = await queryOne<{ id: string; version: number }>(c,
      "SELECT id, version FROM book_documents WHERE book_type = $1 AND period = $2 AND specialty IS NOT DISTINCT FROM $3 AND status <> 'SUBSTITUIDO' ORDER BY version DESC LIMIT 1", [type, period, specialty]);
    if (current && !rectify) throw new AppError('Este livro já tem versão definitiva. Para alterar, use "Retificar" (gera nova versão e preserva a anterior).');
    if (rectify && current?.id !== rectify.id) throw new AppError('A retificação deve partir da versão vigente.');
    if (rectify && rectify.reason.trim().length < 5) throw new AppError('Informe o motivo da retificação.');
    const last = (await queryOne<{ v: number }>(c, 'SELECT max(version) AS v FROM book_documents WHERE book_type = $1 AND period = $2 AND specialty IS NOT DISTINCT FROM $3', [type, period, specialty]))?.v ?? 0;
    const version = last + 1;
    const r = await renderFor(c, type, period, specialty, version, false, bookNumber || null);
    const filename = fileName(type, period, specialty, version);
    const row = (await queryOne<{ id: string }>(c,
      `INSERT INTO book_documents (book_type, period, specialty, version, book_number, filename, pdf, pdf_sha256, data_sha256, pages, entries, generated_by, rectifies_id, rectify_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [type, period, specialty, version, bookNumber || null, filename, Buffer.from(r.bytes), sha256Hex(Buffer.from(r.bytes)), r.integrity, r.pages, r.entries, ctx.principal.userId,
        rectify?.id ?? null, rectify?.reason.trim() ?? null]))!;
    if (rectify) await query(c, "UPDATE book_documents SET status = 'SUBSTITUIDO' WHERE id = $1", [rectify.id]);
    await audit(c, ctx, { action: rectify ? 'LIVRO_RETIFICADO' : 'LIVRO_DEFINITIVO', entityType: 'book_document', entityId: row.id,
      summary: `${filename}: ${r.pages} página(s), ${r.entries} lançamento(s), integridade ${r.integrity.slice(0, 16)}…${rectify ? ` — retificação: ${rectify.reason.trim()}` : ''}` });
    return row.id;
  });
}

export async function rectifyBook(ctx: Ctx, id: string, reason: string): Promise<string> {
  const b = await queryOne<{ book_type: BookType; period: string; specialty: Specialty | null; book_number: string | null }>(getPool(),
    'SELECT book_type, period, specialty, book_number FROM book_documents WHERE id = $1', [z.uuid().parse(id)]);
  if (!b) throw new NotFoundError('Livro não encontrado.');
  return generateDefinitive(ctx, b.book_type, b.period, b.specialty, b.book_number, { id, reason });
}

/**
 * Importa o PDF assinado fora do SGI. Confere que o arquivo preserva integralmente o PDF gerado (assinatura PAdES
 * incremental) e contém campo de assinatura. A validade do certificado ICP-Brasil é registrada pela Oficial conforme o
 * verificador oficial (ex.: validar.iti.gov.br); o SGI não substitui esse verificador.
 */
export async function importSigned(ctx: Ctx, id: string, file: { name: string; bytes: Uint8Array }, info: { signer?: string | null; check?: string | null }): Promise<void> {
  if (!bookAccess(ctx).gerar) throw new ForbiddenError();
  const signed = Buffer.from(file.bytes);
  if (signed.length > 15 * 1024 * 1024) throw new AppError('Arquivo acima de 15 MB.');
  if (signed.subarray(0, 5).toString('latin1') !== '%PDF-') throw new AppError('O arquivo não é um PDF.');
  await tx(async (c) => {
    const b = await queryOne<{ pdf: Buffer; filename: string; status: string; signed_sha256: string | null }>(c, 'SELECT pdf, filename, status, signed_sha256 FROM book_documents WHERE id = $1 FOR UPDATE', [z.uuid().parse(id)]);
    if (!b) throw new NotFoundError('Livro não encontrado.');
    if (b.signed_sha256) throw new AppError('O arquivo assinado já foi importado.');
    if (b.status === 'SUBSTITUIDO') throw new AppError('Versão substituída por retificação.');
    if (signed.length <= b.pdf.length || !signed.subarray(0, b.pdf.length).equals(b.pdf)) {
      throw new AppError('O arquivo assinado não corresponde ao PDF gerado pelo SGI. Assine o PDF definitivo baixado da Central, sem alterá-lo (assinatura PAdES, que preserva o original).');
    }
    const tail = signed.subarray(b.pdf.length).toString('latin1');
    if (!/\/ByteRange\s*\[/.test(tail) || !/\/Contents\s*</.test(tail)) throw new AppError('Não encontrei a assinatura digital no arquivo importado.');
    const name = file.name.replace(/[^\w.\- ]/g, '_').slice(0, 120);
    await query(c, `UPDATE book_documents SET signed_pdf = $2, signed_sha256 = $3, signed_filename = $4, signed_by_name = $5, signature_check = $6,
                    signed_imported_by = $7, signed_imported_at = now(), status = 'ASSINADO' WHERE id = $1`,
      [id, signed, sha256Hex(signed), name, info.signer?.trim() || null, info.check?.trim() || null, ctx.principal.userId]);
    await audit(c, ctx, { action: 'LIVRO_ASSINADO', entityType: 'book_document', entityId: id, summary: `${b.filename}: PDF assinado importado (${name}, sha256 ${sha256Hex(signed).slice(0, 16)}…)` });
  });
}

/** Apresentação à Corregedoria e situação da análise (visto ou apontamentos). */
export async function setPresentation(ctx: Ctx, id: string, input: { status: 'APRESENTADO' | 'VISADO' | 'COM_APONTAMENTOS'; date: string; ref?: string | null; notes?: string | null }): Promise<void> {
  if (!bookAccess(ctx).gerar) throw new ForbiddenError();
  z.iso.date().parse(input.date);
  await tx(async (c) => {
    const b = await queryOne<{ filename: string; status: string; signed_sha256: string | null }>(c, 'SELECT filename, status, signed_sha256 FROM book_documents WHERE id = $1 FOR UPDATE', [z.uuid().parse(id)]);
    if (!b) throw new NotFoundError('Livro não encontrado.');
    if (!b.signed_sha256) throw new AppError('Importe o PDF assinado antes de registrar a apresentação.');
    await query(c, 'UPDATE book_documents SET status = $2, presented_on = coalesce(presented_on, $3), presented_ref = coalesce($4, presented_ref), presented_notes = coalesce($5, presented_notes) WHERE id = $1',
      [id, input.status, input.date, input.ref?.trim() || null, input.notes?.trim() || null]);
    await audit(c, ctx, { action: 'LIVRO_APRESENTACAO', entityType: 'book_document', entityId: id, summary: `${b.filename}: ${input.status.toLowerCase().replace('_', ' ')} em ${input.date}${input.ref ? ` (${input.ref})` : ''}` });
  });
}

export async function listBooks(ctx: Ctx, period: string) {
  requireView(ctx);
  monthBounds(period);
  return query<{ id: string; book_type: BookType; specialty: Specialty | null; version: number; filename: string; pages: number; entries: number; status: string; pdf_sha256: string;
    data_sha256: string; generated_at: Date; generated_by_name: string; signed_filename: string | null; signed_by_name: string | null; signature_check: string | null; signed_imported_at: Date | null;
    presented_on: string | null; presented_ref: string | null; presented_notes: string | null; rectify_reason: string | null }>(getPool(),
    `SELECT b.id, b.book_type, b.specialty, b.version, b.filename, b.pages, b.entries, b.status, b.pdf_sha256, b.data_sha256, b.generated_at, u.display_name AS generated_by_name,
            b.signed_filename, b.signed_by_name, b.signature_check, b.signed_imported_at, b.presented_on, b.presented_ref, b.presented_notes, b.rectify_reason
       FROM book_documents b JOIN users u ON u.id = b.generated_by WHERE b.period = $1 ORDER BY b.book_type, b.specialty NULLS FIRST, b.version DESC`, [period]);
}

export async function downloadBook(ctx: Ctx, id: string, signed: boolean) {
  requireView(ctx);
  const b = await queryOne<{ filename: string; pdf: Buffer; signed_pdf: Buffer | null; signed_filename: string | null; sha: string; ssha: string | null }>(getPool(),
    'SELECT filename, pdf, signed_pdf, signed_filename, pdf_sha256 AS sha, signed_sha256 AS ssha FROM book_documents WHERE id = $1', [z.uuid().parse(id)]);
  if (!b) throw new NotFoundError('Livro não encontrado.');
  if (signed && !b.signed_pdf) throw new NotFoundError('PDF assinado ainda não importado.');
  await audit(getPool(), ctx, { action: 'LIVRO_DOWNLOAD', entityType: 'book_document', entityId: id, summary: `Download de ${signed ? `${b.filename} (assinado)` : b.filename}` });
  return signed ? { filename: b.filename.replace(/\.pdf$/, '_ASSINADO.pdf'), bytes: b.signed_pdf!, sha256: b.ssha! } : { filename: b.filename, bytes: b.pdf, sha256: b.sha };
}

/** ZIP do mês: as versões vigentes, assinadas quando houver (os originais assinados não são alterados). */
export async function zipMonth(ctx: Ctx, period: string): Promise<{ filename: string; bytes: Buffer }> {
  requireView(ctx);
  const rows = await query<{ filename: string; pdf: Buffer; signed_pdf: Buffer | null }>(getPool(),
    "SELECT filename, pdf, signed_pdf FROM book_documents WHERE period = $1 AND status <> 'SUBSTITUIDO' ORDER BY filename", [period]);
  if (!rows.length) throw new AppError('Nenhum livro definitivo neste mês.');
  const entries = new Map<string, Buffer>(rows.map((r) => [r.signed_pdf ? r.filename.replace(/\.pdf$/, '_ASSINADO.pdf') : r.filename, r.signed_pdf ?? r.pdf]));
  await audit(getPool(), ctx, { action: 'LIVRO_ZIP', entityType: 'livro', entityId: period, summary: `ZIP dos livros de ${period} (${rows.length} arquivo(s))` });
  return { filename: `LIVROS_${period.replace('-', '_')}.zip`, bytes: writeZip(entries) };
}

/** Prazo para gerar e assinar os livros do mês: N-ésimo dia útil do mês seguinte (configuração livros.prazo_dia_util). */
export async function signDeadline(period: string, db: Db = getPool()): Promise<string> {
  const { to } = monthBounds(period);
  const n = Math.max(1, await getNumberSetting(db, 'livros.prazo_dia_util', 5));
  let d = to;
  for (let k = 0; k < n;) {
    d = addDays(d, 1);
    const wd = weekdayOf(d);
    if (wd !== 0 && wd !== 6 && !(await queryOne(db, 'SELECT 1 FROM holidays WHERE is_day_off AND date = $1', [d]))) k++;
  }
  return d;
}

/** Quadro do mês na Central: cada livro (e o Depósito Prévio por especialidade) com pendências e a versão vigente. */
export async function monthOverview(ctx: Ctx, period: string) {
  requireView(ctx);
  const books = await listBooks(ctx, period);
  const items: { type: BookType; specialty: Specialty | null }[] = [];
  for (const t of Object.keys(BOOKS) as BookType[]) {
    items.push({ type: t, specialty: null });
    if (BOOKS[t].perSpecialty) for (const s of Object.keys(SPECIALTIES) as Specialty[]) items.push({ type: t, specialty: s });
  }
  const rows = [];
  const db = getPool();
  for (const it of items) {
    const v = await validateBook(ctx, it.type, period, it.specialty);
    const versions = books.filter((b) => b.book_type === it.type && b.specialty === it.specialty);
    const external = it.type === 'DEPOSITO_PREVIO' ? await currentExternal(db, it.type, period) : null;
    rows.push({ ...it, title: BOOKS[it.type].title, scope: it.specialty ? SPECIALTIES[it.specialty] : 'Consolidado', ...v, external, managementOnly: MANAGEMENT_ONLY.includes(it.type),
      current: versions.find((b) => b.status !== 'SUBSTITUIDO') ?? null, previous: versions.filter((b) => b.status === 'SUBSTITUIDO') });
  }
  // Livros por especialidade gerados antes da ordem corretiva continuam guardados e listados (nada é apagado).
  const oldPerSpecialty = books.filter((b) => b.specialty !== null);
  const deadline = await signDeadline(period);
  const pendingSign = rows.filter((r) => !r.managementOnly && !r.external && (!r.current || r.current.status === 'AGUARDANDO_ASSINATURA')).map((r) => r.title);
  return { rows, oldPerSpecialty, deadline, overdue: deadline < todayLocal() && pendingSign.length > 0, pendingSign, access: bookAccess(ctx), institution: await getInstitution(),
    visitas: await getSetting<string>(db, 'livros.visitas_correicoes', '') };
}

export type ClosingItem = { key: string; label: string; ok: boolean; detail: string; href: string };
/**
 * Fechamento do mês: conferência calculada a partir dos dados (nada é marcado à mão). Itens pendentes não impedem
 * a geração dos livros que não dependem deles, mas ficam visíveis para a Oficial antes da prestação de contas.
 */
export async function closingChecklist(ctx: Ctx, period: string): Promise<ClosingItem[]> {
  requireView(ctx);
  const db = getPool();
  const { from, to } = monthBounds(period);
  const n = async (sql: string, p: unknown[] = [from, to]) => (await queryOne<{ n: number }>(db, sql, p))!.n;
  const mes = `mes=${period}`;
  const openSessions = await n("SELECT count(*)::int AS n FROM cash_sessions WHERE work_date BETWEEN $1 AND $2 AND status <> 'CONFERIDO'");
  const regs = await n('SELECT count(DISTINCT s.register_id)::int AS n FROM cash_sessions s WHERE s.work_date BETWEEN $1 AND $2');
  const approved = await n('SELECT count(*)::int AS n FROM cash_month_approvals WHERE month = $1', [from]);
  const statements = await query<{ source: string }>(db, 'SELECT DISTINCT source FROM cash_statements WHERE month = $1', [from]);
  const unmatched = await n(`SELECT count(*)::int AS n FROM cash_statement_lines l JOIN cash_statements s ON s.id = l.statement_id
    WHERE s.month = $1 AND coalesce(l.review_status, 'A_IDENTIFICAR') <> 'JUSTIFICADA' AND NOT EXISTS (SELECT 1 FROM cash_recon_links k WHERE k.line_id = l.id)`, [from]);
  const pendingExp = await n("SELECT count(*)::int AS n FROM expenses WHERE competence = $1 AND status IN ('SOLICITADA','APROVADA')", [from]);
  const noProof = await n(`SELECT count(*)::int AS n FROM expense_payments p WHERE p.paid_on BETWEEN $1 AND $2
    AND NOT EXISTS (SELECT 1 FROM finance_attachments a WHERE a.expense_id = p.expense_id AND a.kind IN ('NOTA_FISCAL','COMPROVANTE'))`);
  const paid = await n('SELECT count(*)::int AS n FROM expense_payments WHERE paid_on BETWEEN $1 AND $2');
  const asgard = await queryOne<{ status: string }>(db, 'SELECT status FROM asgard_exports WHERE period_from <= $2 AND period_to >= $1 ORDER BY generated_at DESC LIMIT 1', [from, to]);
  const overdue = (await listDeposits({ principal: { isOwner: true } } as Ctx, { status: 'RESTITUICAO_VENCIDA' })).length;
  const books = await query<{ status: string }>(db, "SELECT status FROM book_documents WHERE period = $1 AND status <> 'SUBSTITUIDO' AND book_type <> ALL($2)", [period, MANAGEMENT_ONLY]);
  if (await currentExternal(db, 'DEPOSITO_PREVIO', period)) books.push({ status: 'ASGARD' });
  const signed = books.filter((b) => b.status !== 'AGUARDANDO_ASSINATURA').length;
  const legacy = await n("SELECT count(*)::int AS n FROM expense_payments p JOIN expenses e ON e.id = p.expense_id JOIN v_expense_category vc ON vc.expense_id = e.id JOIN finance_categories fc ON fc.id = vc.category_id WHERE p.paid_on BETWEEN $1 AND $2 AND fc.legacy");
  const ended = to < todayLocal();
  return [
    { key: 'mes', label: 'Mês encerrado', ok: ended, detail: ended ? `Período até ${to.split('-').reverse().join('/')}.` : 'O mês ainda está em curso.', href: `/livros?${mes}` },
    { key: 'caixa', label: 'Caixas do mês conferidos', ok: openSessions === 0, detail: openSessions ? `${openSessions} dia(s) de caixa sem conferência.` : 'Todos os dias de caixa conferidos.', href: '/caixa' },
    { key: 'caixa_mes', label: 'Mês do caixa aprovado pela Oficial', ok: regs === 0 || approved >= regs, detail: regs ? `${approved} de ${regs} caixa(s) aprovado(s).` : 'Sem movimento de caixa no mês.', href: '/caixa' },
    { key: 'extratos', label: 'Extratos do banco e da máquina importados', ok: ['BANCO', 'CARTAO'].every((s) => statements.some((x) => x.source === s)),
      detail: `Importados: ${statements.map((s) => s.source.toLowerCase()).join(', ') || 'nenhum'}.`, href: '/caixa' },
    { key: 'conciliacao', label: 'Linhas de extrato conciliadas ou justificadas', ok: unmatched === 0, detail: unmatched ? `${unmatched} linha(s) sem vínculo nem justificativa.` : 'Nenhuma linha pendente.', href: '/caixa' },
    { key: 'despesas', label: 'Despesas do mês decididas e pagas', ok: pendingExp === 0, detail: pendingExp ? `${pendingExp} despesa(s) solicitadas ou aprovadas sem pagamento.` : 'Sem despesas pendentes na competência.', href: '/financeiro' },
    { key: 'comprovantes', label: 'Pagamentos com nota fiscal ou comprovante', ok: noProof === 0, detail: noProof ? `${noProof} de ${paid} pagamento(s) sem comprovante anexado.` : `${paid} pagamento(s), todos com comprovante.`, href: '/financeiro' },
    { key: 'asgard', label: 'Despesas exportadas e importadas no Asgard', ok: paid === 0 || asgard?.status === 'IMPORTADA',
      detail: asgard ? `Última exportação: ${asgard.status === 'IMPORTADA' ? 'importada' : asgard.status === 'COM_ERROS' ? 'com erros' : 'gerada, importação não confirmada'}.` : paid ? 'Nenhuma exportação do mês.' : 'Sem despesas pagas.', href: '/financeiro' },
    { key: 'restituicoes', label: 'Depósitos prévios sem restituição vencida', ok: overdue === 0, detail: overdue ? `${overdue} restituição(ões) vencida(s).` : 'Nenhuma restituição vencida.', href: '/deposito-previo' },
    { key: 'plano', label: 'Despesas pagas classificadas no plano de contas', ok: legacy === 0, detail: legacy ? `${legacy} despesa(s) paga(s) em categoria antiga.` : 'Todas no plano de contas.', href: '/financeiro?aba=plano&sub=reclassificar' },
    { key: 'livros', label: 'Livros definitivos gerados e assinados (ou anexados do Asgard)', ok: books.length > 0 && signed === books.length,
      detail: books.length ? `${signed} de ${books.length} livro(s) assinado(s) ou anexado(s).` : 'Nenhum livro definitivo gerado.', href: `/livros?${mes}` },
  ];
}

// ---------------------------------------------------------------------------
// Livro impresso pelo Asgard (ordem corretiva, ajuste 4): o Livro de Controle de Depósito Prévio usado é o do Asgard.

async function currentExternal(db: Db, type: BookType, period: string) {
  return queryOne<{ id: string; filename: string; sha256: string; sent_on: string; attached_at: Date; who: string; notes: string | null }>(db,
    `SELECT f.id, f.filename, f.sha256, f.sent_on, f.attached_at, u.display_name AS who, f.notes FROM book_external_files f JOIN users u ON u.id = f.attached_by
      WHERE f.book_type = $1 AND f.period = $2 ORDER BY f.attached_at DESC LIMIT 1`, [type, period]);
}

export async function attachExternalBook(ctx: Ctx, type: BookType, period: string, file: { name: string; bytes: Uint8Array },
  info: { sentOn: string; notes?: string | null; replaceReason?: string | null }): Promise<string> {
  if (!bookAccess(ctx).gerar) throw new ForbiddenError();
  if (type !== 'DEPOSITO_PREVIO') throw new AppError('Só o Livro de Controle de Depósito Prévio é anexado do Asgard.');
  monthBounds(period);
  z.iso.date().parse(info.sentOn);
  if (info.sentOn > todayLocal()) throw new AppError('A data de envio não pode ser futura.');
  const bytes = Buffer.from(file.bytes);
  if (bytes.length > 15 * 1024 * 1024) throw new AppError('Arquivo acima de 15 MB.');
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new AppError('O arquivo não é um PDF.');
  return tx(async (c) => {
    await query(c, 'SELECT pg_advisory_xact_lock(hashtext($1))', [`livro:${type}:${period}:`]);
    const sgi = await queryOne(c, "SELECT 1 FROM book_documents WHERE book_type = $1 AND period = $2 AND status <> 'SUBSTITUIDO'", [type, period]);
    if (sgi) throw new AppError('Já existe definitivo gerado pelo SGI para este mês: para não haver dois livros, o do Asgard não é anexado. Fale com o suporte do SGI.');
    const prev = await currentExternal(c, type, period);
    const reason = info.replaceReason?.trim() ?? '';
    if (prev && reason.length < 5) throw new AppError('Já há livro anexado neste mês: informe o motivo da substituição (o anterior fica guardado).');
    const sha = sha256Hex(bytes);
    if (prev?.sha256 === sha) throw new AppError('Este arquivo já é o livro anexado deste mês.');
    const name = file.name.replace(/[^\w.\- ]/g, '_').slice(0, 120);
    const row = (await queryOne<{ id: string }>(c, `INSERT INTO book_external_files (book_type, period, filename, pdf, sha256, sent_on, notes, replaces_id, replace_reason, attached_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [type, period, name, bytes, sha, info.sentOn, info.notes?.trim() || null, prev?.id ?? null, prev ? reason : null, ctx.principal.userId]))!;
    await audit(c, ctx, { action: 'LIVRO_ASGARD_ANEXADO', entityType: 'book_external_file', entityId: row.id,
      summary: `${BOOKS[type].title} ${period} (Asgard): ${name}, enviado em ${info.sentOn}, sha256 ${sha.slice(0, 16)}…${prev ? ` — substitui ${prev.filename}: ${reason}` : ''}`,
      data: prev ? { de: { arquivo: prev.filename, sha256: prev.sha256 }, para: { arquivo: name, sha256: sha } } : {} });
    return row.id;
  });
}

export async function downloadExternalBook(ctx: Ctx, id: string) {
  requireView(ctx);
  const f = await queryOne<{ filename: string; pdf: Buffer; sha256: string }>(getPool(), 'SELECT filename, pdf, sha256 FROM book_external_files WHERE id = $1', [z.uuid().parse(id)]);
  if (!f) throw new NotFoundError('Arquivo não encontrado.');
  await audit(getPool(), ctx, { action: 'LIVRO_DOWNLOAD', entityType: 'book_external_file', entityId: id, summary: `Download do livro anexado ${f.filename}` });
  return { filename: f.filename, bytes: f.pdf, sha256: f.sha256 };
}

// ---------------------------------------------------------------------------
// Livro de Visitas e Correições (ajuste 8): só a indicação de onde constam os eventos (CNFE-SC, art. 242, § 1º).
export const VISITAS_OPTIONS = {
  SCI: 'Eventos registrados no SCI (escrituração dispensada, art. 242, § 1º)',
  OUTRO_SISTEMA: 'Eventos registrados em outro sistema da Corregedoria (escrituração dispensada, art. 242, § 1º)',
  LIVRO_PROPRIO: 'Livro próprio escriturado pela serventia (fora do SGI)',
} as const;
export async function setVisitas(ctx: Ctx, value: string): Promise<void> {
  if (!ctx.principal.isOwner) throw new ForbiddenError('Somente a Oficial informa a situação do Livro de Visitas e Correições.');
  if (!(value in VISITAS_OPTIONS)) throw new AppError('Situação inválida.');
  await tx(async (c) => {
    const prev = await getSetting<string>(c, 'livros.visitas_correicoes', '');
    await query(c, "UPDATE settings SET value = $1, updated_by = $2, updated_at = now() WHERE key = 'livros.visitas_correicoes'", [JSON.stringify(value), ctx.principal.userId]);
    await audit(c, ctx, { action: 'LIVROS_VISITAS', entityType: 'setting', entityId: 'livros.visitas_correicoes', summary: `Livro de Visitas e Correições: ${VISITAS_OPTIONS[value as keyof typeof VISITAS_OPTIONS]}`, data: { de: prev, para: value } });
  });
  invalidateSettingsCache();
}

// ---------------------------------------------------------------------------
// Conciliação LDARD × Livro Caixa (ajuste 5; CNN, arts. 193-A, § 2º, e 195-B, § 1º, III).
export async function booksReconciliation(ctx: Ctx, period: string) {
  requireView(ctx);
  const { from, to } = monthBounds(period);
  const exp = await paidExpenses(getPool(), from, to);
  const rows = exp.map((e) => ({
    paid_on: e.paid_on, history: e.history, category: e.category, ldard: e.ldard ? e.cents : 0, livroCaixa: e.livroCaixa ? e.cents + e.lateCents : 0,
    differs: Boolean(e.differs), note: e.fiscal_note, legacy: e.legacy, expense_id: e.expense_id,
    reason: e.ldard === e.livroCaixa && !e.lateCents ? '' : e.legacy ? 'Categoria antiga (legado)' : e.lateCents ? 'Juros de atraso da guia (só no Livro Caixa)'
      : e.ldard ? 'Rubrica fora do Livro Caixa (não dedutível)' : 'Rubrica fora do LDARD',
  }));
  const sum = (k: 'ldard' | 'livroCaixa') => rows.reduce((a, r) => a + r[k], 0);
  return { rows, totals: { ldard: sum('ldard'), livroCaixa: sum('livroCaixa'), diff: sum('ldard') - sum('livroCaixa') },
    unflagged: rows.filter((r) => r.reason && !r.differs && !r.legacy).length };
}
export async function booksReconciliationCsv(ctx: Ctx, period: string): Promise<Buffer> {
  const r = await booksReconciliation(ctx, period);
  const head = ['Data do pagamento', 'Histórico', 'Rubrica', 'LDARD', 'Livro Caixa', 'Diferença', 'Motivo', 'Tratamento fiscal distinto', 'Observação'];
  const lines = r.rows.map((x) => [br(x.paid_on), x.history, x.category, money(x.ldard), money(x.livroCaixa), money(x.ldard - x.livroCaixa), x.reason, x.differs ? 'Sim' : 'Não', x.note ?? '']);
  lines.push(['Total', '', '', money(r.totals.ldard), money(r.totals.livroCaixa), money(r.totals.diff), '', '', '']);
  const esc = (v: string) => (/[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return Buffer.from(`\ufeff${[head, ...lines].map((l) => l.map(esc).join(';')).join('\r\n')}\r\n`, 'utf8');
}
