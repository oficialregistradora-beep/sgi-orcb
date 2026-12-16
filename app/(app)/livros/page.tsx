import Link from 'next/link';
import { requirePageCtx } from '@/server/web/session.ts';
import { bookAccess, booksReconciliation, closingChecklist, getInstitution, monthOverview, VISITAS_OPTIONS } from '@/server/modules/books.ts';
import { todayLocal } from '@/domain/time.ts';
import { formatCents } from '@/domain/money.ts';
import { fmtDate, fmtDateTime } from '@/ui/format.ts';
import { PageHead, Stat } from '@/ui/Stat.tsx';
import { ActionForm } from '@/ui/ActionForm.tsx';
import { bookOpAction, institutionAction, visitasAction } from '../../actions/books.ts';
import { withGuard } from '@/server/web/guard.ts';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Central de Livros' };

const STATUS: Record<string, [string, string]> = {
  AGUARDANDO_ASSINATURA: ['Aguardando assinatura', 'tag tag-warn'], ASSINADO: ['Assinado', 'tag tag-ok'], APRESENTADO: ['Apresentado', 'tag tag-ok'],
  VISADO: ['Visado', 'tag tag-ok'], COM_APONTAMENTOS: ['Com apontamentos', 'tag tag-danger'], SUBSTITUIDO: ['Substituído', 'tag'],
};

function previousMonth(): string {
  const [y, m] = todayLocal().split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

async function LivrosPage({ searchParams }: { searchParams: Promise<{ aba?: string; mes?: string }> }) {
  const ctx = await requirePageCtx();
  const sp = await searchParams;
  const a = bookAccess(ctx);
  if (!a.ver) return <div className="stack"><PageHead title="Central de Livros" /><div className="alert alert-warn">Sem acesso aos livros. Fale com a Oficial.</div></div>;
  const tab = sp.aba === 'identificacao' || sp.aba === 'fechamento' || sp.aba === 'conciliacao' ? sp.aba : 'livros';
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.mes ?? '') ? sp.mes! : previousMonth();

  return (
    <div className="stack">
      <PageHead title="Central de Livros" subtitle="Livros financeiros do mês em PDF, gerados a partir dos lançamentos gravados. Preliminar para conferência; definitivo guardado com hash, assinado fora do SGI com certificado ICP-Brasil e importado de volta." />
      <nav className="tabs">
        <Link href={`/livros?mes=${month}`} aria-current={tab === 'livros' ? 'page' : undefined}>Livros do mês</Link>
        <Link href={`/livros?aba=fechamento&mes=${month}`} aria-current={tab === 'fechamento' ? 'page' : undefined}>Fechamento do mês</Link>
        <Link href={`/livros?aba=conciliacao&mes=${month}`} aria-current={tab === 'conciliacao' ? 'page' : undefined}>LDARD × Livro Caixa</Link>
        <Link href={`/livros?aba=identificacao&mes=${month}`} aria-current={tab === 'identificacao' ? 'page' : undefined}>Identificação da serventia</Link>
      </nav>

      {tab === 'conciliacao' ? await (async () => {
        const r = await booksReconciliation(ctx, month);
        const diffCount = r.rows.filter((x) => x.reason).length;
        return (
          <div className="stack">
            <form className="row" method="get" action="/livros"><input type="hidden" name="aba" value="conciliacao" />
              <label htmlFor="cc-m" className="small">Mês</label>
              <input id="cc-m" name="mes" type="month" className="input" defaultValue={month} max={todayLocal().slice(0, 7)} />
              <button type="submit" className="btn">Abrir</button>
              <a className="btn" href={`/api/v1/livros/conciliacao?mes=${month}`}>Baixar CSV</a></form>
            <div className="grid grid-3">
              <Stat label="Despesas no LDARD" value={formatCents(r.totals.ldard)} />
              <Stat label="Despesas no Livro Caixa" value={formatCents(r.totals.livroCaixa)} />
              <Stat label="Diferença" value={formatCents(r.totals.diff)} hint={r.unflagged ? `${r.unflagged} despesa(s) com diferença sem a marca de tratamento fiscal distinto` : undefined} tone={r.unflagged ? 'warn' : undefined} />
            </div>
            <div className="card"><div className="card-head"><h2>Despesas pagas do mês</h2>
              <p>{r.rows.length} despesa(s) paga(s), {diffCount} com valor diferente nos dois livros (destacadas). Quando os dados do Diário são usados para fins tributários, a despesa com tratamento fiscal distinto deve ser identificada (CNN, art. 193-A, § 2º). Marque na despesa (Financeiro → despesa → Tratamento fiscal).</p></div>
              <div className="card-body flush table-wrap" tabIndex={0}>
                {r.rows.length ? <table className="table"><thead><tr><th>Pagamento</th><th>Despesa</th><th className="num">LDARD</th><th className="num">Livro Caixa</th><th>Motivo</th><th>Marcada</th></tr></thead>
                  <tbody>{r.rows.map((x) => (
                    <tr key={x.expense_id} data-diff={x.reason ? '1' : undefined} style={x.reason ? { background: 'var(--warn-soft)' } : undefined}><td className="small nowrap">{fmtDate(x.paid_on)}</td><td><Link href={`/financeiro/despesas/${x.expense_id}`}>{x.history}</Link><div className="small muted">{x.category}</div></td>
                      <td className="num">{formatCents(x.ldard)}</td><td className="num">{formatCents(x.livroCaixa)}</td><td className="small">{x.reason || (x.ldard || x.livroCaixa ? 'Igual nos dois livros' : 'Fora dos dois livros')}</td>
                      <td>{!x.reason && !x.differs ? <span className="muted">—</span> : x.differs ? <span className="tag tag-ok" title={x.note ?? ''}>Sim</span> : <span className="tag tag-warn">Não</span>}</td></tr>
                  ))}</tbody></table> : <p className="small muted" style={{ padding: 16 }}>Nenhuma despesa paga neste mês.</p>}
              </div></div>
          </div>
        );
      })() : tab === 'fechamento' ? await (async () => {
        const items = await closingChecklist(ctx, month);
        const ok = items.filter((i) => i.ok).length;
        return (
          <div className="stack">
            <form className="row" method="get" action="/livros"><input type="hidden" name="aba" value="fechamento" />
              <label htmlFor="fc-m" className="small">Mês</label>
              <input id="fc-m" name="mes" type="month" className="input" defaultValue={month} max={todayLocal().slice(0, 7)} />
              <button type="submit" className="btn">Abrir</button></form>
            <div className="card"><div className="card-head"><h2>Fechamento de {month.split('-').reverse().join('/')}</h2>
              <p>{ok} de {items.length} item(ns) em ordem. Conferência calculada a partir dos lançamentos; nada é marcado à mão.</p></div>
              <div className="card-body flush table-wrap" tabIndex={0}>
                <table className="table"><thead><tr><th>Item</th><th>Situação</th><th>Detalhe</th></tr></thead>
                  <tbody>{items.map((i) => (
                    <tr key={i.key} data-item={i.key}><td><Link href={i.href}>{i.label}</Link></td>
                      <td>{i.ok ? <span className="tag tag-ok">Em ordem</span> : <span className="tag tag-warn">Pendente</span>}</td><td className="small">{i.detail}</td></tr>
                  ))}</tbody></table>
              </div></div>
          </div>
        );
      })() : tab === 'identificacao' ? await (async () => {
        const inst = await getInstitution();
        return (
          <div className="card"><div className="card-head"><h2>Identificação nos livros</h2><p>Aparece no cabeçalho de todas as páginas e nos termos de abertura e encerramento. {ctx.principal.isOwner ? '' : 'Somente a Oficial altera.'}</p></div>
            <div className="card-body">
              {ctx.principal.isOwner ? (
                <ActionForm action={institutionAction} submitLabel="Salvar identificação">
                  <div className="form-grid">
                    <div className="field"><label htmlFor="in-n">Nome oficial da serventia</label><input id="in-n" name="nome" className="input" required maxLength={200} defaultValue={inst.nome} /></div>
                    <div className="field"><label htmlFor="in-c">CNS</label><input id="in-c" name="cns" className="input" required placeholder="00.000-0" maxLength={10} defaultValue={inst.cns} /></div>
                    <div className="field"><label htmlFor="in-co">Comarca</label><input id="in-co" name="comarca" className="input" required maxLength={100} defaultValue={inst.comarca} /></div>
                    <div className="field"><label htmlFor="in-m">Município/UF</label><input id="in-m" name="municipio" className="input" required maxLength={100} defaultValue={inst.municipio} /></div>
                    <div className="field"><label htmlFor="in-t">Titular (quem assina)</label><input id="in-t" name="titular" className="input" required maxLength={200} defaultValue={inst.titular} /></div>
                    <div className="field"><label htmlFor="in-g">Cargo</label><input id="in-g" name="cargo" className="input" required maxLength={100} defaultValue={inst.cargo} /></div>
                  </div>
                </ActionForm>
              ) : (
                <dl className="small"><dt>Serventia</dt><dd>{inst.nome || '—'}</dd><dt>CNS</dt><dd>{inst.cns || '—'}</dd><dt>Comarca</dt><dd>{inst.comarca || '—'}</dd>
                  <dt>Município</dt><dd>{inst.municipio || '—'}</dd><dt>Titular</dt><dd>{inst.titular || '—'} ({inst.cargo})</dd></dl>
              )}
            </div></div>
        );
      })() : await (async () => {
        const o = await monthOverview(ctx, month);
        const done = o.rows.filter((r) => r.current && r.current.status !== 'AGUARDANDO_ASSINATURA').length;
        const generated = o.rows.filter((r) => r.current).length;
        return (
          <div className="stack">
            <form className="row" method="get" action="/livros">
              <label htmlFor="lv-m" className="small">Mês</label>
              <input id="lv-m" name="mes" type="month" className="input" defaultValue={month} max={todayLocal().slice(0, 7)} />
              <button type="submit" className="btn">Abrir</button>
              {generated ? <a className="btn" href={`/api/v1/livros/zip?mes=${month}`}>Baixar ZIP do mês</a> : null}
            </form>
            <div className="grid grid-4">
              <Stat label="Livros" value={o.rows.length} />
              <Stat label="Definitivos gerados" value={generated} />
              <Stat label="Assinados" value={done} tone={done === generated && generated ? 'pos' : undefined} />
              <Stat label="Prazo (assinatura)" value={fmtDate(o.deadline)} hint="geração e assinatura até o 5º dia útil do mês seguinte (CNFE-SC, art. 253)" tone={o.overdue ? 'neg' : undefined} />
            </div>
            {o.overdue ? <div className="alert alert-danger" role="alert"><strong>Prazo vencido em {fmtDate(o.deadline)}</strong> (5º dia útil, CNFE-SC, art. 253). Ainda sem definitivo assinado: {o.pendingSign.join('; ')}.</div> : null}
            {!o.institution.cns ? <div className="alert alert-warn">Preencha a <Link href={`/livros?aba=identificacao&mes=${month}`}>identificação da serventia</Link> (nome, CNS, comarca, titular) antes de gerar os livros definitivos.</div> : null}
            <div className="alert">O SGI não guarda certificado nem chave. Baixe o PDF definitivo, assine com o certificado ICP-Brasil (A1 ou A3) no assinador de sua preferência,
              confira no verificador oficial (validar.iti.gov.br) e importe o arquivo assinado. O SGI confere que o assinado preserva o PDF original.</div>
            {o.rows.map((r) => {
              const key = `${r.type}-${r.specialty ?? 'C'}`;
              const pre = `/api/v1/livros/preliminar?tipo=${r.type}&mes=${month}${r.specialty ? `&esp=${r.specialty}` : ''}`;
              const c = r.current;
              const ext = r.external;
              return (
                <div className="card" key={key} data-book={key}>
                  <div className="card-head"><h2>{r.title}</h2><p>{r.type === 'DEPOSITO_PREVIO' ? 'Livro único (todas as especialidades)' : r.scope} · {r.entries} lançamento(s){ext ? <> · <span className="tag tag-ok">Livro do Asgard anexado</span></> : c ? <> · <span className={STATUS[c.status]![1]}>{STATUS[c.status]![0]}</span></> : r.managementOnly ? <> · <span className="tag">Relatório gerencial</span></> : <> · <span className="tag">Sem definitivo</span></>}</p></div>
                  <div className="card-body stack">
                    {r.managementOnly ? <p className="small muted">Relatório gerencial: não foi localizada norma que o exija. Não substitui o Livro Diário Auxiliar.</p> : null}
                    {r.type === 'DEPOSITO_PREVIO' ? (
                      <div className="stack">
                        <p className="small muted">O livro usado é o impresso pelo Asgard, que já discrimina as especialidades. Anexe o PDF do mês; com ele anexado, o SGI não gera outro definitivo deste livro.</p>
                        {ext ? <div className="small">Anexado: <a href={`/api/v1/livros/anexo/${ext.id}`}>{ext.filename}</a> · enviado em {fmtDate(ext.sent_on)} · anexado em {fmtDateTime(ext.attached_at)} por {ext.who} · SHA-256 {ext.sha256.slice(0, 16)}…{ext.notes ? ` · ${ext.notes}` : ''}</div> : null}
                        {a.gerar && !c ? (
                          <details className="disclosure"><summary><a>{ext ? 'Substituir o livro do Asgard anexado' : 'Anexar o livro do Asgard (PDF)'}</a></summary>
                            <ActionForm action={bookOpAction} submitLabel="Anexar livro do Asgard">
                              <input type="hidden" name="op" value="anexo" /><input type="hidden" name="type" value={r.type} /><input type="hidden" name="period" value={month} />
                              <div className="form-grid">
                                <div className="field"><label htmlFor={`ax-${key}`}>PDF do livro (Asgard)</label><input id={`ax-${key}`} name="file" type="file" accept="application/pdf,.pdf" className="input" required /></div>
                                <div className="field"><label htmlFor={`as-${key}`}>Data de envio</label><input id={`as-${key}`} name="sentOn" type="date" className="input" required defaultValue={todayLocal()} max={todayLocal()} /></div>
                                <div className="field"><label htmlFor={`an-${key}`}>Observações</label><input id={`an-${key}`} name="notes" className="input" maxLength={500} /></div>
                                {ext ? <div className="field"><label htmlFor={`ar-${key}`}>Motivo da substituição</label><input id={`ar-${key}`} name="replaceReason" className="input" required minLength={5} maxLength={500} /></div> : null}
                              </div>
                            </ActionForm>
                          </details>
                        ) : null}
                      </div>
                    ) : null}
                    {r.issues.length ? <ul className="small">{r.issues.map((i, n) => <li key={n} >{i.level === 'BLOQUEIO' ? <span className="tag tag-danger">Pendência impeditiva</span> : <span className="tag tag-warn">Alerta</span>} {i.message}</li>)}</ul> : null}
                    <div className="row">
                      <a className="btn" href={pre} target="_blank" rel="noopener">PDF preliminar</a>
                      {c ? <>
                        <a className="btn" href={`/api/v1/livros/${c.id}`}>Baixar definitivo (V{String(c.version).padStart(2, '0')})</a>
                        {c.signed_filename ? <a className="btn" href={`/api/v1/livros/${c.id}?assinado=1`}>Baixar assinado</a> : null}
                      </> : null}
                    </div>
                    {c ? (
                      <div className="small muted">{c.filename} · {c.pages} página(s) · gerado em {fmtDateTime(c.generated_at)} por {c.generated_by_name} · SHA-256 do PDF {c.pdf_sha256.slice(0, 16)}…
                        {c.signed_imported_at ? <> · assinado importado em {fmtDateTime(c.signed_imported_at)}{c.signed_by_name ? ` (signatário: ${c.signed_by_name})` : ''}{c.signature_check ? ` · verificação: ${c.signature_check}` : ''}</> : null}
                        {c.presented_on ? <> · apresentado em {fmtDate(c.presented_on)}{c.presented_ref ? ` (${c.presented_ref})` : ''}</> : null}
                        {c.rectify_reason ? <> · retificação: {c.rectify_reason}</> : null}</div>
                    ) : null}
                    {!c && !ext && a.gerar && !r.blocked ? (
                      <ActionForm action={bookOpAction} submitLabel="Gerar PDF definitivo" confirm="Gerar o PDF definitivo? Ele fica guardado e não pode ser alterado (só retificado, com nova versão).">
                        <input type="hidden" name="op" value="gerar" /><input type="hidden" name="type" value={r.type} /><input type="hidden" name="period" value={month} />
                        {r.specialty ? <input type="hidden" name="specialty" value={r.specialty} /> : null}
                        <div className="field"><label htmlFor={`bn-${key}`}>Número do livro (opcional)</label><input id={`bn-${key}`} name="bookNumber" className="input" maxLength={40} /></div>
                      </ActionForm>
                    ) : null}
                    {!c && !ext && !r.managementOnly && a.gerar ? (
                      <div className="row"><button type="button" className="btn" disabled aria-describedby={`sd-${key}`}>Importar PDF assinado</button>
                        <span id={`sd-${key}`} className="small muted">Disponível depois de gerar o PDF definitivo{r.blocked ? ' (há pendência impeditiva acima)' : ''}.</span></div>
                    ) : null}
                    {c && a.gerar && !c.signed_filename ? (
                      <details className="disclosure"><summary><a>Importar PDF assinado</a></summary>
                        <ActionForm action={bookOpAction} submitLabel="Importar assinado">
                          <input type="hidden" name="op" value="assinado" /><input type="hidden" name="id" value={c.id} />
                          <div className="form-grid">
                            <div className="field"><label htmlFor={`sf-${key}`}>PDF assinado</label><input id={`sf-${key}`} name="file" type="file" accept="application/pdf,.pdf" className="input" required /></div>
                            <div className="field"><label htmlFor={`ss-${key}`}>Signatário (conforme o verificador)</label><input id={`ss-${key}`} name="signer" className="input" maxLength={200} /></div>
                            <div className="field"><label htmlFor={`sc-${key}`}>Resultado da verificação</label><input id={`sc-${key}`} name="check" className="input" maxLength={200} placeholder="Ex.: válida no validar.iti.gov.br em dd/mm/aaaa" /></div>
                          </div>
                        </ActionForm>
                      </details>
                    ) : null}
                    {c && a.gerar && c.signed_filename ? (
                      <details className="disclosure"><summary><a>Registrar apresentação / análise</a></summary>
                        <ActionForm action={bookOpAction} submitLabel="Registrar">
                          <input type="hidden" name="op" value="apresentacao" /><input type="hidden" name="id" value={c.id} />
                          <div className="form-grid">
                            <div className="field"><label htmlFor={`ps-${key}`}>Situação</label><select id={`ps-${key}`} name="status" className="input" defaultValue="APRESENTADO">
                              <option value="APRESENTADO">Apresentado</option><option value="VISADO">Visado</option><option value="COM_APONTAMENTOS">Com apontamentos</option></select></div>
                            <div className="field"><label htmlFor={`pd-${key}`}>Data</label><input id={`pd-${key}`} name="date" type="date" className="input" required defaultValue={todayLocal()} /></div>
                            <div className="field"><label htmlFor={`pr-${key}`}>Referência (procedimento/envio)</label><input id={`pr-${key}`} name="ref" className="input" maxLength={120} /></div>
                            <div className="field"><label htmlFor={`pn-${key}`}>Observações</label><input id={`pn-${key}`} name="notes" className="input" maxLength={500} /></div>
                          </div>
                        </ActionForm>
                      </details>
                    ) : null}
                    {c && a.retificar ? (
                      <details className="disclosure"><summary><a>Retificar</a></summary>
                        <p className="small muted">Gera nova versão a partir dos lançamentos atuais. A versão anterior continua guardada, marcada como substituída.</p>
                        <ActionForm action={bookOpAction} submitLabel="Gerar retificação" confirm="Gerar nova versão deste livro?">
                          <input type="hidden" name="op" value="retificar" /><input type="hidden" name="id" value={c.id} />
                          <div className="field"><label htmlFor={`rr-${key}`}>Motivo da retificação</label><input id={`rr-${key}`} name="reason" className="input" required minLength={5} maxLength={500} /></div>
                        </ActionForm>
                      </details>
                    ) : null}
                    {r.previous.length ? (
                      <div className="small muted">Versões substituídas: {r.previous.map((p) => <span key={p.id}> <a href={`/api/v1/livros/${p.id}`}>V{String(p.version).padStart(2, '0')}</a>{p.signed_filename ? <> (<a href={`/api/v1/livros/${p.id}?assinado=1`}>assinada</a>)</> : null}</span>)}</div>
                    ) : null}
                  </div>
                </div>
              );
            })}
            <div className="card" data-book="VISITAS"><div className="card-head"><h2>Livro de Visitas e Correições</h2><p>Só a indicação de situação: a escrituração é dispensada quando os eventos constam no SCI ou em outro sistema da Corregedoria (CNFE-SC, art. 242, § 1º).</p></div>
              <div className="card-body stack">
                <div className="small">Situação: <strong>{o.visitas && o.visitas in VISITAS_OPTIONS ? VISITAS_OPTIONS[o.visitas as keyof typeof VISITAS_OPTIONS] : 'Não informada'}</strong></div>
                {ctx.principal.isOwner ? (
                  <ActionForm action={visitasAction} submitLabel="Salvar situação" inline>
                    <select name="value" className="input" aria-label="Situação do Livro de Visitas e Correições" defaultValue={o.visitas || ''} required>
                      <option value="" disabled>Selecione…</option>
                      {(Object.keys(VISITAS_OPTIONS) as (keyof typeof VISITAS_OPTIONS)[]).map((k) => <option key={k} value={k}>{VISITAS_OPTIONS[k]}</option>)}</select>
                  </ActionForm>
                ) : null}
              </div></div>
            {o.oldPerSpecialty.length ? (
              <div className="small muted">Livros por especialidade gerados antes do livro único (guardados): {o.oldPerSpecialty.map((b) => <span key={b.id}> <a href={`/api/v1/livros/${b.id}`}>{b.filename}</a></span>)}</div>
            ) : null}
          </div>
        );
      })()}
    </div>
  );
}

export default withGuard(LivrosPage);
