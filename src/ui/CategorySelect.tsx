import type { FinanceCategoryOption } from '@/server/modules/finance.ts';

/** Seletor de rubrica do plano de contas, agrupado por Categoria Pai; categorias antigas (legado) ao fim. Nada vem pré-selecionado. */
export function CategorySelect({ id, categories, defaultValue, required = true, label = 'Categoria (rubrica do plano de contas)' }: {
  id: string; categories: FinanceCategoryOption[]; defaultValue?: string | null; required?: boolean; label?: string;
}) {
  const groups = new Map<string, FinanceCategoryOption[]>();
  for (const c of categories) {
    const g = c.legacy || !c.parent ? 'Categorias antigas (legado)' : c.parent;
    (groups.get(g) ?? groups.set(g, []).get(g)!).push(c);
  }
  const order = [...groups.keys()].sort((a, b) => (a.startsWith('Categorias antigas') ? 1 : b.startsWith('Categorias antigas') ? -1 : a.localeCompare(b)));
  return (
    <div className="field"><label htmlFor={id}>{label}</label>
      <select id={id} name="categoryId" className="input" required={required} defaultValue={defaultValue ?? ''}>
        <option value="" disabled>Selecione…</option>
        {order.map((g) => (
          <optgroup key={g} label={g}>
            {groups.get(g)!.map((c) => <option key={c.id} value={c.id}>{c.name}{c.in_ldard ? '' : ' (fora do Livro de Receita e Despesa)'}</option>)}
          </optgroup>
        ))}
      </select>
      <span className="hint">Dedutibilidade, livros e Categoria CNJ vêm da rubrica (Financeiro → Plano de contas).</span>
    </div>
  );
}
