'use server';

import { runAction, str, optStr, type ActionState } from '@/server/web/action.ts';
import { saveCategory, type CategoryInput } from '@/server/modules/financePlan.ts';
import { generateExport, setExportStatus } from '@/server/modules/asgard.ts';
import { AppError } from '@/server/errors.ts';

const yes = (fd: FormData, k: string) => fd.get(k) === 'S';

/** Plano de contas: criar ou alterar rubrica (alteração exige justificativa). */
export async function planCategoryAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (ctx) => {
    const input: CategoryInput = {
      id: optStr(fd, 'id'), name: str(fd, 'name'), parentId: str(fd, 'parentId'), active: yes(fd, 'active'),
      deductible: yes(fd, 'deductible'), inLdard: yes(fd, 'inLdard'), inLivroCaixa: yes(fd, 'inLivroCaixa'), inDiarioResumido: yes(fd, 'inDiarioResumido'),
      cnjCategory: str(fd, 'cnjCategory') as CategoryInput['cnjCategory'], nature: str(fd, 'nature') as CategoryInput['nature'],
      legalBasis: optStr(fd, 'legalBasis'), notes: optStr(fd, 'notes'), officerCode: optStr(fd, 'officerCode'), asgardType: optStr(fd, 'asgardType'),
      validFrom: optStr(fd, 'validFrom') ?? null, validUntil: optStr(fd, 'validUntil') ?? null, reviewed: fd.get('reviewed') === 'on', reason: optStr(fd, 'reason'),
    };
    await saveCategory(ctx, input);
    return input.id ? 'Rubrica alterada; a versão anterior ficou no histórico.' : 'Rubrica criada.';
  }, '/financeiro');
}

/** Planilha do Asgard: gerar (ou reexportar com justificativa) e registrar a situação da importação. */
export async function asgardExportAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (ctx) => {
    if (str(fd, 'op') === 'situacao') {
      const status = str(fd, 'status');
      if (status !== 'IMPORTADA' && status !== 'COM_ERROS') throw new AppError('Situação inválida.');
      await setExportStatus(ctx, str(fd, 'id'), status, optStr(fd, 'notes'));
      return 'Situação registrada.';
    }
    const r = await generateExport(ctx, str(fd, 'mes'), optStr(fd, 'reason'));
    return `Planilha gerada com ${r.rows} despesa(s). Baixe na lista de exportações abaixo.`;
  }, '/financeiro');
}
