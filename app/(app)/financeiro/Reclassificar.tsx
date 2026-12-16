import Link from 'next/link';
import type { Ctx } from '@/server/context.ts';
import { canEditPlan } from '@/server/modules/financePlan.ts';
import { listReclassifiable } from '@/server/modules/reclassify.ts';
import { listFinanceCategories } from '@/server/modules/finance.ts';
import { formatCents, toCents } from '@/domain/money.ts';
import { fmtDate, label } from '@/ui/format.ts';
import { Empty } from '@/ui/Stat.tsx';
import { ActionForm } from '@/ui/ActionForm.tsx';
import { CategorySelect } from '@/ui/CategorySelect.tsx';
import { reclassifyAction } from '../../actions/reclassify.ts';

/**
 * Financeiro → Plano de contas → Reclassificar despesas (ordem corretiva, ajuste 3). Uma a uma ou em lote, só para
 * rubricas já existentes no plano. O pagamento gravado não muda; cada reclassificação fica registrada (de → para) e auditada.
 */
export async function Reclassificar({ ctx, sp }: { ctx: Ctx; sp: { mes?: string; q?: string; todas?: string } }) {
  const all = sp.todas === '1';
  const rows = await listReclassifiable(ctx, { onlyLegacy: !all, month: sp.mes, q: sp.q });
  const cats = (await listFinanceCategories()).filter((c) => c.active && !c.legacy);
  const edit = canEditPlan(ctx);
  return (
    <div className="stack">
      <div className="alert alert-info small"><div>
        Despesas em <strong>categoria antiga</strong> entram no Livro Diário Auxiliar sem a classificação do plano e <strong>não entram no Livro Caixa</strong>.
        Escolha as despesas, a rubrica do plano e o motivo. Canceladas e rejeitadas não aparecem (não entram nos livros). O pagamento registrado não é alterado:
        a reclassificação fica registrada na despesa e na Auditoria, com a rubrica anterior e a nova.
      </div></div>
      <form className="row" method="get" action="/financeiro">
        <input type="hidden" name="aba" value="plano" /><input type="hidden" name="sub" value="reclassificar" />
        <label htmlFor="rc-m" className="small">Mês (competência ou pagamento)</label>
        <input id="rc-m" name="mes" type="month" className="input" defaultValue={sp.mes ?? ''} />
        <input name="q" className="input" placeholder="Descrição ou fornecedor" aria-label="Buscar despesa" defaultValue={sp.q ?? ''} />
        <label className="check"><input type="checkbox" name="todas" value="1" defaultChecked={all} /> Incluir as já classificadas no plano</label>
        <button type="submit" className="btn">Filtrar</button>
      </form>
      <div className="card">
        <div className="card-head"><div><h2>Despesas {all ? '' : 'em categoria antiga'}</h2><p>{rows.length} despesa(s){rows.length === 500 ? ' (primeiras 500; use os filtros)' : ''}</p></div></div>
        <div className="card-body">
          {rows.length ? (
            edit ? (
              <ActionForm action={reclassifyAction} submitLabel="Reclassificar as selecionadas" confirm="Reclassificar as despesas selecionadas para a rubrica escolhida?">
                <div className="form-grid">
                  <CategorySelect id="rc-cat" categories={cats} label="Nova rubrica (plano de contas)" />
                  <div className="field"><label htmlFor="rc-reason">Motivo</label>
                    <input id="rc-reason" name="reason" className="input" required minLength={5} maxLength={500} defaultValue="Reclassificação da categoria antiga para o plano de contas" /></div>
                </div>
                <div className="table-wrap" tabIndex={0} style={{ marginTop: 12 }}>
                  <table className="table"><thead><tr><th><span className="sr-only">Selecionar</span></th><th>Despesa</th><th>Situação</th><th>Pagamento</th><th className="num">Valor</th><th>Rubrica atual</th></tr></thead>
                    <tbody>{rows.map((r) => (
                      <tr key={r.id} data-expense={r.id}>
                        <td><input type="checkbox" name="expenseId" value={r.id} aria-label={`Selecionar ${r.description}`} /></td>
                        <td><Link href={`/financeiro/despesas/${r.id}`}>{r.description}</Link>{r.supplier ? <div className="small muted">{r.supplier}</div> : null}</td>
                        <td className="small">{label(r.status)}</td>
                        <td className="small nowrap">{r.paid_on ? fmtDate(r.paid_on) : '—'}</td>
                        <td className="num">{formatCents(toCents(r.amount))}</td>
                        <td className="small">{r.category}{r.legacy ? <span className="tag tag-warn" style={{ marginLeft: 6 }}>antiga</span> : null}{r.reclassified ? <div className="muted">reclassificada {r.reclassified}×</div> : null}</td>
                      </tr>
                    ))}</tbody></table>
                </div>
              </ActionForm>
            ) : <p className="small muted">Você pode consultar, mas reclassificar exige a permissão do plano de contas.</p>
          ) : <Empty>Nenhuma despesa {all ? 'com esses filtros' : 'em categoria antiga'}.</Empty>}
        </div>
      </div>
    </div>
  );
}
