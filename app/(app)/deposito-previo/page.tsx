import Link from 'next/link';
import { requirePageCtx } from '@/server/web/session.ts';
import {
  bookMonth, listDeposits, PAY_METHODS, prepaidAccess, prepaidSummary, SPECIALTIES, STATUS_LABEL, type DepositStatus, type Specialty,
} from '@/server/modules/prepaid.ts';
import { formatCents, toCents } from '@/domain/money.ts';
import { todayLocal } from '@/domain/time.ts';
import { fmtDate } from '@/ui/format.ts';
import { Empty, PageHead, Stat } from '@/ui/Stat.tsx';
import { ActionForm } from '@/ui/ActionForm.tsx';
import { createDepositAction } from '../../actions/prepaid.ts';
import { withGuard } from '@/server/web/guard.ts';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Depósito prévio' };

const TONE: Record<DepositStatus, string> = { EM_ANDAMENTO: 'tag', RESTITUICAO_PENDENTE: 'tag tag-warn', RESTITUICAO_VENCIDA: 'tag tag-danger', BAIXADO: 'tag tag-ok' };
const money = (v: string | number) => formatCents(typeof v === 'number' ? v : toCents(v));

async function DepositoPrevioPage({ searchParams }: { searchParams: Promise<{ aba?: string; situacao?: string; esp?: string; q?: string; mes?: string }> }) {
  const ctx = await requirePageCtx();
  const sp = await searchParams;
  const a = prepaidAccess(ctx);
  if (!a.lancar && !a.movimentar && !a.ver) {
    return <div className="stack"><PageHead title="Depósito prévio" /><div className="alert alert-warn">Sem acesso ao depósito prévio. Fale com a Oficial.</div></div>;
  }
  const TABS = { depositos: 'Depósitos', novo: 'Novo depósito', livro: 'Livro do mês', relatorios: 'Saldos e restituições' } as const;
  const visible = { depositos: true, novo: a.lancar, livro: a.ver, relatorios: a.ver };
  const tab = (sp.aba && sp.aba in TABS && visible[sp.aba as keyof typeof TABS] ? sp.aba : 'depositos') as keyof typeof TABS;
  const esp = sp.esp && sp.esp in SPECIALTIES ? (sp.esp as Specialty) : undefined;
  const month = /^\d{4}-\d{2}$/.test(sp.mes ?? '') ? sp.mes! : todayLocal().slice(0, 7);

  return (
    <div className="stack">
      <PageHead title="Depósito prévio" subtitle="Livro de Controle de Depósito Prévio (CNFE-SC, arts. 244, 256-A e 256-B). Depósito é valor do usuário: só vira receita na conversão em emolumentos." />
      <nav className="tabs">{(Object.keys(TABS) as (keyof typeof TABS)[]).filter((k) => visible[k]).map((k) => <Link key={k} href={`/deposito-previo?aba=${k}`} aria-current={tab === k ? 'page' : undefined}>{TABS[k]}</Link>)}</nav>

      {tab === 'depositos' ? await (async () => {
        const status = (sp.situacao ?? 'COM_SALDO') as DepositStatus | 'COM_SALDO' | 'TODOS';
        const rows = await listDeposits(ctx, { status, specialty: esp, q: sp.q });
        return (
          <div className="stack">
            <form className="row" method="get" action="/deposito-previo">
              <select name="situacao" className="input" aria-label="Situação" defaultValue={status}>
                <option value="COM_SALDO">Com saldo</option>
                {(Object.keys(STATUS_LABEL) as DepositStatus[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                <option value="TODOS">Todos</option>
              </select>
              <select name="esp" className="input" aria-label="Especialidade" defaultValue={esp ?? ''}><option value="">Todas as especialidades</option>
                {(Object.keys(SPECIALTIES) as Specialty[]).map((s) => <option key={s} value={s}>{s}</option>)}</select>
              <input name="q" className="input" placeholder="Protocolo, nº ou interessado" aria-label="Pesquisar" defaultValue={sp.q ?? ''} />
              <button type="submit" className="btn">Filtrar</button>
            </form>
            <div className="card"><div className="card-body flush table-wrap" tabIndex={0}>
              {rows.length ? (
                <table className="table"><thead><tr><th>Nº / Protocolo</th><th>Recebido</th><th className="num">Valor</th><th className="num">Saldo</th><th>Situação</th></tr></thead>
                  <tbody>{rows.map((d) => (
                    <tr key={d.id}><td><Link href={`/deposito-previo/${d.id}`}>{d.number}</Link><div className="small muted">{d.specialty} · protocolo {d.protocol} · {d.interested_name}</div></td>
                      <td className="small nowrap">{fmtDate(d.received_on)}<div className="muted">{PAY_METHODS[d.method]} · {d.age} dia(s)</div></td>
                      <td className="num">{money(d.amount)}</td><td className="num">{money(d.balance)}</td>
                      <td><span className={TONE[d.status]}>{STATUS_LABEL[d.status]}</span>{d.refund_due_on && d.status !== 'BAIXADO' ? <div className="small muted">restituir até {fmtDate(d.refund_due_on)}</div> : null}</td></tr>
                  ))}</tbody></table>
              ) : <Empty>Nenhum depósito com esses filtros.</Empty>}
            </div></div>
          </div>
        );
      })() : null}

      {tab === 'novo' ? (
        <div className="card"><div className="card-head"><h2>Novo depósito prévio</h2><p>Peça os dados bancários para restituição já no protocolo (art. 256-B, § 2º). CPF/CNPJ e dados bancários ficam cifrados.</p></div>
          <div className="card-body">
            <ActionForm action={createDepositAction} submitLabel="Registrar depósito">
              <div className="form-grid">
                <div className="field"><label htmlFor="dp-e">Especialidade</label><select id="dp-e" name="specialty" className="input" required defaultValue=""><option value="" disabled>Selecione…</option>
                  {(Object.keys(SPECIALTIES) as Specialty[]).map((s) => <option key={s} value={s}>{s} — {SPECIALTIES[s]}</option>)}</select></div>
                <div className="field"><label htmlFor="dp-p">Protocolo</label><input id="dp-p" name="protocol" className="input" required maxLength={40} /></div>
                <div className="field"><label htmlFor="dp-n">Interessado</label><input id="dp-n" name="interestedName" className="input" required maxLength={200} /></div>
                <div className="field"><label htmlFor="dp-d">CPF/CNPJ (opcional)</label><input id="dp-d" name="interestedDoc" className="input" inputMode="numeric" maxLength={20} /></div>
                <div className="field"><label htmlFor="dp-r">Data do recebimento</label><input id="dp-r" name="receivedOn" type="date" className="input" required defaultValue={todayLocal()} /></div>
                <div className="field"><label htmlFor="dp-v">Valor recebido</label><input id="dp-v" name="amount" className="input" inputMode="decimal" required placeholder="0,00" /></div>
                <div className="field"><label htmlFor="dp-m">Forma</label><select id="dp-m" name="method" className="input" required defaultValue=""><option value="" disabled>Selecione…</option>
                  {Object.entries(PAY_METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
                <div className="field"><label htmlFor="dp-c">Conta de recebimento</label><input id="dp-c" name="account" className="input" maxLength={120} placeholder="ex.: conta corrente da serventia" /></div>
              </div>
              <div className="field" style={{ marginTop: 8 }}><label htmlFor="dp-b">Dados bancários para restituição (banco, agência, conta, titular ou chave PIX)</label><input id="dp-b" name="refundBank" className="input" maxLength={300} /></div>
              <div className="field" style={{ marginTop: 8 }}><label htmlFor="dp-o">Observações</label><input id="dp-o" name="notes" className="input" maxLength={1000} /></div>
            </ActionForm>
          </div></div>
      ) : null}

      {tab === 'livro' ? await (async () => {
        const b = await bookMonth(ctx, month, esp);
        const cell = (c: number) => (c ? formatCents(c) : '');
        return (
          <div className="stack">
            <form className="row" method="get" action="/deposito-previo">
              <input type="hidden" name="aba" value="livro" />
              <label className="small">Mês <input name="mes" type="month" className="input" defaultValue={month} /></label>
              <select name="esp" className="input" aria-label="Especialidade" defaultValue={esp ?? ''}><option value="">Consolidado</option>
                {(Object.keys(SPECIALTIES) as Specialty[]).map((s) => <option key={s} value={s}>{s}</option>)}</select>
              <button type="submit" className="btn">Atualizar</button>
              <a className="btn" href={`/api/v1/deposito-previo/livro?mes=${month}${esp ? `&esp=${esp}` : ''}`}>Exportar CSV</a>
            </form>
            <div className="grid grid-4">
              <Stat label="Saldo anterior" value={formatCents(b.opening)} />
              <Stat label="Depósitos recebidos" value={formatCents(b.totals.received)} />
              <Stat label="Convertido em emolumentos" value={formatCents(b.totals.converted)} hint={`Repasses e destinações ${formatCents(b.totals.passed)} · Restituições ${formatCents(b.totals.refunded)}`} />
              <Stat label="Saldo final" value={formatCents(b.closing)} />
            </div>
            <div className="card"><div className="card-head"><h2>Livro de Controle de Depósito Prévio — {month.slice(5)}/{month.slice(0, 4)} {esp ? `— ${SPECIALTIES[esp]}` : '— consolidado'}</h2>
              <p>Versão de conferência. O PDF formal (termos de abertura e encerramento, paginação, assinatura) vem com a Central de Livros Digitais.</p></div>
              <div className="card-body flush table-wrap" tabIndex={0}>
                {b.lines.length ? (
                  <table className="table"><thead><tr><th>Data</th><th>Nº / Protocolo</th><th>Histórico</th><th className="num">Depósito</th><th className="num">Conversão</th><th className="num">Repasses e destinações</th><th className="num">Restituição</th><th className="num">Estorno</th><th className="num">Saldo do protocolo</th></tr></thead>
                    <tbody>{b.lines.map((l, i) => (
                      <tr key={i}><td className="small nowrap">{fmtDate(l.date)}</td><td className="small">{l.number}<div className="muted">{l.specialty} · {l.protocol}</div></td><td className="small">{l.history}</td>
                        <td className="num">{cell(l.received)}</td><td className="num">{cell(l.converted)}</td><td className="num">{cell(l.passed)}</td><td className="num">{cell(l.refunded)}</td><td className="num">{cell(l.reversed)}</td><td className="num">{formatCents(l.balanceAfter)}</td></tr>
                    ))}
                    <tr><td colSpan={3}><strong>Totais do mês</strong></td><td className="num"><strong>{cell(b.totals.received)}</strong></td><td className="num"><strong>{cell(b.totals.converted)}</strong></td>
                      <td className="num"><strong>{cell(b.totals.passed)}</strong></td><td className="num"><strong>{cell(b.totals.refunded)}</strong></td><td className="num"><strong>{cell(b.totals.reversed)}</strong></td><td /></tr></tbody></table>
                ) : <Empty>Nenhum lançamento no mês.</Empty>}
              </div></div>
          </div>
        );
      })() : null}

      {tab === 'relatorios' ? await (async () => {
        const s = await prepaidSummary(ctx);
        const List = ({ title, rows }: { title: string; rows: typeof s.pending }) => (
          <div className="card"><div className="card-head"><h2>{title}</h2><p>{rows.length} protocolo(s)</p></div>
            <div className="card-body flush table-wrap" tabIndex={0}>{rows.length ? (
              <table className="table"><thead><tr><th>Nº / Protocolo</th><th>Encerrado</th><th>Restituir até</th><th className="num">Saldo</th><th>Dados bancários</th></tr></thead>
                <tbody>{rows.map((d) => <tr key={d.id}><td><Link href={`/deposito-previo/${d.id}`}>{d.number}</Link><div className="small muted">{d.specialty} · {d.protocol} · {d.interested_name}</div></td>
                  <td className="small">{d.protocol_closed_on ? fmtDate(d.protocol_closed_on) : '—'}</td><td className="small">{d.refund_due_on ? fmtDate(d.refund_due_on) : '—'}</td>
                  <td className="num">{money(d.balance)}</td><td>{d.has_bank ? <span className="tag tag-ok">Informados</span> : <span className="tag tag-warn">Faltam</span>}</td></tr>)}</tbody></table>
            ) : <Empty>Nenhum.</Empty>}</div></div>
        );
        return (
          <div className="stack">
            <div className="grid grid-4">
              <Stat label="Depósitos com saldo" value={formatCents(s.withBalance.cents)} hint={`${s.withBalance.count} protocolo(s)`} />
              <Stat label="Restituições pendentes" value={String(s.pending.length)} />
              <Stat label="Restituições vencidas" value={String(s.overdue.length)} tone={s.overdue.length ? 'neg' : undefined} />
              <Stat label="Saldos com mais de 90 dias" value={formatCents(s.aging.at(-1)!.cents)} hint={`${s.aging.at(-1)!.count} protocolo(s)`} />
            </div>
            <div className="grid grid-2">
              <div className="card"><div className="card-head"><h2>Envelhecimento dos saldos</h2><p>Dias desde o recebimento</p></div>
                <div className="card-body flush"><table className="table"><tbody>{s.aging.map((x) => <tr key={x.label}><td>{x.label}</td><td className="num">{x.count}</td><td className="num">{formatCents(x.cents)}</td></tr>)}</tbody></table></div></div>
              <div className="card"><div className="card-head"><h2>Saldos por especialidade</h2></div>
                <div className="card-body flush"><table className="table"><tbody>{s.bySpecialty.map((x) => <tr key={x.specialty}><td>{SPECIALTIES[x.specialty]}</td><td className="num">{x.count}</td><td className="num">{formatCents(x.cents)}</td></tr>)}</tbody></table></div></div>
            </div>
            <List title="Restituições vencidas (prazo de 60 dias ultrapassado)" rows={s.overdue} />
            <List title="Restituições pendentes (protocolo encerrado, saldo a devolver)" rows={s.pending} />
            <p className="small muted">Protocolos vigentes (relatório para transmissão de acervo, art. 256-B, § 4º): aba Depósitos, situação "Em andamento".</p>
          </div>
        );
      })() : null}
    </div>
  );
}

export default withGuard(DepositoPrevioPage);
