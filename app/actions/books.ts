'use server';

import { runAction, str, optStr, type ActionState } from '@/server/web/action.ts';
import { AppError } from '@/server/errors.ts';
import { BOOKS, generateDefinitive, importSigned, rectifyBook, saveInstitution, setPresentation, type BookType } from '@/server/modules/books.ts';
import { SPECIALTIES, type Specialty } from '@/server/modules/prepaid.ts';

const PATH = '/livros';

export async function institutionAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (ctx) => {
    await saveInstitution(ctx, { nome: str(fd, 'nome'), cns: str(fd, 'cns'), comarca: str(fd, 'comarca'), municipio: str(fd, 'municipio'), titular: str(fd, 'titular'), cargo: str(fd, 'cargo') });
    return 'Identificação da serventia salva.';
  }, PATH);
}

/** Operações da Central de Livros: gerar definitivo, importar assinado, registrar apresentação, retificar. */
export async function bookOpAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (ctx) => {
    switch (str(fd, 'op')) {
      case 'gerar': {
        const type = str(fd, 'type');
        if (!(type in BOOKS)) throw new AppError('Livro inválido.');
        const esp = optStr(fd, 'specialty');
        if (esp && !(esp in SPECIALTIES)) throw new AppError('Especialidade inválida.');
        await generateDefinitive(ctx, type as BookType, str(fd, 'period'), (esp as Specialty) ?? null, optStr(fd, 'bookNumber'));
        return 'PDF definitivo gerado e guardado. Baixe, assine com o certificado ICP-Brasil e importe o arquivo assinado.';
      }
      case 'assinado': {
        const f = fd.get('file');
        if (!(f instanceof File) || !f.size) throw new AppError('Escolha o PDF assinado.');
        await importSigned(ctx, str(fd, 'id'), { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }, { signer: optStr(fd, 'signer'), check: optStr(fd, 'check') });
        return 'PDF assinado importado.';
      }
      case 'apresentacao':
        await setPresentation(ctx, str(fd, 'id'), { status: str(fd, 'status') as 'APRESENTADO', date: str(fd, 'date'), ref: optStr(fd, 'ref'), notes: optStr(fd, 'notes') });
        return 'Situação registrada.';
      case 'retificar':
        await rectifyBook(ctx, str(fd, 'id'), str(fd, 'reason'));
        return 'Retificação gerada: nova versão aguardando assinatura; a anterior foi preservada como substituída.';
      default:
        throw new AppError('Operação inválida.');
    }
  }, PATH);
}
