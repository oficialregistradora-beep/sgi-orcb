import Link from 'next/link';
import type { Ctx } from '@/server/context.ts';
import { canEditPlan, categoryHistory, CNJ_LABEL, listPlan, NATURE_LABEL, type PlanRow } from '@/server/modules/financePlan.ts';
import { getTemplate } from '@/server/modules/asgard.ts';
import { fmtDateTime } from '@/ui/format.ts';
import { Empty } from '@/ui/Stat.tsx';
import { ActionForm } from '@/ui/ActionForm.tsx';
import { planCategoryAction } from '../../actions/financePlan.ts';

const SN = ({ v }: { v: boolean }) => <span className={v ? 'tag tag-ok' : 'tag'}>{v ? 'Sim' : 'Não'}</span>;

function YesNo({ name, value, label }: { name: string; value: boolean; label: string }) {
  return (
    <div className="field"><label htmlFor={`pc-${name}`}>{label}</label>
      <select id={`pc-${name}`} name={name} className="input" defaultValue={value ? 'S' : 'N'}><option value="S">Sim</option><option value="N">Não</option></select></div>
  );
}

/** Financeiro → Plano de contas: rubricas por Categoria Pai, com dedutibilidade, livros, Categoria CNJ e natureza. */
export async function PlanoDeContas({ ctx, sp }: { ctx: Ctx; sp: { grupo?: string; pend?: string; q?: string; rubrica?: string } }) {
  const { rows, parents } = await listPlan(ctx, { parent: sp.grupo, pending: sp.pend === '1', q: sp.q, includeLegacy: sp.pend === '1' ? false : true });
  const tpl = await getTemplate();
  const edit = canEditPlan(ctx);
  const current = sp.rubrica ? rows.find((r) => r.id === sp.rubrica) ?? null : null;
  const history = current ? await categoryHistory(ctx, current.id) : [];
  const pending = rows.filter((r) => r.warnings.length).length;

  const Form = ({ r }: { r: PlanRow | null }) => (
    <ActionForm action={planCategoryAction} submitLabel={r ? 'Salvar alteração' : 'Criar rubrica'} resetOnSuccess={!r}>
      {r ? <input type="hidden" name="id" value={r.id} /> : null}
      <div className="form-grid">
        <div className="field"><label htmlFor="pc-name">Nome da categoria</label><input id="pc-name" name="name" className="input" required minLength={3} maxLength={160} defaultValue={r?.name} /></div>
        <div className="field"><label htmlFor="pc-parent">Categoria Pai</label>
          <select id="pc-parent" name="parentId" className="input" required defaultValue={r?.parent_id ?? ''}><option value="" disabled>Selecione…</option>
            {parents.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}</select></div>
        <YesNo name="active" value={r?.active ?? true} label="Registro ativo?" />
        <YesNo name="deductible" value={r?.deductible ?? false} label="Dedutível do IR?" />
        <YesNo name="inLdard" value={r?.in_ldard ?? true} label="Apresentar no Livro de Receita e Despesa?" />
        <YesNo name="inLivroCaixa" value={r?.in_livro_caixa ?? false} label="Apresentar no Livro Caixa — Carnê-Leão?" />
        <YesNo name="inDiarioResumido" value={r?.in_diario_resumido ?? true} label="Apresentar no Livro Diário Resumido?" />
        <div className="field"><label htmlFor="pc-cnj">Categoria CNJ</label>
          <select id="pc-cnj" name="cnjCategory" className="input" required defaultValue={r?.cnj_category ?? ''}><option value="" disabled>Selecione…</option>
            {Object.entries(CNJ_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        <div className="field"><label htmlFor="pc-nat">Natureza financeira</label>
          <select id="pc-nat" name="nature" className="input" required defaultValue={r?.nature ?? ''}><option value="" disabled>Selecione…</option>
            {Object.entries(NATURE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        <div className="field"><label htmlFor="pc-as">Tipo no Asgard (integração)</label>
          <select id="pc-as" name="asgardType" className="input" defaultValue={r?.asgard_type ?? ''}><option value="">(sem correspondência)</option>
            {(tpl?.types ?? []).map((t) => <option key={t} value={t}>{t}</option>)}</select></div>
        <div className="field"><label htmlFor="pc-of">Código Officer</label><input id="pc-of" name="officerCode" className="input" maxLength={60} defaultValue={r?.officer_code ?? ''} /></div>
        <div className="field"><label htmlFor="pc-vf">Início da vigência</label><input id="pc-vf" name="validFrom" type="date" className="input" defaultValue={r?.valid_from ?? ''} /></div>
        <div className="field"><label htmlFor="pc-vu">Fim da vigência</label><input id="pc-vu" name="validUntil" type="date" className="input" defaultValue={r?.valid_until ?? ''} /></div>
      </div>
      <div className="field" style={{ marginTop: 8 }}><label htmlFor="pc-lb">Fundamento normativo</label><textarea id="pc-lb" name="legalBasis" className="input" rows={2} maxLength={2000} defaultValue={r?.legal_basis ?? ''} /></div>
      <div className="field" style={{ marginTop: 8 }}><label htmlFor="pc-no">Observações</label><textarea id="pc-no" name="notes" className="input" rows={2} maxLength={2000} defaultValue={r?.notes ?? ''} /></div>
      {r?.needs_review ? <label className="check" style={{ marginTop: 8 }}><input type="checkbox" name="reviewed" /> Validação jurídica e tributária concluída (retira a pendência)</label> : null}
      {r ? <div className="field" style={{ marginTop: 8 }}><label htmlFor="pc-re">Justificativa da alteração (obrigatória)</label><input id="pc-re" name="reason" className="input" required minLength={5} maxLength={1000} /></div> : null}
    </ActionForm>
  );

  return (
    <div className="stack">
      <div className="alert alert-info small"><div>
        Dedutibilidade, presença nos livros e Categoria CNJ são critérios <strong>independentes</strong>. A configuração não autoriza dedução por si só:
        rubricas com <strong>validação pendente</strong> (classificações condicionadas convertidas em Sim) precisam de conferência jurídica e do contador.
        Mudar uma rubrica não altera pagamentos já registrados (a classificação fica congelada no pagamento).
      </div></div>
      <form className="row" method="get" action="/financeiro">
        <input type="hidden" name="aba" value="plano" />
        <select name="grupo" className="input" aria-label="Categoria Pai" defaultValue={sp.grupo ?? ''}><option value="">Todas as Categorias Pai</option>
          {parents.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}</select>
        <input name="q" className="input" placeholder="Buscar rubrica" aria-label="Buscar rubrica" defaultValue={sp.q ?? ''} />
        <label className="check"><input type="checkbox" name="pend" value="1" defaultChecked={sp.pend === '1'} /> Só com pendências</label>
        <button type="submit" className="btn">Filtrar</button>
        <a className="btn" href="/api/v1/financeiro/plano-de-contas">Exportar plano de contas (CSV)</a>
      </form>
      <div className="card">
        <div className="card-head"><div><h2>Rubricas</h2><p>{rows.length} rubrica(s) · {pending} com pendência ou alerta</p></div></div>
        <div className="card-body flush table-wrap" tabIndex={0}>
          {rows.length ? (
            <table className="table">
              <thead><tr><th>Rubrica</th><th>Dedutível IR</th><th>LRD</th><th>Livro Caixa</th><th>Diário Resumido</th><th>Categoria CNJ</th><th>Natureza</th><th></th></tr></thead>
              <tbody>{rows.map((r) => (
                <tr key={r.id} className={r.legacy ? 'row-muted' : undefined}>
                  <td>{r.name}<div className="small muted">{r.code} · {r.parent_code ? `${r.parent_code} — ${r.parent_name}` : 'Legado'}{r.active ? '' : ' · inativa'}</div>
                    {r.warnings.map((w) => <div key={w} className="small"><span className="tag tag-warn">{w}</span></div>)}</td>
                  <td><SN v={r.deductible} /></td><td><SN v={r.in_ldard} /></td><td><SN v={r.in_livro_caixa} /></td><td><SN v={r.in_diario_resumido} /></td>
                  <td className="small">{r.cnj_category ? CNJ_LABEL[r.cnj_category] : '—'}</td>
                  <td className="small">{r.nature ? NATURE_LABEL[r.nature] : '—'}</td>
                  <td><Link className="btn btn-sm" href={`/financeiro?aba=plano&rubrica=${r.id}${sp.grupo ? `&grupo=${sp.grupo}` : ''}`}>{edit ? 'Editar' : 'Ver'}</Link></td>
                </tr>
              ))}</tbody>
            </table>
          ) : <Empty>Nenhuma rubrica encontrada.</Empty>}
        </div>
      </div>
      {current ? (
        <div className="card" id="rubrica">
          <div className="card-head"><div><h2>{current.name}</h2><p>{current.code} · usada em {current.used} despesa(s){current.original_flags ? ` · classificação original ${current.original_flags}` : ''}</p></div></div>
          <div className="card-body stack">
            {edit ? <Form r={current} /> : <p className="small muted">Somente a Oficial altera o plano de contas.</p>}
            <h3>Histórico</h3>
            {history.map((h) => (
              <div key={h.id} className="small"><strong>{fmtDateTime(h.changed_at)}</strong> · {h.changed_by_name ?? 'Carga inicial'}{h.reason ? ` · ${h.reason}` : ''}
                {Object.entries(h.changes).map(([k, v]) => <div key={k} className="muted">{k}: {String(v.de ?? '—')} → {String(v.para ?? '—')}</div>)}</div>
            ))}
          </div>
        </div>
      ) : null}
      {edit ? (
        <div className="card"><div className="card-head"><h2>Nova rubrica</h2><p>Para ser exportada ao Asgard, a rubrica precisa existir também na aba Configuracao do modelo do Asgard.</p></div>
          <div className="card-body"><Form r={null} /></div></div>
      ) : null}
    </div>
  );
}
