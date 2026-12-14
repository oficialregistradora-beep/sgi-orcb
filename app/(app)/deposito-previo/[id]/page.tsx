import Link from 'next/link';
import { requirePageCtx } from '@/server/web/session.ts';
import { getDeposit, MOVEMENT_LABEL, PAY_METHODS, SPECIALTIES, STATUS_LABEL, type MovementKind } from '@/server/modules/prepaid.ts';
import { listFinanceCategories } from '@/server/modules/finance.ts';
import { formatCents, toCents } from '@/domain/money.ts';
import { todayLocal } from '@/domain/time.ts';
import { fmtDate, fmtDateTime } from '@/ui/format.ts';
import { PageHead, Stat } from '@/ui/Stat.tsx';
import { ActionForm } from '@/ui/ActionForm.tsx';
import { depositOpAction } from '../../../actions/prepaid.ts';
import { withGuard } from '@/server/web/guard.ts';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Depósito prévio' };

const money = (v: string) => formatCents(toCents(v));
const KINDS: Exclude<MovementKind, 'ESTORNO'>[] = ['CONVERSAO', 'REPASSE', 'DILIGENCIA', 'PUBLICACAO', 'POSTAGEM', 'RESTITUICAO', 'CONSIGNACAO'];

async function DepositoPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePageCtx();
  const { id } = await params;
  const { deposit: d, movements, refundBank, access: a } = await getDeposit(ctx, id);
  const repasses = a.movimentar ? (await listFinanceCategories()).filter((c) => c.active && (c.nature === 'REPASSE_TERCEIROS' || c.nature === 'REPASSE_LEGAL')) : [];
  const Op = ({ op, label, cls, children, confirm }: { op: string; label: string; cls?: string; children: React.ReactNode; confirm?: string }) => (
    <ActionForm action={depositOpAction} submitLabel={label} submitClass={cls ?? 'btn btn-sm'} confirm={confirm}>
      <input type="hidden" name="depositId" value={d.id} /><input type="hidden" name="op" value={op} />{children}
    </ActionForm>
  );
  return (
    <div className="stack">
      <PageHead title={`${d.number} — protocolo ${d.protocol}`} subtitle={`${SPECIALTIES[d.specialty]} · ${d.interested_name}${d.interested_doc_last4 ? ` (doc. final ${d.interested_doc_last4})` : ''}`}
        actions={<Link href="/deposito-previo" className="btn btn-ghost">Voltar</Link>} />
      <div className="grid grid-4">
        <Stat label="Recebido" value={money(d.amount)} hint={`${fmtDate(d.received_on)} · ${PAY_METHODS[d.method]}${d.account ? ` · ${d.account}` : ''}`} />
        <Stat label="Saldo" value={money(d.balance)} />
        <Stat label="Situação" value={STATUS_LABEL[d.status]} tone={d.status === 'RESTITUICAO_VENCIDA' ? 'neg' : undefined} />
        <Stat label="Protocolo" value={d.protocol_closed_on ? `Encerrado em ${fmtDate(d.protocol_closed_on)}` : 'Em andamento'} hint={d.refund_due_on ? `Restituir até ${fmtDate(d.refund_due_on)}` : undefined} />
      </div>
      {d.notes ? <p className="small muted">{d.notes}</p> : null}

      <div className="card"><div className="card-head"><h2>Movimentações</h2><p>Nada se apaga: erro se corrige com estorno.</p></div>
        <div className="card-body flush table-wrap" tabIndex={0}><table className="table">
          <thead><tr><th>Data</th><th>Movimentação</th><th className="num">Valor</th><th>Registrado por</th><th></th></tr></thead>
          <tbody>{movements.map((m) => (
            <tr key={m.id} className={m.reversed || m.kind === 'ESTORNO' ? 'row-muted' : undefined}>
              <td className="small nowrap">{fmtDate(m.occurred_on)}</td>
              <td className="small">{MOVEMENT_LABEL[m.kind]}{m.category_name ? ` — ${m.category_name}` : ''}{m.description ? <div className="muted">{m.description}</div> : null}
                {m.reference ? <div className="muted">Ref.: {m.reference}</div> : null}{m.over_balance_reason ? <div className="tag tag-warn">Acima do saldo, autorizado: {m.over_balance_reason}</div> : null}
                {m.reversed ? <div className="tag">estornada</div> : null}</td>
              <td className="num">{m.kind === 'ESTORNO' ? '+' : '−'}{money(m.amount)}</td>
              <td className="small">{m.created_by_name}<div className="muted">{fmtDateTime(m.created_at)}</div></td>
              <td>{a.movimentar && m.kind !== 'ESTORNO' && !m.reversed ? (
                <details className="disclosure small"><summary><a>Estornar</a></summary>
                  <Op op="estorno" label="Estornar" cls="btn btn-sm btn-danger"><input type="hidden" name="movementId" value={m.id} /><input name="reason" className="input" required minLength={3} placeholder="Motivo" aria-label="Motivo do estorno" /></Op>
                </details>) : null}</td>
            </tr>
          ))}</tbody></table>
          {movements.length ? null : <p className="small muted" style={{ padding: 12 }}>Nenhuma movimentação ainda.</p>}
        </div></div>

      {a.movimentar && d.status !== 'BAIXADO' ? (
        <div className="card"><div className="card-head"><h2>Nova movimentação</h2><p>Conversão em emolumentos (vira receita), repasses do art. 244 (rubrica de repasse), diligências, publicação, postagem, restituição ou consignação. Não passa do saldo, salvo autorização da Oficial.</p></div>
          <div className="card-body">
            <Op op="movimento" label="Registrar" cls="btn btn-primary">
              <div className="form-grid">
                <div className="field"><label htmlFor="mv-k">Movimentação</label><select id="mv-k" name="kind" className="input" required defaultValue=""><option value="" disabled>Selecione…</option>
                  {KINDS.map((k) => <option key={k} value={k}>{MOVEMENT_LABEL[k]}</option>)}</select></div>
                <div className="field"><label htmlFor="mv-d">Data</label><input id="mv-d" name="occurredOn" type="date" className="input" required defaultValue={todayLocal()} /></div>
                <div className="field"><label htmlFor="mv-v">Valor</label><input id="mv-v" name="amount" className="input" inputMode="decimal" required placeholder="0,00" /></div>
                <div className="field"><label htmlFor="mv-c">Rubrica (só para repasse)</label><select id="mv-c" name="categoryId" className="input" defaultValue=""><option value="">—</option>
                  {repasses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
                <div className="field"><label htmlFor="mv-r">Comprovante / referência</label><input id="mv-r" name="reference" className="input" maxLength={120} placeholder="ex.: selo do ato, guia, PIX" /></div>
                <div className="field"><label htmlFor="mv-h">Histórico</label><input id="mv-h" name="description" className="input" maxLength={500} /></div>
              </div>
              {ctx.principal.isOwner ? <div className="field" style={{ marginTop: 8 }}><label htmlFor="mv-o">Justificativa, se o valor passar do saldo (somente a Oficial)</label><input id="mv-o" name="overBalanceReason" className="input" maxLength={500} /></div> : null}
            </Op>
          </div></div>
      ) : null}

      {a.movimentar ? (
        <div className="grid grid-2">
          {!d.protocol_closed_on ? (
            <div className="card"><div className="card-head"><h2>Encerrar protocolo</h2><p>Abre o prazo de restituição do saldo (60 dias).</p></div>
              <div className="card-body"><Op op="encerrar" label="Encerrar protocolo" confirm="Encerrar o protocolo e iniciar o prazo de restituição?">
                <input name="closedOn" type="date" className="input" required defaultValue={todayLocal()} aria-label="Data do encerramento" />
                <input name="reason" className="input" placeholder="Motivo (ex.: registro concluído, desistência)" aria-label="Motivo do encerramento" style={{ marginTop: 6 }} />
              </Op></div></div>
          ) : null}
          <div className="card"><div className="card-head"><h2>Dados para restituição</h2><p>{refundBank ? 'Informados (cifrados).' : 'Ainda não informados.'}</p></div>
            <div className="card-body">{refundBank ? <p className="small">{refundBank}</p> : null}
              <Op op="banco" label={refundBank ? 'Atualizar' : 'Salvar'}><input name="refundBank" className="input" required minLength={5} maxLength={300} placeholder="Banco, agência, conta e titular, ou chave PIX" aria-label="Dados bancários para restituição" /></Op>
            </div></div>
        </div>
      ) : null}
    </div>
  );
}

export default withGuard(DepositoPage);
