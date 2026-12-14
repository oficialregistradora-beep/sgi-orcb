import type { Ctx } from '@/server/context.ts';
import { getTemplate, listDefaults, previewMonth } from '@/server/modules/asgard.ts';
import { formatCents, toCents } from '@/domain/money.ts';
import { fmtDate, fmtDateTime } from '@/ui/format.ts';
import { Empty } from '@/ui/Stat.tsx';
import { ActionForm } from '@/ui/ActionForm.tsx';
import { asgardAction } from '../../actions/asgard.ts';
import { asgardExportAction } from '../../actions/financePlan.ts';

const SOURCE: Record<string, string> = { DESPESA: 'desta despesa', FORNECEDOR: 'do fornecedor', CATEGORIA: 'da categoria' };

/** Financeiro → Relatórios → Gerar relatório XLS Asgard. */
export async function AsgardReport({ ctx, month, canConfigure }: { ctx: Ctx; month: string; canConfigure: boolean }) {
  const [tpl, pv, defaults] = await Promise.all([getTemplate(), previewMonth(ctx, month), listDefaults(ctx)]);
  const rows = pv.rows;
  const types = tpl?.types ?? [];
  const missing = pv.unrecognized.length;
  const total = pv.totals.all;
  const excluded = new Map(pv.excluded.map((r) => [r.expense_id, r.reason]));
  const dupes = new Set(pv.duplicates.map((r) => r.expense_id));
  const TypeSelect = ({ name, value, label, empty }: { name: string; value: string | null; label: string; empty: string }) => (
    <select name={name} className="input" defaultValue={value ?? ''} aria-label={label}>
      <option value="">{empty}</option>
      {types.map((t) => <option key={t} value={t}>{t.trim()}</option>)}
    </select>
  );

  return (
    <div className="stack">
      <div className="card">
        <div className="card-head"><div><h2>Modelo do Asgard</h2>
          <p>{tpl ? <>Em uso: <strong>{tpl.filename}</strong> · {types.length} tipos · enviado por {tpl.uploaded_by_name} em {fmtDateTime(tpl.uploaded_at)}</> : 'Nenhum modelo enviado ainda.'}</p></div></div>
        {canConfigure ? (
          <div className="card-body">
            <ActionForm action={asgardAction} submitLabel={tpl ? 'Substituir modelo' : 'Enviar modelo'}>
              <input type="hidden" name="op" value="modelo" />
              <div className="field"><label htmlFor="as-f">Planilha modelo exportada do Asgard (.xls ou .xlsx)</label><input id="as-f" name="file" type="file" accept=".xls,.xlsx" className="input" required /></div>
              <span className="hint">A lista de tipos é lida do próprio modelo. Se os tipos mudarem no Asgard, exporte e envie o modelo de novo.</span>
            </ActionForm>
          </div>
        ) : null}
      </div>

      {tpl ? (
        <>
          <form className="row" method="get" action="/financeiro">
            <input type="hidden" name="aba" value="relatorios" /><input type="hidden" name="sub" value="asgard" />
            <label className="small">Mês de referência (pagamentos) <input name="mes" type="month" className="input" defaultValue={month} /></label>
            <button type="submit" className="btn">Atualizar</button>
            <a className="btn" href={`/api/v1/financeiro/asgard?gerencial=${month}`}>Tabela gerencial (CSV)</a>
          </form>

          <div className="card">
            <div className="card-head"><div><h2>Prévia da planilha de despesas — Asgard</h2><p>Só entram as rubricas do Livro de Receita e Despesa. A planilha segue exatamente o modelo (6 colunas, sem colunas gerenciais).</p></div></div>
            <div className="card-body stack">
              <div className="grid grid-4">
                <div className="small"><strong>{rows.length}</strong> pagamento(s) no mês · {formatCents(total)}</div>
                <div className="small"><strong>{pv.eligible.length}</strong> elegível(is) · {formatCents(pv.totals.eligible)}</div>
                <div className="small"><strong>{pv.excluded.length}</strong> fora do livro (repasses, retenções, devoluções, movimentações) · {formatCents(pv.totals.excluded)}</div>
                <div className="small"><strong>{missing}</strong> sem tipo do Asgard</div>
              </div>
              <ul className="small" style={{ margin: 0 }}>
                {pv.missingDocs.length ? <li>{pv.missingDocs.length} sem nº de documento fiscal (pode ser exportado; confira a comprovação).</li> : null}
                {pv.duplicates.length ? <li className="neg">{pv.duplicates.length} possível(is) duplicidade(s): mesma data, valor e fornecedor, ou mesmo documento fiscal.</li> : null}
                {pv.pendingReview.length ? <li>{pv.pendingReview.length} em rubrica com validação jurídica e tributária pendente.</li> : null}
                {pv.legacy.length ? <li>{pv.legacy.length} em categoria antiga (legado) — reclassifique na despesa para conferir os livros.</li> : null}
                {pv.previous.length ? <li>Este mês já foi exportado {pv.previous.length} vez(es): nova geração exige justificativa.</li> : null}
              </ul>
              {pv.eligible.length && !missing ? (
                <ActionForm action={asgardExportAction} submitLabel={pv.previous.length ? 'Reexportar planilha' : 'GERAR PLANILHA DE DESPESAS — ASGARD'} submitClass="btn btn-primary">
                  <input type="hidden" name="op" value="gerar" /><input type="hidden" name="mes" value={month} />
                  {pv.previous.length ? <input name="reason" className="input" required minLength={5} placeholder="Justificativa da reexportação" aria-label="Justificativa da reexportação" /> : null}
                </ActionForm>
              ) : <p className="small muted">{rows.length ? (missing ? `Defina o tipo de ${missing} despesa(s) para gerar a planilha.` : 'Nenhuma despesa do Livro de Receita e Despesa neste mês.') : 'Nenhuma despesa paga neste mês.'}</p>}
            </div>
          </div>

          {pv.previous.length ? (
            <div className="card"><div className="card-head"><h2>Exportações deste mês</h2><p>Arquivo guardado com hash; registre se a importação no Asgard deu certo.</p></div>
              <div className="card-body flush table-wrap" tabIndex={0}><table className="table">
                <thead><tr><th>Gerada</th><th className="num">Linhas</th><th className="num">Total</th><th>Situação</th><th></th></tr></thead>
                <tbody>{pv.previous.map((x) => (
                  <tr key={x.id}>
                    <td className="small">{fmtDateTime(x.generated_at)} · {x.generated_by_name}{x.reexport_reason ? <div className="muted">Reexportação: {x.reexport_reason}</div> : null}<div className="muted mono">sha256 {x.sha256.slice(0, 16)}…</div></td>
                    <td className="num">{x.rows}</td><td className="num">{formatCents(toCents(x.total))}</td>
                    <td><span className={x.status === 'IMPORTADA' ? 'tag tag-ok' : x.status === 'COM_ERROS' ? 'tag tag-danger' : 'tag'}>{x.status === 'IMPORTADA' ? 'Importada' : x.status === 'COM_ERROS' ? 'Com erros' : 'Gerada'}</span>
                      <ActionForm action={asgardExportAction} submitLabel="Registrar" submitClass="btn btn-sm" inline>
                        <input type="hidden" name="op" value="situacao" /><input type="hidden" name="id" value={x.id} />
                        <select name="status" className="input" aria-label="Situação da importação"><option value="IMPORTADA">Importada no Asgard</option><option value="COM_ERROS">Com erros</option></select>
                        <input name="notes" className="input" placeholder="Erros (se houver)" aria-label="Erros da importação" style={{ width: 160 }} />
                      </ActionForm></td>
                    <td><a className="btn btn-sm" href={`/api/v1/financeiro/asgard?exportacao=${x.id}`}>Baixar</a></td>
                  </tr>
                ))}</tbody></table></div></div>
          ) : null}

          <div className="card">
            <div className="card-head"><div><h2>Despesas pagas em {month.slice(5)}/{month.slice(0, 4)}</h2>
              <p>{rows.length} pagamento(s) · {formatCents(total)} · uma linha da planilha por pagamento, na data em que foi pago</p></div></div>
            <div className="card-body flush table-wrap" tabIndex={0}>
              {rows.length ? (
                <table className="table">
                  <thead><tr><th>Data</th><th>Descrição</th><th className="num">Valor</th><th>Tipo no Asgard · Nº doc. fiscal · Nº autorização prévia</th></tr></thead>
                  <tbody>{rows.map((r) => (
                    <tr key={r.expense_id} className={excluded.has(r.expense_id) ? 'row-muted' : r.type ? undefined : 'row-warn'}>
                      <td className="small nowrap">{fmtDate(r.paid_on)}</td>
                      <td className="small">{r.description}<div className="muted">{r.supplier_name ?? '—'} · {r.category}</div>
                        {excluded.has(r.expense_id) ? <span className="tag">Fora da planilha: {excluded.get(r.expense_id)}</span> : null}
                        {dupes.has(r.expense_id) ? <span className="tag tag-danger">Possível duplicidade</span> : null}</td>
                      <td className="num">{formatCents(toCents(r.amount))}</td>
                      <td className="small">
                        <ActionForm action={asgardAction} submitLabel="Salvar" submitClass="btn btn-sm" inline>
                          <input type="hidden" name="op" value="despesa" /><input type="hidden" name="expenseId" value={r.expense_id} />
                          <TypeSelect name="asgardType" value={r.own_type} label="Tipo no Asgard" empty={r.type && r.type_source !== 'DESPESA' ? `Padrão: ${r.type.trim()}` : 'Escolha o tipo…'} />
                          <input name="fiscalDoc" className="input" defaultValue={r.fiscal_doc ?? ''} placeholder="Nº doc. fiscal" aria-label="Nº do documento fiscal" style={{ width: 130 }} />
                          <input name="priorAuth" className="input" defaultValue={r.prior_auth ?? ''} placeholder="Nº autorização" aria-label="Nº da autorização prévia" inputMode="numeric" style={{ width: 120 }} />
                        </ActionForm>
                        {r.type ? <div className="muted">Tipo {SOURCE[r.type_source!]}: {r.type.trim()}</div> : <span className="tag tag-warn">Sem tipo</span>}
                      </td>
                    </tr>
                  ))}</tbody>
                </table>
              ) : <Empty>Nenhuma despesa paga neste mês.</Empty>}
            </div>
          </div>

          {canConfigure ? (
            <div className="card">
              <div className="card-head"><div><h2>Correspondência padrão</h2>
                <p>Tipo do Asgard usado quando a despesa não tem um tipo próprio. O do fornecedor prevalece sobre o da categoria.</p></div></div>
              <div className="card-body grid grid-2">
                {([['categoria', 'Categorias', defaults.categories], ['fornecedor', 'Fornecedores', defaults.suppliers]] as const).map(([target, title, list]) => (
                  <div key={target}>
                    <h3>{title}</h3>
                    {list.length ? list.map((c) => (
                      <ActionForm key={c.id} action={asgardAction} submitLabel="Salvar" submitClass="btn btn-sm" inline>
                        <input type="hidden" name="op" value="padrao" /><input type="hidden" name="target" value={target} /><input type="hidden" name="id" value={c.id} />
                        <span className="small" style={{ minWidth: 160 }}>{c.name}</span>
                        <TypeSelect name="asgardType" value={c.asgard_type} label={`Tipo do Asgard para ${c.name}`} empty="(sem tipo)" />
                      </ActionForm>
                    )) : <Empty>Nenhum cadastro.</Empty>}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
