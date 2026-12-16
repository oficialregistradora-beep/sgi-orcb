'use server';

import { runAction, str, optStr, type ActionState } from '@/server/web/action.ts';
import { reclassifyExpenses, setFiscalTreatment } from '@/server/modules/reclassify.ts';

/** Reclassificação de despesas (uma ou várias) para uma rubrica existente do plano de contas. */
export async function reclassifyAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (ctx) => {
    const ids = fd.getAll('expenseId').filter((v): v is string => typeof v === 'string' && v.length > 0);
    const n = await reclassifyExpenses(ctx, { expenseIds: ids, toCategoryId: str(fd, 'categoryId'), reason: str(fd, 'reason') });
    return `${n} despesa(s) reclassificada(s). O histórico (de → para) fica na despesa e na Auditoria.`;
  }, ['/financeiro', '/livros']);
}

export async function fiscalTreatmentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const id = str(fd, 'expenseId');
  return runAction(async (ctx) => {
    await setFiscalTreatment(ctx, id, { differs: str(fd, 'differs') === 'sim', note: optStr(fd, 'note') });
    return 'Tratamento fiscal registrado.';
  }, [`/financeiro/despesas/${id}`, '/livros']);
}
