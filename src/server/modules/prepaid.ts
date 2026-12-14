import { z } from 'zod';
import { type Db, getPool, query, queryOne, tx } from '../db.ts';
import type { Ctx } from '../context.ts';
import { can } from '../authz.ts';
import { audit } from '../audit.ts';
import { AppError, ForbiddenError, NotFoundError } from '../errors.ts';
import { decryptField, encryptField } from '../crypto.ts';
import { getNumberSetting } from '../settings.ts';
import { centsToDb, formatCents, toCents } from '../../domain/money.ts';
import { addDays, diffDays, todayLocal } from '../../domain/time.ts';
import { notifyUsers, usersWithPermission } from './notifications.ts';
import { toCsv } from './financePlan.ts';

// Livro de Controle de Depósito Prévio (CNFE-SC, arts. 244, 256-A e 256-B). Depósito é valor do usuário, não receita:
// a receita própria nasce na CONVERSÃO em emolumentos; repasses (art. 244), diligências, publicações e postagens
// custeadas pelo usuário saem do depósito; o saldo é restituído de ofício em até 60 dias do encerramento do protocolo.

export const SPECIALTIES = { RI: 'Registro de Imóveis', RCPN: 'Registro Civil das Pessoas Naturais', RTD: 'Títulos e Documentos', RCPJ: 'Pessoas Jurídicas' } as const;
export type Specialty = keyof typeof SPECIALTIES;
export const PAY_METHODS = {
  DINHEIRO: 'Dinheiro', PIX: 'PIX', CARTAO_DEBITO: 'Cartão de débito', CARTAO_CREDITO: 'Cartão de crédito', DEPOSITO: 'Depósito bancário', BOLETO: 'Boleto', TRANSFERENCIA: 'Transferência',
} as const;
export const MOVEMENT_LABEL = {
  CONVERSAO: 'Conversão em emolumentos', REPASSE: 'Repasse (art. 244)', DILIGENCIA: 'Diligência', PUBLICACAO: 'Publicação de edital',
  POSTAGEM: 'Postagem', RESTITUICAO: 'Restituição ao usuário', CONSIGNACAO: 'Consignação (credor não localizado)', ESTORNO: 'Estorno',
} as const;
export type MovementKind = keyof typeof MOVEMENT_LABEL;

const LANCAR = 'deposito_previo.lancar', MOVIMENTAR = 'deposito_previo.movimentar', VER = 'deposito_previo.ver';
const has = (ctx: Ctx, perm: string) => ctx.principal.isOwner || can(ctx.principal, perm);
export function prepaidAccess(ctx: Ctx) {
  return { lancar: has(ctx, LANCAR), movimentar: has(ctx, MOVIMENTAR), ver: has(ctx, VER) };
}

/** Saldo de cada depósito: valor − movimentações não estornadas. */
const BALANCE = `(d.amount - coalesce((SELECT sum(m.amount) FROM prepaid_movements m WHERE m.deposit_id = d.id AND m.kind <> 'ESTORNO'
                  AND NOT EXISTS (SELECT 1 FROM prepaid_movements e WHERE e.reverses_id = m.id)), 0))`;

export type DepositRow = {
  id: string; number: string; specialty: Specialty; protocol: string; interested_name: string; interested_doc_last4: string | null; received_on: string;
  amount: string; method: keyof typeof PAY_METHODS; account: string | null; notes: string | null; protocol_closed_on: string | null; close_reason: string | null;
  refund_due_on: string | null; created_by_name: string; created_at: Date; balance: string; has_bank: boolean;
};
const SELECT = `SELECT d.id, d.number, d.specialty, d.protocol, d.interested_name, d.interested_doc_last4, d.received_on, d.amount::text, d.method, d.account,
       d.notes, d.protocol_closed_on, d.close_reason, d.refund_due_on, u.display_name AS created_by_name, d.created_at, ${BALANCE}::text AS balance,
       (d.refund_bank_enc IS NOT NULL) AS has_bank
  FROM prepaid_deposits d JOIN users u ON u.id = d.created_by`;

export type DepositStatus = 'EM_ANDAMENTO' | 'RESTITUICAO_PENDENTE' | 'RESTITUICAO_VENCIDA' | 'BAIXADO';
export const STATUS_LABEL: Record<DepositStatus, string> = {
  EM_ANDAMENTO: 'Em andamento', RESTITUICAO_PENDENTE: 'Restituição pendente', RESTITUICAO_VENCIDA: 'Restituição vencida', BAIXADO: 'Baixado (saldo zero)',
};
export function statusOf(d: Pick<DepositRow, 'balance' | 'protocol_closed_on' | 'refund_due_on'>, today = todayLocal()): DepositStatus {
  if (toCents(d.balance) <= 0) return 'BAIXADO';
  if (!d.protocol_closed_on) return 'EM_ANDAMENTO';
  return d.refund_due_on! < today ? 'RESTITUICAO_VENCIDA' : 'RESTITUICAO_PENDENTE';
}

const depositSchema = z.object({
  specialty: z.enum(Object.keys(SPECIALTIES) as [Specialty, ...Specialty[]], { error: 'Escolha a especialidade.' }),
  protocol: z.string().trim().min(1, 'Informe o protocolo.').max(40),
  interestedName: z.string().trim().min(2, 'Informe o interessado.').max(200),
  interestedDoc: z.string().trim().max(20).optional(),
  receivedOn: z.iso.date(),
  amountCents: z.number().int().positive('Informe o valor recebido.').max(10_000_000_00),
  method: z.enum(Object.keys(PAY_METHODS) as [keyof typeof PAY_METHODS, ...(keyof typeof PAY_METHODS)[]]),
  account: z.string().trim().max(120).optional(),
  refundBank: z.string().trim().max(300).optional(),
  notes: z.string().trim().max(1000).optional(),
});

/** Registra o depósito (recebimento antecipado). Os dados bancários para restituição são pedidos no protocolo (art. 256-B, § 2º). */
export async function createDeposit(ctx: Ctx, input: z.input<typeof depositSchema>): Promise<string> {
  if (!has(ctx, LANCAR)) throw new ForbiddenError();
  const d = depositSchema.parse(input);
  if (d.receivedOn > todayLocal()) throw new AppError('A data do recebimento não pode ser futura.');
  const doc = d.interestedDoc?.replace(/\D/g, '') || null;
  if (doc && doc.length !== 11 && doc.length !== 14) throw new AppError('CPF ou CNPJ do interessado inválido.');
  return tx(async (c) => {
    const r = (await queryOne<{ id: string; number: string }>(c,
      `INSERT INTO prepaid_deposits (number, specialty, protocol, interested_name, interested_doc_enc, interested_doc_last4, received_on, amount, method,
                                     account, refund_bank_enc, notes, created_by)
       VALUES ('DP-' || extract(year FROM $6::date)::text || '-' || lpad(nextval('prepaid_deposit_seq')::text, 6, '0'), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id, number`,
      [d.specialty, d.protocol, d.interestedName, encryptField(doc), doc ? doc.slice(-4) : null, d.receivedOn, centsToDb(d.amountCents), d.method,
        d.account || null, encryptField(d.refundBank || null), d.notes || null, ctx.principal.userId]))!;
    await audit(c, ctx, { action: 'DEPOSITO_PREVIO_RECEBIDO', entityType: 'prepaid_deposit', entityId: r.id,
      summary: `${r.number}: protocolo ${d.protocol} (${d.specialty}), ${formatCents(d.amountCents)} em ${d.receivedOn} (${PAY_METHODS[d.method]})` });
    return r.id;
  });
}

const movementSchema = z.object({
  kind: z.enum(['CONVERSAO', 'REPASSE', 'DILIGENCIA', 'PUBLICACAO', 'POSTAGEM', 'RESTITUICAO', 'CONSIGNACAO']),
  occurredOn: z.iso.date(),
  amountCents: z.number().int().positive('Informe o valor.').max(10_000_000_00),
  categoryId: z.uuid().optional(),
  description: z.string().trim().max(500).optional(),
  reference: z.string().trim().max(120).optional(),
  overBalanceReason: z.string().trim().max(500).optional(),
});

/**
 * Destinação do depósito. Não passa do saldo, salvo autorização da Oficial com justificativa (procedimento documentado).
 * Repasse exige a rubrica de repasse do plano de contas; restituição e consignação exigem o comprovante ou a descrição.
 */
export async function addMovement(ctx: Ctx, depositId: string, input: z.input<typeof movementSchema>): Promise<string> {
  if (!has(ctx, MOVIMENTAR)) throw new ForbiddenError();
  const d = movementSchema.parse(input);
  if (d.occurredOn > todayLocal()) throw new AppError('A data não pode ser futura.');
  if ((d.kind === 'RESTITUICAO' || d.kind === 'CONSIGNACAO') && !d.reference && !d.description) throw new AppError('Informe o comprovante ou a descrição da restituição.');
  return tx(async (c) => {
    const dep = await queryOne<DepositRow>(c, `${SELECT} WHERE d.id = $1`, [z.uuid().parse(depositId)]);
    if (!dep) throw new NotFoundError('Depósito não encontrado.');
    await query(c, 'SELECT 1 FROM prepaid_deposits WHERE id = $1 FOR UPDATE', [depositId]);
    const balance = toCents((await queryOne<{ b: string }>(c, `SELECT ${BALANCE}::text AS b FROM prepaid_deposits d WHERE d.id = $1`, [depositId]))!.b);
    if (d.occurredOn < dep.received_on) throw new AppError('A movimentação não pode ser anterior ao recebimento.');
    let over: string | null = null;
    if (d.amountCents > balance) {
      if (!ctx.principal.isOwner) throw new AppError(`Valor acima do saldo do depósito (${formatCents(balance)}). Só a Oficial autoriza, com justificativa.`);
      if (!d.overBalanceReason || d.overBalanceReason.length < 5) throw new AppError(`Valor acima do saldo (${formatCents(balance)}): informe a justificativa da autorização.`);
      over = d.overBalanceReason;
    }
    if (d.kind === 'REPASSE') {
      if (!d.categoryId) throw new AppError('Escolha a rubrica do repasse (ex.: Repasse ao juiz de paz).');
      const cat = await queryOne<{ nature: string | null }>(c, 'SELECT nature FROM finance_categories WHERE id = $1', [d.categoryId]);
      if (!cat || !['REPASSE_TERCEIROS', 'REPASSE_LEGAL'].includes(cat.nature ?? '')) throw new AppError('A rubrica escolhida não é de repasse.');
    }
    const r = (await queryOne<{ id: string }>(c,
      `INSERT INTO prepaid_movements (deposit_id, kind, occurred_on, amount, category_id, description, reference, over_balance_reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [depositId, d.kind, d.occurredOn, centsToDb(d.amountCents), d.kind === 'REPASSE' ? d.categoryId : null, d.description || null, d.reference || null, over, ctx.principal.userId]))!;
    await audit(c, ctx, { action: 'DEPOSITO_PREVIO_MOVIMENTO', entityType: 'prepaid_deposit', entityId: depositId,
      summary: `${dep.number}: ${MOVEMENT_LABEL[d.kind]} de ${formatCents(d.amountCents)} em ${d.occurredOn}${over ? ` — ACIMA DO SALDO, autorizado: ${over}` : ''}` });
    return r.id;
  });
}

/** Estorno de uma movimentação lançada errada (a original nunca é apagada). */
export async function reverseMovement(ctx: Ctx, movementId: string, reason: string): Promise<void> {
  if (!has(ctx, MOVIMENTAR)) throw new ForbiddenError();
  if (reason.trim().length < 3) throw new AppError('Informe o motivo do estorno.');
  await tx(async (c) => {
    const m = await queryOne<{ id: string; deposit_id: string; kind: string; amount: string; number: string }>(c,
      'SELECT m.id, m.deposit_id, m.kind, m.amount::text, d.number FROM prepaid_movements m JOIN prepaid_deposits d ON d.id = m.deposit_id WHERE m.id = $1',
      [z.uuid().parse(movementId)]);
    if (!m) throw new NotFoundError('Movimentação não encontrada.');
    if (m.kind === 'ESTORNO') throw new AppError('Um estorno não é estornado.');
    if (await queryOne(c, 'SELECT 1 FROM prepaid_movements WHERE reverses_id = $1', [movementId])) throw new AppError('Esta movimentação já foi estornada.');
    await query(c, `INSERT INTO prepaid_movements (deposit_id, kind, occurred_on, amount, description, reverses_id, created_by)
                    VALUES ($1,'ESTORNO',$2,$3,$4,$5,$6)`, [m.deposit_id, todayLocal(), m.amount, reason.trim(), m.id, ctx.principal.userId]);
    await audit(c, ctx, { action: 'DEPOSITO_PREVIO_ESTORNO', entityType: 'prepaid_deposit', entityId: m.deposit_id,
      summary: `${m.number}: estorno de ${MOVEMENT_LABEL[m.kind as MovementKind]} ${formatCents(toCents(m.amount))} — ${reason.trim()}` });
  });
}

/** Encerramento do protocolo: inicia o prazo de restituição do saldo (60 dias, parametrizável). */
export async function closeProtocol(ctx: Ctx, depositId: string, closedOn: string, reason?: string | null): Promise<{ refundDueOn: string }> {
  if (!has(ctx, MOVIMENTAR)) throw new ForbiddenError();
  z.iso.date().parse(closedOn);
  if (closedOn > todayLocal()) throw new AppError('A data do encerramento não pode ser futura.');
  return tx(async (c) => {
    const dep = await queryOne<{ number: string; received_on: string; protocol_closed_on: string | null }>(c,
      'SELECT number, received_on, protocol_closed_on FROM prepaid_deposits WHERE id = $1 FOR UPDATE', [z.uuid().parse(depositId)]);
    if (!dep) throw new NotFoundError('Depósito não encontrado.');
    if (dep.protocol_closed_on) throw new AppError('O protocolo já foi encerrado.');
    if (closedOn < dep.received_on) throw new AppError('O encerramento não pode ser anterior ao recebimento.');
    const days = await getNumberSetting(c, 'deposito_previo.prazo_restituicao_dias', 60);
    const due = addDays(closedOn, days);
    await query(c, 'UPDATE prepaid_deposits SET protocol_closed_on = $2, refund_due_on = $3, close_reason = $4 WHERE id = $1', [depositId, closedOn, due, reason?.trim() || null]);
    await audit(c, ctx, { action: 'DEPOSITO_PREVIO_ENCERRADO', entityType: 'prepaid_deposit', entityId: depositId,
      summary: `${dep.number}: protocolo encerrado em ${closedOn}; restituir o saldo até ${due}` });
    return { refundDueOn: due };
  });
}

/** Dados bancários para restituição (cifrados). Podem ser informados depois do protocolo. */
export async function setRefundBank(ctx: Ctx, depositId: string, bank: string): Promise<void> {
  if (!has(ctx, LANCAR) && !has(ctx, MOVIMENTAR)) throw new ForbiddenError();
  const v = z.string().trim().min(5, 'Informe banco, agência, conta e titular (ou chave PIX).').max(300).parse(bank);
  await tx(async (c) => {
    const r = await queryOne<{ number: string }>(c, 'UPDATE prepaid_deposits SET refund_bank_enc = $2 WHERE id = $1 RETURNING number', [z.uuid().parse(depositId), encryptField(v)]);
    if (!r) throw new NotFoundError('Depósito não encontrado.');
    await audit(c, ctx, { action: 'DEPOSITO_PREVIO_DADOS_BANCARIOS', entityType: 'prepaid_deposit', entityId: depositId, summary: `${r.number}: dados para restituição informados` });
  });
}

export type MovementRow = {
  id: string; kind: MovementKind; occurred_on: string; amount: string; category_name: string | null; description: string | null; reference: string | null;
  reverses_id: string | null; reversed: boolean; over_balance_reason: string | null; created_by_name: string; created_at: Date;
};

export async function getDeposit(ctx: Ctx, id: string) {
  const a = prepaidAccess(ctx);
  if (!a.ver && !a.movimentar && !a.lancar) throw new ForbiddenError();
  const db = getPool();
  const d = await queryOne<DepositRow & { refund_bank_enc: string | null; created_by: string }>(db,
    `${SELECT.replace('FROM prepaid_deposits d', ', d.refund_bank_enc, d.created_by FROM prepaid_deposits d')} WHERE d.id = $1`, [z.uuid().parse(id)]);
  // Quem só lança vê os depósitos que registrou.
  if (!d || (!a.ver && !a.movimentar && d.created_by !== ctx.principal.userId)) throw new NotFoundError('Depósito não encontrado.');
  const movements = await query<MovementRow>(db,
    `SELECT m.id, m.kind, m.occurred_on, m.amount::text, c.name AS category_name, m.description, m.reference, m.reverses_id,
            EXISTS (SELECT 1 FROM prepaid_movements e WHERE e.reverses_id = m.id) AS reversed, m.over_balance_reason, u.display_name AS created_by_name, m.created_at
       FROM prepaid_movements m JOIN users u ON u.id = m.created_by LEFT JOIN finance_categories c ON c.id = m.category_id
      WHERE m.deposit_id = $1 ORDER BY m.occurred_on, m.created_at`, [id]);
  const { refund_bank_enc, ...rest } = d;
  return { deposit: { ...rest, status: statusOf(d) }, movements, refundBank: a.movimentar ? decryptField(refund_bank_enc) : null, access: a };
}

export type DepositFilter = { status?: DepositStatus | 'COM_SALDO' | 'TODOS'; specialty?: Specialty; q?: string };

export async function listDeposits(ctx: Ctx, f: DepositFilter = {}) {
  const a = prepaidAccess(ctx);
  if (!a.ver && !a.movimentar && !a.lancar) throw new ForbiddenError();
  const params: unknown[] = [];
  const where: string[] = [];
  if (!a.ver && !a.movimentar) { params.push(ctx.principal.userId); where.push(`d.created_by = $${params.length}`); }
  if (f.specialty) { params.push(f.specialty); where.push(`d.specialty = $${params.length}`); }
  if (f.q?.trim()) { params.push(`%${f.q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`); where.push(`(d.protocol ILIKE $${params.length} OR d.number ILIKE $${params.length} OR d.interested_name ILIKE $${params.length})`); }
  const rows = await query<DepositRow>(getPool(), `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.received_on DESC, d.number DESC LIMIT 1000`, params);
  const today = todayLocal();
  return rows.map((r) => ({ ...r, status: statusOf(r, today), age: diffDays(r.received_on, today) }))
    .filter((r) => !f.status || f.status === 'TODOS' || (f.status === 'COM_SALDO' ? r.status !== 'BAIXADO' : r.status === f.status));
}

/** Resumo para o painel e relatórios: saldos, restituições pendentes/vencidas e envelhecimento dos saldos. */
export async function prepaidSummary(ctx: Ctx) {
  if (!prepaidAccess(ctx).ver) throw new ForbiddenError();
  const rows = await listDeposits(ctx, { status: 'COM_SALDO' });
  const sum = (xs: typeof rows) => xs.reduce((a, r) => a + toCents(r.balance), 0);
  const buckets = [['Até 30 dias', 0, 30], ['31 a 60 dias', 31, 60], ['61 a 90 dias', 61, 90], ['Mais de 90 dias', 91, 1e9]] as const;
  return {
    withBalance: { count: rows.length, cents: sum(rows) },
    pending: rows.filter((r) => r.status === 'RESTITUICAO_PENDENTE'),
    overdue: rows.filter((r) => r.status === 'RESTITUICAO_VENCIDA'),
    aging: buckets.map(([label, lo, hi]) => { const xs = rows.filter((r) => r.age >= lo && r.age <= hi); return { label, count: xs.length, cents: sum(xs) }; }),
    bySpecialty: (Object.keys(SPECIALTIES) as Specialty[]).map((s) => { const xs = rows.filter((r) => r.specialty === s); return { specialty: s, count: xs.length, cents: sum(xs) }; }),
  };
}

export type BookLine = {
  date: string; number: string; protocol: string; specialty: Specialty; history: string; received: number; converted: number; passed: number;
  refunded: number; reversed: number; balanceAfter: number;
};

/**
 * Livro do mês: recebimentos e movimentações em ordem cronológica, com o saldo do protocolo após cada lançamento,
 * totais por natureza e saldos inicial e final do livro (soma dos saldos dos depósitos).
 */
export async function bookMonth(ctx: Ctx, month: string, specialty?: Specialty) {
  if (!prepaidAccess(ctx).ver) throw new ForbiddenError();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError('Mês inválido.');
  const db = getPool();
  const from = `${month}-01`;
  const [y, m] = month.split('-').map(Number) as [number, number];
  const to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  const sp = specialty ? [specialty] : (Object.keys(SPECIALTIES) as Specialty[]);
  type Ev = { date: string; created_at: Date; deposit_id: string; number: string; protocol: string; specialty: Specialty; kind: string; amount: string; label: string | null; reverses_kind: string | null };
  const events = await query<Ev>(db,
    `SELECT d.received_on AS date, d.created_at, d.id AS deposit_id, d.number, d.protocol, d.specialty, 'DEPOSITO' AS kind, d.amount::text, d.interested_name AS label, NULL AS reverses_kind
       FROM prepaid_deposits d WHERE d.received_on <= $1 AND d.specialty = ANY($2::text[])
     UNION ALL
     SELECT m.occurred_on, m.created_at, d.id, d.number, d.protocol, d.specialty, m.kind, m.amount::text, coalesce(c.name, m.description), o.kind
       FROM prepaid_movements m JOIN prepaid_deposits d ON d.id = m.deposit_id LEFT JOIN finance_categories c ON c.id = m.category_id
       LEFT JOIN prepaid_movements o ON o.id = m.reverses_id
      WHERE m.occurred_on <= $1 AND d.specialty = ANY($2::text[])
     ORDER BY 1, 2`, [to, sp]);
  const bal = new Map<string, number>();
  let opening = 0;
  const lines: BookLine[] = [];
  const totals = { received: 0, converted: 0, passed: 0, refunded: 0, reversed: 0 };
  for (const e of events) {
    const cents = toCents(e.amount);
    const sign = e.kind === 'DEPOSITO' ? 1 : e.kind === 'ESTORNO' ? 1 : -1;
    const before = bal.get(e.deposit_id) ?? 0;
    bal.set(e.deposit_id, before + sign * cents);
    if (e.date < from) { opening += sign * cents; continue; }
    const line: BookLine = { date: e.date, number: e.number, protocol: e.protocol, specialty: e.specialty, history: '', received: 0, converted: 0, passed: 0, refunded: 0, reversed: 0, balanceAfter: before + sign * cents };
    if (e.kind === 'DEPOSITO') { line.received = cents; line.history = `Depósito prévio — ${e.label}`; totals.received += cents; }
    else if (e.kind === 'CONVERSAO') { line.converted = cents; line.history = `Conversão em emolumentos${e.label ? ` — ${e.label}` : ''}`; totals.converted += cents; }
    else if (e.kind === 'RESTITUICAO' || e.kind === 'CONSIGNACAO') { line.refunded = cents; line.history = `${MOVEMENT_LABEL[e.kind as MovementKind]}${e.label ? ` — ${e.label}` : ''}`; totals.refunded += cents; }
    else if (e.kind === 'ESTORNO') { line.reversed = cents; line.history = `Estorno de ${MOVEMENT_LABEL[(e.reverses_kind ?? 'ESTORNO') as MovementKind].toLowerCase()} — ${e.label ?? ''}`; totals.reversed += cents; }
    else { line.passed = cents; line.history = `${MOVEMENT_LABEL[e.kind as MovementKind]}${e.label ? ` — ${e.label}` : ''}`; totals.passed += cents; }
    lines.push(line);
  }
  const closing = opening + totals.received - totals.converted - totals.passed - totals.refunded + totals.reversed;
  return { month, specialty: specialty ?? null, from, to, opening, closing, totals, lines };
}

export async function bookCsv(ctx: Ctx, month: string, specialty?: Specialty): Promise<Buffer> {
  const b = await bookMonth(ctx, month, specialty);
  const money = (c: number) => (c ? (c / 100).toFixed(2).replace('.', ',') : '');
  await audit(getPool(), ctx, { action: 'DEPOSITO_PREVIO_LIVRO', entityType: 'relatorio', entityId: `deposito-previo:${month}`, summary: `Livro de Controle de Depósito Prévio de ${month}${specialty ? ` (${specialty})` : ''} exportado` });
  return toCsv([
    [`Livro de Controle de Depósito Prévio — ${month.slice(5)}/${month.slice(0, 4)}${specialty ? ` — ${SPECIALTIES[specialty]}` : ' — consolidado'}`],
    ['Saldo anterior', money(b.opening) || '0,00'],
    ['Data', 'Nº', 'Protocolo', 'Especialidade', 'Histórico', 'Depósito recebido', 'Conversão em emolumentos', 'Repasses e destinações', 'Restituições', 'Estornos', 'Saldo do protocolo'],
    ...b.lines.map((l) => [l.date.split('-').reverse().join('/'), l.number, l.protocol, l.specialty, l.history, money(l.received), money(l.converted), money(l.passed), money(l.refunded), money(l.reversed), (l.balanceAfter / 100).toFixed(2).replace('.', ',')]),
    ['Totais do mês', '', '', '', '', money(b.totals.received), money(b.totals.converted), money(b.totals.passed), money(b.totals.refunded), money(b.totals.reversed), ''],
    ['Saldo final', (b.closing / 100).toFixed(2).replace('.', ',')],
  ]);
}

/** Rotina diária: avisa quem movimenta depósitos sobre restituições a vencer e vencidas (uma vez por situação). */
export async function processPrepaidAlerts(db: Db = getPool()): Promise<number> {
  const today = todayLocal();
  const ahead = await getNumberSetting(db, 'deposito_previo.aviso_antecedencia_dias', 10);
  const due = await query<{ id: string; number: string; protocol: string; refund_due_on: string; balance: string }>(db,
    `SELECT d.id, d.number, d.protocol, d.refund_due_on, ${BALANCE}::text AS balance FROM prepaid_deposits d
      WHERE d.refund_due_on IS NOT NULL AND d.refund_due_on <= $1 AND ${BALANCE} > 0`, [addDays(today, ahead)]);
  let n = 0;
  for (const d of due) {
    const kind = d.refund_due_on < today ? 'VENCIDA' : 'A_VENCER';
    await tx(async (c) => {
      const ins = await query(c, 'INSERT INTO prepaid_alerts (deposit_id, kind) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING deposit_id', [d.id, kind]);
      if (!ins.length) return;
      n++;
      const to = await usersWithPermission(c, MOVIMENTAR, '00000000-0000-0000-0000-000000000000');
      await notifyUsers(c, to, {
        kind: 'DEPOSITO_PREVIO_RESTITUICAO', priority: kind === 'VENCIDA' ? 'ALTA' : 'NORMAL',
        title: kind === 'VENCIDA' ? 'Restituição de depósito prévio vencida' : 'Restituição de depósito prévio a vencer',
        body: `${d.number} (protocolo ${d.protocol}): saldo ${formatCents(toCents(d.balance))}, prazo ${d.refund_due_on.split('-').reverse().join('/')}`,
        link: `/deposito-previo/${d.id}`,
      });
    });
  }
  return n;
}
