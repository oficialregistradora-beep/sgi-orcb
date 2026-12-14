import { z } from 'zod';
import { type Db, getPool, query, queryOne, tx } from '../db.ts';
import type { Ctx } from '../context.ts';
import { audit } from '../audit.ts';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../errors.ts';
import { sha256Hex } from '../crypto.ts';
import { scanBytes } from '../antivirus.ts';
import { safeFilename } from '../files.ts';
import { cellTexts, readZip, sheets } from '../xlsx.ts';
import { centsToDb, formatCents, toCents } from '../../domain/money.ts';
import { addDays, addMonths } from '../../domain/time.ts';
import { normalizeProtocol } from '../../domain/cash.ts';
import { canCashTab } from './cash.ts';
import { financeScope } from './financeAccess.ts';
import { randomUUID } from 'node:crypto';

// Conciliação mensal: extrato do banco (PIX e depósitos), extrato da máquina de cartão e livro de depósito prévio,
// cruzados com os lançamentos do caixa. O cruzamento automático é conservador (mesmo valor e data próxima; no depósito
// prévio, mesmo protocolo e valor); o que sobrar se concilia à mão ou fica como pendência para a conferência.

export type Source = 'BANCO' | 'CARTAO' | 'DEPOSITO_PREVIO';
export const SOURCE_LABEL: Record<Source, string> = { BANCO: 'Extrato do banco', CARTAO: 'Extrato da máquina de cartão', DEPOSITO_PREVIO: 'Livro de depósito prévio' };
export type ParsedLine = { date: string; cents: number; description: string | null; document: string | null; protocol: string | null; net?: number };

const MAX_BYTES = 5 * 1024 * 1024;

function requireReconcile(ctx: Ctx) {
  if (!canCashTab(ctx.principal, 'conciliacao')) throw new ForbiddenError();
}

// ---------------------------------------------------------------------------
// Leitura dos arquivos (OFX, CSV e XLSX)
// ---------------------------------------------------------------------------

/** "31/10/2026", "2026-10-31", "20261031", "31/10/26" ou número de série do Excel → AAAA-MM-DD. */
export function parseDate(v: string): string | null {
  const s = v.trim();
  let m = /^(\d{2})\/(\d{2})\/(\d{4}|\d{2})/.exec(s);
  if (m) return `${m[3]!.length === 2 ? `20${m[3]}` : m[3]}-${m[2]}-${m[1]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})(\d{2})(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86_400_000);
    return d.toISOString().slice(0, 10);
  }
  return null;
}

/** "1.234,56", "-1234.56", "R$ 10,00", "(10,00)" → centavos com sinal. */
export function parseAmount(v: string): number | null {
  let s = v.trim().replace(/R\$\s*/i, '').replace(/\s/g, '');
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = true; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) {
    if (/^\d+\.\d{3,}$/.test(s)) s = String(Math.round(Number(s) * 100) / 100);
    else return null;
  }
  const c = toCents(s);
  return neg ? -c : c;
}

export function parseOfx(text: string): ParsedLine[] {
  const out: ParsedLine[] = [];
  for (const block of text.split(/<STMTTRN>/i).slice(1)) {
    const tag = (t: string) => new RegExp(`<${t}>([^<\\r\\n]*)`, 'i').exec(block)?.[1]?.trim() ?? null;
    const date = parseDate(tag('DTPOSTED') ?? '');
    const cents = parseAmount(tag('TRNAMT') ?? '');
    if (!date || cents === null) continue;
    out.push({ date, cents, description: tag('MEMO') ?? tag('NAME'), document: tag('CHECKNUM') ?? tag('FITID'), protocol: null });
  }
  return out;
}

function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/** Descobre as colunas pelo cabeçalho (data, valor bruto/valor/crédito/débito, histórico, NSU/documento, protocolo). */
export function tableToLines(rows: string[][], source: Source): ParsedLine[] {
  let hi = -1;
  let col: Record<string, number> = {};
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const h = rows[i]!.map(norm);
    const find = (...keys: RegExp[]) => { for (const k of keys) { const j = h.findIndex((x) => k.test(x)); if (j >= 0) return j; } return -1; };
    const date = find(/^data( da venda| do lancamento| da transacao| do deposito)?$/, /^data/, /^dt\b/, /^date/);
    const gross = find(/valor bruto/, /^bruto/);
    const netCol = find(/valor liquido/, /^liquido/);
    const amount = gross >= 0 ? gross : find(/^valor( \(r\$\))?$/, /^valor/, /^vlr/, /^montante/, /^amount/);
    const credit = find(/^credito/, /^entrada/);
    const debit = find(/^debito/, /^saida/);
    if (date >= 0 && (amount >= 0 || credit >= 0)) {
      hi = i;
      col = { date, amount, credit, debit, desc: find(/historico/, /descri/, /lancamento/, /memo/, /estabelecimento/, /^tipo/),
        doc: find(/^nsu/, /autoriza/, /documento/, /^doc/, /codigo/, /identificador/), prot: find(/protocolo/, /^prot/), net: gross >= 0 ? netCol : -1 };
      break;
    }
  }
  if (hi < 0) throw new AppError('Não encontrei o cabeçalho do arquivo: é preciso ao menos as colunas "Data" e "Valor" (ou "Crédito").');
  const out: ParsedLine[] = [];
  for (const r of rows.slice(hi + 1)) {
    const date = parseDate(r[col.date!] ?? '');
    if (!date) continue;
    let cents = col.amount! >= 0 ? parseAmount(r[col.amount!] ?? '') : null;
    if (cents === null && col.credit! >= 0) {
      const cr = parseAmount(r[col.credit!] ?? '');
      const db = col.debit! >= 0 ? parseAmount(r[col.debit!] ?? '') : null;
      cents = cr ? Math.abs(cr) : db ? -Math.abs(db) : null;
    }
    if (cents === null || cents === 0) continue;
    const net = col.net! >= 0 ? parseAmount(r[col.net!] ?? '') : null;
    out.push({
      ...(net !== null ? { net } : {}),
      date, cents, description: col.desc! >= 0 ? r[col.desc!] || null : null, document: col.doc! >= 0 ? r[col.doc!] || null : null,
      protocol: source === 'DEPOSITO_PREVIO' && col.prot! >= 0 ? r[col.prot!] || null : null,
    });
  }
  if (source === 'DEPOSITO_PREVIO' && col.prot! < 0) throw new AppError('O livro de depósito prévio precisa da coluna "Protocolo".');
  return out;
}

export function parseCsv(text: string, source: Source): ParsedLine[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const sample = lines.slice(0, 10).join('\n');
  const sep = (sample.match(/;/g)?.length ?? 0) >= (sample.match(/,/g)?.length ?? 0) / 2 && sample.includes(';') ? ';' : sample.includes('\t') ? '\t' : ',';
  return tableToLines(lines.map((l) => splitCsvLine(l, sep)), source);
}

export function parseXlsx(bytes: Buffer, source: Source): ParsedLine[] {
  const entries = readZip(bytes);
  const first = sheets(entries).find((s) => !s.hidden) ?? sheets(entries)[0];
  if (!first) throw new AppError('Planilha sem abas.');
  const cells = cellTexts(entries, first.path);
  const grid: string[][] = [];
  for (const [ref, v] of cells) {
    const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
    const c = [...m[1]!].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    const r = Number(m[2]) - 1;
    (grid[r] ??= [])[c] = v;
  }
  return tableToLines(grid.map((r) => Array.from(r ?? [], (x) => x ?? '')), source);
}

export function parseStatement(filename: string, bytes: Buffer, source: Source): ParsedLine[] {
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (ext === 'ofx') return parseOfx(bytes.toString('latin1'));
  if (ext === 'xlsx') return parseXlsx(bytes, source);
  if (ext === 'csv' || ext === 'txt') {
    const utf8 = bytes.toString('utf8');
    return parseCsv(utf8.includes('�') ? bytes.toString('latin1') : utf8, source);
  }
  throw new AppError('Formatos aceitos: OFX (banco), CSV ou XLSX. Arquivos .xls antigos: abra e salve como .xlsx ou .csv.');
}

// ---------------------------------------------------------------------------
// Importação e cruzamento
// ---------------------------------------------------------------------------

async function seesExpenses(ctx: Ctx): Promise<boolean> {
  return (await financeScope(getPool(), ctx.principal)) === null;
}

const importSchema = z.object({ source: z.enum(['BANCO', 'CARTAO', 'DEPOSITO_PREVIO']), month: z.string().regex(/^\d{4}-\d{2}$/), label: z.string().trim().max(120).optional() });

export async function importStatement(ctx: Ctx, file: { name: string; bytes: Uint8Array }, input: z.input<typeof importSchema>): Promise<{ id: string; lines: number; matched: number }> {
  requireReconcile(ctx);
  const d = importSchema.parse(input);
  const filename = safeFilename(file.name);
  if (!file.bytes.byteLength || file.bytes.byteLength > MAX_BYTES) throw new AppError('Arquivo vazio ou maior que 5 MB.');
  const bytes = Buffer.from(file.bytes);
  const lines = parseStatement(filename, bytes, d.source);
  if (!lines.length) throw new AppError('Nenhuma linha com data e valor foi encontrada no arquivo.');
  const scan = await scanBytes(file.bytes);
  if (scan.status === 'INFECTADO') throw new AppError(`Arquivo recusado pelo antivírus (${scan.signature}).`, 422);
  const expenses = await seesExpenses(ctx);
  return tx(async (c) => {
    const st = await queryOne<{ id: string }>(c,
      'INSERT INTO cash_statements (source, month, label, filename, file_sha256, imported_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [d.source, `${d.month}-01`, d.label || null, filename, sha256Hex(bytes), ctx.principal.userId])
      .catch((e: { code?: string }) => { if (e.code === '23505') throw new ConflictError('Este arquivo já foi importado.'); throw e; });
    for (const l of lines) {
      await query(c, 'INSERT INTO cash_statement_lines (statement_id, line_date, amount, description, document, protocol, net_amount) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [st!.id, l.date, centsToDb(l.cents), l.description?.slice(0, 300) ?? null, l.document?.slice(0, 120) ?? null, l.protocol?.slice(0, 60) ?? null,
          l.net !== undefined ? centsToDb(l.net) : null]);
    }
    const matched = await autoMatch(c, st!.id, expenses);
    await audit(c, ctx, { action: 'CAIXA_EXTRATO_IMPORTADO', entityType: 'cash_statement', entityId: st!.id,
      summary: `${SOURCE_LABEL[d.source]} ${d.month} (${filename}): ${lines.length} linha(s), ${matched} conciliada(s) automaticamente` });
    return { id: st!.id, lines: lines.length, matched };
  });
}

// ---------------------------------------------------------------------------
// Vínculos (conciliação 1:1, 1:N e N:1) e situação de cada linha
// ---------------------------------------------------------------------------

export type TargetType = 'CAIXA' | 'DESPESA' | 'DEPOSITO' | 'RESTITUICAO';
export const TARGET_LABEL: Record<TargetType, string> = { CAIXA: 'Caixa', DESPESA: 'Despesa paga', DEPOSITO: 'Depósito prévio', RESTITUICAO: 'Restituição de depósito prévio' };
export type LineStatus = 'CONCILIADA' | 'PARCIAL' | 'DIVERGENTE' | 'DUPLICADA' | 'NAO_CONCILIADA' | 'A_IDENTIFICAR' | 'JUSTIFICADA';
export const LINE_STATUS_LABEL: Record<LineStatus, string> = {
  CONCILIADA: 'Conciliada', PARCIAL: 'Parcialmente conciliada', DIVERGENTE: 'Divergente', DUPLICADA: 'Possível duplicidade',
  NAO_CONCILIADA: 'Não conciliada', A_IDENTIFICAR: 'Pendente de identificação', JUSTIFICADA: 'Justificada (sem lançamento)',
};
export type Target = { type: TargetType; id: string; date: string; cents: number; label: string };

/** Lançamentos ainda não vinculados a nenhuma linha desta origem. */
const NOT_LINKED = (type: TargetType, idExpr: string) =>
  `NOT EXISTS (SELECT 1 FROM cash_recon_links k JOIN cash_statement_lines kl ON kl.id = k.line_id JOIN cash_statements ks ON ks.id = kl.statement_id
                WHERE k.target_type = '${type}' AND k.target_id = ${idExpr} AND ks.source = $SRC)`;

/** Alvos possíveis num intervalo de datas (todos os valores, para a conciliação múltipla; ou só o valor exato). */
async function targetsIn(c: Db, source: Source, credit: boolean, from: string, to: string, opts: { cents?: number; expenses: boolean; protocol?: string | null }): Promise<Target[]> {
  const sub = (sql: string) => sql.replaceAll('$SRC', `'${source}'`);
  const amt = opts.cents !== undefined ? ` AND %s = ${centsToDb(Math.abs(opts.cents))}` : '';
  const out: Target[] = [];
  if (credit) {
    const methods = source === 'BANCO' ? ['PIX', 'DEPOSITO'] : source === 'CARTAO' ? ['CARTAO_DEBITO', 'CARTAO_CREDITO'] : ['DINHEIRO', 'PIX', 'DEPOSITO', 'CARTAO_DEBITO', 'CARTAO_CREDITO'];
    const rows = await query<{ id: string; work_date: string; amount: string; protocol: string | null; reference: string | null; method: string; code: string }>(c, sub(
      `SELECT e.id, s.work_date, e.amount::text, e.protocol, e.reference, e.method, r.code FROM cash_entries e JOIN cash_sessions s ON s.id = e.session_id
         JOIN cash_registers r ON r.id = s.register_id
        WHERE e.kind = 'ENTRADA' AND e.method = ANY($1::text[]) AND s.work_date BETWEEN $2 AND $3 ${amt.replace('%s', 'e.amount')}
          AND NOT EXISTS (SELECT 1 FROM cash_entries x WHERE x.reverses_entry_id = e.id) AND ${NOT_LINKED('CAIXA', 'e.id')}
        ORDER BY s.work_date, e.created_at`), [methods, from, to]);
    for (const e of rows) {
      if (source === 'DEPOSITO_PREVIO' && opts.protocol !== undefined && (!normalizeProtocol(e.protocol) || normalizeProtocol(e.protocol) !== normalizeProtocol(opts.protocol ?? null))) continue;
      out.push({ type: 'CAIXA', id: e.id, date: e.work_date, cents: toCents(e.amount), label: `Caixa ${e.code} · ${e.method.replace('_', ' ').toLowerCase()}${e.protocol ? ` · prot. ${e.protocol}` : ''}${e.reference ? ` · ${e.reference}` : ''}` });
    }
    if (source === 'BANCO') {
      const deps = await query<{ id: string; received_on: string; amount: string; number: string; protocol: string }>(c, sub(
        `SELECT d.id, d.received_on, d.amount::text, d.number, d.protocol FROM prepaid_deposits d
          WHERE d.method IN ('PIX','DEPOSITO','TRANSFERENCIA','BOLETO') AND d.received_on BETWEEN $1 AND $2 ${amt.replace('%s', 'd.amount')} AND ${NOT_LINKED('DEPOSITO', 'd.id')}
          ORDER BY d.received_on`), [from, to]);
      out.push(...deps.map((d) => ({ type: 'DEPOSITO' as const, id: d.id, date: d.received_on, cents: toCents(d.amount), label: `Depósito prévio ${d.number} · prot. ${d.protocol}` })));
    }
  } else if (source === 'BANCO') {
    if (opts.expenses) {
      const pays = await query<{ expense_id: string; paid_on: string; amount: string; description: string }>(c, sub(
        `SELECT p.expense_id, p.paid_on, p.amount::text, e.description FROM expense_payments p JOIN expenses e ON e.id = p.expense_id
          WHERE p.paid_on BETWEEN $1 AND $2 ${amt.replace('%s', 'p.amount')} AND ${NOT_LINKED('DESPESA', 'p.expense_id')} ORDER BY p.paid_on`), [from, to]);
      out.push(...pays.map((p) => ({ type: 'DESPESA' as const, id: p.expense_id, date: p.paid_on, cents: toCents(p.amount), label: `Despesa: ${p.description}` })));
    }
    const refunds = await query<{ id: string; occurred_on: string; amount: string; number: string }>(c, sub(
      `SELECT m.id, m.occurred_on, m.amount::text, d.number FROM prepaid_movements m JOIN prepaid_deposits d ON d.id = m.deposit_id
        WHERE m.kind = 'RESTITUICAO' AND NOT EXISTS (SELECT 1 FROM prepaid_movements x WHERE x.reverses_id = m.id)
          AND m.occurred_on BETWEEN $1 AND $2 ${amt.replace('%s', 'm.amount')} AND ${NOT_LINKED('RESTITUICAO', 'm.id')} ORDER BY m.occurred_on`), [from, to]);
    out.push(...refunds.map((m) => ({ type: 'RESTITUICAO' as const, id: m.id, date: m.occurred_on, cents: toCents(m.amount), label: `Restituição do depósito ${m.number}` })));
  }
  return out;
}

function windowFor(source: Source, date: string, wide = false): [string, string] {
  if (wide) return [addDays(date, source === 'DEPOSITO_PREVIO' ? -45 : -7), addDays(date, source === 'DEPOSITO_PREVIO' ? 45 : 3)];
  return source === 'BANCO' ? [addDays(date, -3), addDays(date, 3)] : source === 'CARTAO' ? [addDays(date, -1), addDays(date, 1)] : [addDays(date, -45), addDays(date, 45)];
}

/** Candidatas de valor exato para a conciliação automática (crédito do banco só com o caixa nos 3 dias anteriores). */
async function candidates(c: Db, source: Source, line: { line_date: string; amount: string; protocol: string | null; document: string | null }, expenses: boolean): Promise<Target[]> {
  const cents = toCents(line.amount);
  const [from, to] = source === 'BANCO' && cents > 0 ? [addDays(line.line_date, -3), line.line_date] : windowFor(source, line.line_date);
  const rows = (await targetsIn(c, source, cents > 0, from, to, { cents, expenses, protocol: line.protocol }))
    .sort((a, b) => Math.abs(Date.parse(a.date) - Date.parse(line.line_date)) - Math.abs(Date.parse(b.date) - Date.parse(line.line_date)));
  if (source === 'CARTAO' && line.document) {
    const nsu = line.document.replace(/\D/g, '');
    const exact = rows.filter((r) => r.label.replace(/\D/g, '').endsWith(nsu));
    if (exact.length) return exact;
  }
  return rows;
}

/** Mantém o campo antigo (uma linha ↔ um lançamento do caixa) coerente com os vínculos. */
async function syncLegacy(c: Db, lineId: string) {
  await query(c, `UPDATE cash_statement_lines l SET matched_entry_id = (
      SELECT CASE WHEN count(*) = 1 AND bool_and(k.target_type = 'CAIXA') THEN min(k.target_id::text)::uuid END FROM cash_recon_links k WHERE k.line_id = l.id)
    WHERE l.id = $1`, [lineId]);
}

async function insertLinks(c: Db, links: { lineId: string; type: TargetType; id: string; cents: number }[], userId: string | null, note: string | null) {
  const group = randomUUID();
  for (const k of links) {
    await query(c, 'INSERT INTO cash_recon_links (line_id, target_type, target_id, amount, group_id, note, linked_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [k.lineId, k.type, k.id, centsToDb(k.cents), group, note, userId]);
  }
  for (const id of new Set(links.map((k) => k.lineId))) await syncLegacy(c, id);
}

async function autoMatch(c: Db, statementId: string, expenses = false): Promise<number> {
  const st = (await queryOne<{ source: Source }>(c, 'SELECT source FROM cash_statements WHERE id = $1', [statementId]))!;
  const lines = await query<{ id: string; line_date: string; amount: string; protocol: string | null; document: string | null }>(c,
    `SELECT l.id, l.line_date, l.amount::text, l.protocol, l.document FROM cash_statement_lines l
      WHERE l.statement_id = $1 AND l.review_status IS NULL AND NOT EXISTS (SELECT 1 FROM cash_recon_links k WHERE k.line_id = l.id)
        AND ($2 OR l.amount > 0) ORDER BY l.line_date`, [statementId, st.source === 'BANCO']);
  let n = 0;
  for (const l of lines) {
    const [best] = await candidates(c, st.source, l, expenses);
    if (!best) continue;
    await insertLinks(c, [{ lineId: l.id, type: best.type, id: best.id, cents: Math.abs(toCents(l.amount)) }], null, null);
    n++;
  }
  return n;
}

export function lineStatus(l: { amount: string; linked_cents: number; review_status: string | null; duplicate: boolean }): LineStatus {
  if (l.review_status === 'A_IDENTIFICAR') return 'A_IDENTIFICAR';
  if (l.review_status === 'JUSTIFICADA') return 'JUSTIFICADA';
  const abs = Math.abs(toCents(l.amount));
  if (!l.linked_cents) return l.duplicate ? 'DUPLICADA' : 'NAO_CONCILIADA';
  if (l.linked_cents === abs) return 'CONCILIADA';
  return l.linked_cents < abs ? 'PARCIAL' : 'DIVERGENTE';
}

export async function listStatements(ctx: Ctx, month: string) {
  requireReconcile(ctx);
  return query<{ id: string; source: Source; label: string | null; filename: string; imported_at: Date; imported_by_name: string; lines: number; matched: number; credits: number }>(getPool(),
    `SELECT st.id, st.source, st.label, st.filename, st.imported_at, u.display_name AS imported_by_name,
            (SELECT count(*)::int FROM cash_statement_lines l WHERE l.statement_id = st.id) AS lines,
            (SELECT count(*)::int FROM cash_statement_lines l WHERE l.statement_id = st.id
               AND (SELECT coalesce(sum(k.amount), 0) FROM cash_recon_links k WHERE k.line_id = l.id) = abs(l.amount)) AS matched,
            (SELECT count(*)::int FROM cash_statement_lines l WHERE l.statement_id = st.id AND l.amount > 0) AS credits
       FROM cash_statements st JOIN users u ON u.id = st.imported_by WHERE st.month = $1 ORDER BY st.source, st.imported_at`, [`${month}-01`]);
}

export type StatementLine = {
  id: string; line_date: string; amount: string; net_amount: string | null; description: string | null; document: string | null; protocol: string | null;
  matched_entry_id: string | null; manual: boolean; entry_date: string | null; entry_register: string | null; entry_protocol: string | null; entry_method: string | null;
  review_status: string | null; review_note: string | null; linked_cents: number; duplicate: boolean; status: LineStatus;
  links: { id: string; type: TargetType; target_id: string; amount: string; note: string | null; auto: boolean; group_id: string }[];
};

export async function getStatement(ctx: Ctx, statementId: string) {
  requireReconcile(ctx);
  const db = getPool();
  const expenses = await seesExpenses(ctx);
  const st = await queryOne<{ id: string; source: Source; month: string; filename: string; label: string | null }>(db,
    'SELECT id, source, to_char(month, \'YYYY-MM\') AS month, filename, label FROM cash_statements WHERE id = $1', [z.uuid().parse(statementId)]);
  if (!st) throw new NotFoundError('Extrato não encontrado.');
  const raw = await query<Omit<StatementLine, 'status' | 'links' | 'linked_cents' | 'duplicate'> & { linked: string }>(db,
    `SELECT l.id, l.line_date, l.amount::text, l.net_amount::text, l.description, l.document, l.protocol, l.matched_entry_id,
            (l.matched_by IS NOT NULL OR EXISTS (SELECT 1 FROM cash_recon_links k WHERE k.line_id = l.id AND k.linked_by IS NOT NULL)) AS manual,
            s.work_date AS entry_date, r.code AS entry_register, e.protocol AS entry_protocol, e.method AS entry_method, l.review_status, l.review_note,
            (SELECT coalesce(sum(k.amount), 0)::text FROM cash_recon_links k WHERE k.line_id = l.id) AS linked
       FROM cash_statement_lines l LEFT JOIN cash_entries e ON e.id = l.matched_entry_id LEFT JOIN cash_sessions s ON s.id = e.session_id
       LEFT JOIN cash_registers r ON r.id = s.register_id WHERE l.statement_id = $1 ORDER BY l.line_date, l.amount DESC`, [st.id]);
  const links = await query<{ id: string; line_id: string; type: TargetType; target_id: string; amount: string; note: string | null; auto: boolean; group_id: string }>(db,
    `SELECT k.id, k.line_id, k.target_type AS type, k.target_id, k.amount::text, k.note, (k.linked_by IS NULL) AS auto, k.group_id
       FROM cash_recon_links k JOIN cash_statement_lines l ON l.id = k.line_id WHERE l.statement_id = $1`, [st.id]);
  // Duplicidade: mesma data, valor e documento (ou histórico) em outra linha da mesma origem.
  const dups = new Set((await query<{ id: string }>(db,
    `SELECT l.id FROM cash_statement_lines l JOIN cash_statements s1 ON s1.id = l.statement_id
      WHERE l.statement_id = $1 AND EXISTS (SELECT 1 FROM cash_statement_lines o JOIN cash_statements s2 ON s2.id = o.statement_id
        WHERE o.id <> l.id AND s2.source = s1.source AND o.line_date = l.line_date AND o.amount = l.amount
          AND coalesce(o.document, o.description, '') = coalesce(l.document, l.description, ''))`, [st.id])).map((x) => x.id));
  const lines: StatementLine[] = raw.map(({ linked, ...l }) => {
    const linked_cents = toCents(linked);
    const duplicate = dups.has(l.id);
    return { ...l, linked_cents, duplicate, links: links.filter((k) => k.line_id === l.id).map(({ line_id: _l, ...k }) => k), status: lineStatus({ amount: l.amount, linked_cents, review_status: l.review_status, duplicate }) };
  });
  // Pendências: lançamentos do mês desta origem que nenhum extrato conciliou (caixa; no banco também depósitos prévios e despesas pagas).
  const from = `${st.month}-01`, to = addDays(addMonths(from, 1), -1);
  const unmatched = [...await targetsIn(db, st.source, true, from, to, { expenses, protocol: undefined }), ...(st.source === 'BANCO' ? await targetsIn(db, st.source, false, from, to, { expenses }) : [])]
    .filter((t) => st.source !== 'DEPOSITO_PREVIO' || t.type !== 'CAIXA' || /prot\./.test(t.label));
  const counts = Object.fromEntries((Object.keys(LINE_STATUS_LABEL) as LineStatus[]).map((k) => [k, lines.filter((l) => l.status === k).length])) as Record<LineStatus, number>;
  return { statement: st, lines, unmatched, counts };
}

/** Alvos para conciliar uma linha (janela ampliada, qualquer valor), para a escolha de um ou vários lançamentos. */
export async function lineCandidates(ctx: Ctx, lineId: string) {
  requireReconcile(ctx);
  const db = getPool();
  const l = await queryOne<{ id: string; line_date: string; amount: string; protocol: string | null; source: Source }>(db,
    'SELECT l.id, l.line_date, l.amount::text, l.protocol, st.source FROM cash_statement_lines l JOIN cash_statements st ON st.id = l.statement_id WHERE l.id = $1', [z.uuid().parse(lineId)]);
  if (!l) throw new NotFoundError('Linha não encontrada.');
  const [from, to] = windowFor(l.source, l.line_date, true);
  const cents = toCents(l.amount);
  const list = await targetsIn(db, l.source, cents > 0, from, to, { expenses: await seesExpenses(ctx), protocol: l.protocol });
  return { line: l, candidates: list.sort((a, b) => Number(b.cents === Math.abs(cents)) - Number(a.cents === Math.abs(cents)) || a.date.localeCompare(b.date)) };
}

async function targetAmount(c: Db, t: { type: TargetType; id: string }): Promise<number> {
  const sql = { CAIXA: "SELECT amount::text AS v FROM cash_entries WHERE id = $1 AND kind = 'ENTRADA'", DESPESA: 'SELECT amount::text AS v FROM expense_payments WHERE expense_id = $1',
    DEPOSITO: 'SELECT amount::text AS v FROM prepaid_deposits WHERE id = $1', RESTITUICAO: "SELECT amount::text AS v FROM prepaid_movements WHERE id = $1 AND kind = 'RESTITUICAO'" }[t.type];
  const r = await queryOne<{ v: string }>(c, sql, [t.id]);
  if (!r) throw new NotFoundError('Lançamento não encontrado.');
  return toCents(r.v);
}

const linkSchema = z.object({
  lineIds: z.array(z.uuid()).min(1, 'Escolha a linha do extrato.'),
  targets: z.array(z.object({ type: z.enum(['CAIXA', 'DESPESA', 'DEPOSITO', 'RESTITUICAO']), id: z.uuid() })).min(1, 'Escolha o(s) lançamento(s).'),
  note: z.string().trim().max(500).optional(),
});

/**
 * Conciliação manual: uma linha com um ou vários lançamentos (ex.: depósito do dia com vários PIX), ou várias linhas
 * com um lançamento (ex.: valor pago em partes). Se as somas não baterem, exige a justificativa (fica "divergente").
 */
export async function linkLines(ctx: Ctx, input: z.input<typeof linkSchema>): Promise<{ status: 'CONCILIADA' | 'DIVERGENTE' }> {
  requireReconcile(ctx);
  const d = linkSchema.parse(input);
  const lineIds = [...new Set(d.lineIds)];
  if (lineIds.length > 1 && d.targets.length > 1) throw new AppError('Escolha uma linha e vários lançamentos, ou várias linhas e um lançamento.');
  if (d.targets.some((t) => t.type === 'DESPESA') && !(await seesExpenses(ctx))) throw new ForbiddenError('Despesas só para quem vê todo o financeiro.');
  return tx(async (c) => {
    const lines = await query<{ id: string; amount: string; source: Source; line_date: string }>(c,
      'SELECT l.id, l.amount::text, st.source, l.line_date FROM cash_statement_lines l JOIN cash_statements st ON st.id = l.statement_id WHERE l.id = ANY($1::uuid[]) FOR UPDATE OF l', [lineIds]);
    if (lines.length !== lineIds.length) throw new NotFoundError('Linha não encontrada.');
    const source = lines[0]!.source;
    if (lines.some((l) => l.source !== source)) throw new AppError('As linhas precisam ser da mesma origem.');
    if (lines.some((l) => Math.sign(toCents(l.amount)) !== Math.sign(toCents(lines[0]!.amount)))) throw new AppError('Não misture créditos e débitos.');
    if (await queryOne(c, 'SELECT 1 FROM cash_recon_links WHERE line_id = ANY($1::uuid[])', [lineIds])) throw new AppError('Alguma linha já está conciliada: desfaça antes.');
    const credit = toCents(lines[0]!.amount) > 0;
    for (const t of d.targets) {
      if (credit !== (t.type === 'CAIXA' || t.type === 'DEPOSITO')) throw new AppError('Crédito do extrato se concilia com entradas (caixa, depósito prévio); débito, com despesas pagas e restituições.');
      if (await queryOne(c, `SELECT 1 FROM cash_recon_links k JOIN cash_statement_lines l ON l.id = k.line_id JOIN cash_statements s ON s.id = l.statement_id
                             WHERE k.target_type = $1 AND k.target_id = $2 AND s.source = $3`, [t.type, t.id, source])) {
        throw new AppError('Algum lançamento já está conciliado com outra linha desta origem.');
      }
    }
    const amounts = await Promise.all(d.targets.map((t) => targetAmount(c, t)));
    const lineSum = lines.reduce((a, l) => a + Math.abs(toCents(l.amount)), 0);
    const targetSum = amounts.reduce((a, x) => a + x, 0);
    const equal = lineSum === targetSum;
    if (!equal && (!d.note || d.note.length < 5)) throw new AppError(`As somas não batem (extrato ${formatCents(lineSum)} × lançamentos ${formatCents(targetSum)}): informe a justificativa.`);
    const links = lines.length === 1
      ? d.targets.map((t, i) => ({ lineId: lines[0]!.id, type: t.type, id: t.id, cents: amounts[i]! }))
      : lines.map((l) => ({ lineId: l.id, type: d.targets[0]!.type, id: d.targets[0]!.id, cents: Math.abs(toCents(l.amount)) }));
    await insertLinks(c, links, ctx.principal.userId, d.note || null);
    await audit(c, ctx, { action: 'CAIXA_CONCILIACAO_MANUAL', entityType: 'cash_statement_line', entityId: lines[0]!.id,
      summary: `${SOURCE_LABEL[source]}: ${lines.length} linha(s) ${formatCents(lineSum)} conciliada(s) com ${d.targets.length} lançamento(s) ${formatCents(targetSum)}${equal ? '' : ` — divergência justificada: ${d.note}`}` });
    return { status: equal ? 'CONCILIADA' : 'DIVERGENTE' };
  });
}

/** Desfaz a conciliação da linha (e de todo o grupo criado junto com ela). */
export async function unlinkLine(ctx: Ctx, lineId: string): Promise<void> {
  requireReconcile(ctx);
  await tx(async (c) => {
    const groups = (await query<{ group_id: string }>(c, 'SELECT DISTINCT group_id FROM cash_recon_links WHERE line_id = $1', [z.uuid().parse(lineId)])).map((g) => g.group_id);
    const affected = (await query<{ line_id: string }>(c, 'DELETE FROM cash_recon_links WHERE group_id = ANY($1::uuid[]) RETURNING line_id', [groups])).map((x) => x.line_id);
    for (const id of new Set([lineId, ...affected])) {
      await query(c, 'UPDATE cash_statement_lines SET matched_by = $2, matched_at = now() WHERE id = $1', [id, ctx.principal.userId]);
      await syncLegacy(c, id);
    }
    await audit(c, ctx, { action: 'CAIXA_CONCILIACAO_DESFEITA', entityType: 'cash_statement_line', entityId: lineId, summary: `Conciliação desfeita (${new Set(affected).size || 1} linha(s))` });
  });
}

/** Compatível com a tela anterior: uma linha ↔ um lançamento do caixa (null desfaz). Valor diferente fica registrado como divergência. */
export async function matchLine(ctx: Ctx, lineId: string, entryId: string | null): Promise<void> {
  if (!entryId) return unlinkLine(ctx, lineId);
  const amt = await queryOne<{ a: string; e: string | null }>(getPool(),
    "SELECT l.amount::text AS a, (SELECT amount::text FROM cash_entries WHERE id = $2 AND kind = 'ENTRADA') AS e FROM cash_statement_lines l WHERE l.id = $1", [z.uuid().parse(lineId), z.uuid().parse(entryId)]);
  if (!amt) throw new NotFoundError('Linha não encontrada.');
  if (!amt.e) throw new NotFoundError('Lançamento não encontrado.');
  await linkLines(ctx, { lineIds: [lineId], targets: [{ type: 'CAIXA', id: entryId }],
    note: toCents(amt.e) !== Math.abs(toCents(amt.a)) ? 'Conciliação manual com valor diferente' : undefined });
}

/** Linha sem lançamento: pendente de identificação, ou justificada (ex.: tarifa, rendimento) — sempre com observação. */
export async function setLineReview(ctx: Ctx, lineId: string, status: 'A_IDENTIFICAR' | 'JUSTIFICADA' | null, note?: string | null): Promise<void> {
  requireReconcile(ctx);
  if (status && (!note || note.trim().length < 3)) throw new AppError('Escreva a observação.');
  await tx(async (c) => {
    const r = await queryOne<{ id: string }>(c, `UPDATE cash_statement_lines SET review_status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1 RETURNING id`,
      [z.uuid().parse(lineId), status, status ? note!.trim() : null, ctx.principal.userId]);
    if (!r) throw new NotFoundError('Linha não encontrada.');
    await audit(c, ctx, { action: 'CAIXA_CONCILIACAO_OBSERVACAO', entityType: 'cash_statement_line', entityId: lineId, summary: status ? `${LINE_STATUS_LABEL[status]}: ${note!.trim()}` : 'Observação retirada' });
  });
}

export async function rematchStatement(ctx: Ctx, statementId: string): Promise<number> {
  requireReconcile(ctx);
  const expenses = await seesExpenses(ctx);
  return tx((c) => autoMatch(c, z.uuid().parse(statementId), expenses));
}

export async function deleteStatement(ctx: Ctx, statementId: string): Promise<void> {
  requireReconcile(ctx);
  await tx(async (c) => {
    const st = await queryOne<{ source: Source; filename: string }>(c, 'DELETE FROM cash_statements WHERE id = $1 RETURNING source, filename', [z.uuid().parse(statementId)]);
    if (!st) throw new NotFoundError('Extrato não encontrado.');
    await audit(c, ctx, { action: 'CAIXA_EXTRATO_EXCLUIDO', entityType: 'cash_statement', entityId: statementId, summary: `${SOURCE_LABEL[st.source]} ${st.filename} excluído` });
  });
}

/**
 * Cartões: taxas (bruto − líquido do extrato da maquininha) e diferenças de liquidação (vendas em cartão lançadas no
 * caixa × valor bruto do extrato, por dia).
 */
export async function cardReport(ctx: Ctx, month: string) {
  requireReconcile(ctx);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError('Mês inválido.');
  const db = getPool();
  const from = `${month}-01`, to = addDays(addMonths(from, 1), -1);
  const st = await query<{ d: string; gross: string; net: string | null; lines: number; with_net: number }>(db,
    `SELECT l.line_date AS d, sum(l.amount)::text AS gross, sum(l.net_amount)::text AS net, count(*)::int AS lines, count(l.net_amount)::int AS with_net
       FROM cash_statement_lines l JOIN cash_statements s ON s.id = l.statement_id
      WHERE s.source = 'CARTAO' AND l.amount > 0 AND l.line_date BETWEEN $1 AND $2 GROUP BY 1`, [from, to]);
  const caixa = await query<{ d: string; v: string }>(db,
    `SELECT s.work_date AS d, sum(e.amount)::text AS v FROM cash_entries e JOIN cash_sessions s ON s.id = e.session_id
      WHERE e.kind = 'ENTRADA' AND e.method IN ('CARTAO_DEBITO','CARTAO_CREDITO') AND s.work_date BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM cash_entries x WHERE x.reverses_entry_id = e.id) GROUP BY 1`, [from, to]);
  const days = [...new Set([...st.map((x) => x.d), ...caixa.map((x) => x.d)])].sort();
  const rows = days.map((d) => {
    const s = st.find((x) => x.d === d);
    const gross = s ? toCents(s.gross) : 0, net = s?.net ? toCents(s.net) : null, cx = toCents(caixa.find((x) => x.d === d)?.v ?? '0');
    return { date: d, caixa: cx, gross, net, fee: net !== null && s!.with_net === s!.lines ? gross - net : null, difference: gross - cx };
  });
  const sum = (k: 'caixa' | 'gross' | 'fee' | 'difference') => rows.reduce((a, r) => a + (r[k] ?? 0), 0);
  const gross = sum('gross'), fee = sum('fee');
  return { rows, totals: { caixa: sum('caixa'), gross, fee, feePct: gross ? Math.round((fee / gross) * 10000) / 100 : 0, difference: sum('difference') } };
}
