'use server';

import { redirect } from 'next/navigation';
import { runAction, str, optStr, type ActionState } from '@/server/web/action.ts';
import { AppError } from '@/server/errors.ts';
import { parseBRL } from '@/domain/money.ts';
import { addMovement, closeProtocol, createDeposit, reverseMovement, setRefundBank, type MovementKind, type Specialty } from '@/server/modules/prepaid.ts';

const cents = (fd: FormData, k: string) => {
  const v = parseBRL(str(fd, k));
  if (v === null) throw new AppError('Valor inválido.');
  return v;
};

export async function createDepositAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  let id = '';
  const r = await runAction(async (ctx) => {
    id = await createDeposit(ctx, {
      specialty: str(fd, 'specialty') as Specialty, protocol: str(fd, 'protocol'), interestedName: str(fd, 'interestedName'), interestedDoc: optStr(fd, 'interestedDoc'),
      receivedOn: str(fd, 'receivedOn'), amountCents: cents(fd, 'amount'), method: str(fd, 'method') as 'PIX', account: optStr(fd, 'account'),
      refundBank: optStr(fd, 'refundBank'), notes: optStr(fd, 'notes'),
    });
    return 'Depósito registrado.';
  }, '/deposito-previo');
  if (r.ok && id) redirect(`/deposito-previo/${id}`);
  return r;
}

export async function depositOpAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const id = str(fd, 'depositId');
  return runAction(async (ctx) => {
    switch (str(fd, 'op')) {
      case 'movimento':
        await addMovement(ctx, id, {
          kind: str(fd, 'kind') as Exclude<MovementKind, 'ESTORNO'>, occurredOn: str(fd, 'occurredOn'), amountCents: cents(fd, 'amount'),
          categoryId: optStr(fd, 'categoryId'), description: optStr(fd, 'description'), reference: optStr(fd, 'reference'), overBalanceReason: optStr(fd, 'overBalanceReason'),
        });
        return 'Movimentação registrada.';
      case 'estorno': await reverseMovement(ctx, str(fd, 'movementId'), str(fd, 'reason')); return 'Estorno registrado.';
      case 'encerrar': { const r = await closeProtocol(ctx, id, str(fd, 'closedOn'), optStr(fd, 'reason')); return `Protocolo encerrado. Restituir o saldo até ${r.refundDueOn.split('-').reverse().join('/')}.`; }
      case 'banco': await setRefundBank(ctx, id, str(fd, 'refundBank')); return 'Dados para restituição salvos (cifrados).';
      default: throw new AppError('Operação inválida.');
    }
  }, ['/deposito-previo', `/deposito-previo/${id}`]);
}
