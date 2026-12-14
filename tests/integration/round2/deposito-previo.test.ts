import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, query, queryOne } from '../../../src/server/db.ts';
import type { Ctx } from '../../../src/server/context.ts';
import { listFinanceCategories } from '../../../src/server/modules/finance.ts';
import {
  addMovement, bookCsv, bookMonth, closeProtocol, createDeposit, getDeposit, listDeposits, prepaidSummary, processPrepaidAlerts, reverseMovement, setRefundBank,
} from '../../../src/server/modules/prepaid.ts';
import { verifyAuditChain } from '../../../src/server/audit.ts';
import { addDays, todayLocal } from '../../../src/domain/time.ts';
import { closePool, ctxFor, ids, makePerson, resetDatabase } from '../../helpers.ts';

// Livro de Controle de Depósito Prévio (CNFE-SC, arts. 244, 256-A e 256-B). Exemplo do levantamento normativo:
// depósito de R$ 2.000 → R$ 1.200 convertidos em emolumentos, R$ 300 repassados, R$ 500 restituídos.
const today = todayLocal();
const month = today.slice(0, 7);
let cOwner: Ctx, cSubst: Ctx, cColab: Ctx, dep: string;

beforeAll(async () => {
  await resetDatabase();
  const I = await ids();
  cOwner = await ctxFor((await makePerson({ name: 'Oficial', sectorId: I.sectors.DIR, jobId: I.jobs.oficial, roles: [{ roleId: I.roles.OFICIAL }], owner: true })).userId);
  cSubst = await ctxFor((await makePerson({ name: 'Substituta', sectorId: I.sectors.DIR, jobId: I.jobs.substituta, roles: [{ roleId: I.roles.SUBSTITUTA_LEGAL }] })).userId);
  cColab = await ctxFor((await makePerson({ name: 'Colab', sectorId: I.sectors.RI, jobId: I.jobs.escrevente, roles: [{ roleId: I.roles.COLABORADOR }] })).userId);
});
afterAll(closePool);

describe('Depósito prévio', () => {
  it('registra o recebimento com protocolo, especialidade e dados cifrados; quem não tem permissão não vê', async () => {
    await expect(createDeposit(cColab, { specialty: 'RI', protocol: '1', interestedName: 'X', receivedOn: today, amountCents: 100, method: 'PIX' })).rejects.toThrow();
    await expect(createDeposit(cSubst, { specialty: 'RI', protocol: '123', interestedName: 'Fulano Fictício', interestedDoc: '123', receivedOn: today, amountCents: 1, method: 'PIX' }))
      .rejects.toThrow(/CPF ou CNPJ/);
    dep = await createDeposit(cSubst, { specialty: 'RI', protocol: '45.678', interestedName: 'Fulano de Tal (fictício)', interestedDoc: '529.982.247-25',
      receivedOn: today, amountCents: 200000, method: 'PIX', account: 'Conta corrente da serventia' });
    const v = await getDeposit(cSubst, dep);
    expect(v.deposit).toMatchObject({ protocol: '45.678', specialty: 'RI', amount: '2000.00', balance: '2000.00', interested_doc_last4: '4725', status: 'EM_ANDAMENTO' });
    expect(v.deposit.number).toMatch(/^DP-\d{4}-\d{6}$/);
    const raw = await queryOne<{ interested_doc_enc: string }>(getPool(), 'SELECT interested_doc_enc FROM prepaid_deposits WHERE id = $1', [dep]);
    expect(raw!.interested_doc_enc).not.toContain('52998224725');
    await expect(getDeposit(cColab, dep)).rejects.toThrow();
    await expect(query(getPool(), 'UPDATE prepaid_deposits SET amount = 1 WHERE id = $1', [dep])).rejects.toThrow(/imutáveis/);
  });

  it('conversão, repasse com rubrica de repasse, saldo calculado; acima do saldo só a Oficial com justificativa', async () => {
    await addMovement(cSubst, dep, { kind: 'CONVERSAO', occurredOn: today, amountCents: 120000, reference: 'Registro R.5 (fictício)' });
    const cats = await listFinanceCategories();
    const mat = cats.find((c) => c.name === 'Material de expediente')!.id;
    const juiz = cats.find((c) => c.name === 'Repasse ao juiz de paz')!.id;
    await expect(addMovement(cSubst, dep, { kind: 'REPASSE', occurredOn: today, amountCents: 30000 })).rejects.toThrow(/rubrica/);
    await expect(addMovement(cSubst, dep, { kind: 'REPASSE', occurredOn: today, amountCents: 30000, categoryId: mat })).rejects.toThrow(/não é de repasse/);
    await addMovement(cSubst, dep, { kind: 'REPASSE', occurredOn: today, amountCents: 30000, categoryId: juiz });
    expect((await getDeposit(cSubst, dep)).deposit.balance).toBe('500.00');
    await expect(addMovement(cSubst, dep, { kind: 'POSTAGEM', occurredOn: today, amountCents: 60000 })).rejects.toThrow(/acima do saldo/);
    await expect(addMovement(cOwner, dep, { kind: 'POSTAGEM', occurredOn: today, amountCents: 60000 })).rejects.toThrow(/justificativa/);
    const wrong = await addMovement(cSubst, dep, { kind: 'POSTAGEM', occurredOn: today, amountCents: 1000 });
    await reverseMovement(cSubst, wrong, 'Lançado no protocolo errado');
    await expect(reverseMovement(cSubst, wrong, 'De novo')).rejects.toThrow(/já foi estornada/);
    expect((await getDeposit(cSubst, dep)).deposit.balance).toBe('500.00');
  });

  it('encerramento do protocolo abre o prazo de 60 dias; aviso a vencer e vencido; restituição baixa o saldo', async () => {
    await setRefundBank(cSubst, dep, 'Banco Fictício, ag. 0001, c/c 12345-6, titular Fulano');
    const closedOn = addDays(today, -55);
    await expect(closeProtocol(cSubst, dep, closedOn)).rejects.toThrow(/anterior ao recebimento/);
    await query(getPool(), "ALTER TABLE prepaid_deposits DISABLE TRIGGER trg_prepaid_deposit_guard");
    await query(getPool(), 'UPDATE prepaid_deposits SET received_on = $2 WHERE id = $1', [dep, addDays(today, -70)]);
    await query(getPool(), "ALTER TABLE prepaid_deposits ENABLE TRIGGER trg_prepaid_deposit_guard");
    expect(await closeProtocol(cSubst, dep, closedOn)).toEqual({ refundDueOn: addDays(closedOn, 60) });
    expect((await listDeposits(cOwner, { status: 'RESTITUICAO_PENDENTE' })).map((d) => d.id)).toEqual([dep]);
    expect(await processPrepaidAlerts()).toBe(1);
    expect(await processPrepaidAlerts()).toBe(0);
    expect((await queryOne<{ n: number }>(getPool(), "SELECT count(*)::int AS n FROM notifications WHERE kind = 'DEPOSITO_PREVIO_RESTITUICAO' AND user_id = $1", [cSubst.principal.userId]))!.n).toBe(1);
    const s = await prepaidSummary(cOwner);
    expect(s.withBalance).toEqual({ count: 1, cents: 50000 });
    expect(s.aging.find((a) => a.label === '61 a 90 dias')!.count).toBe(1);
    expect((await getDeposit(cSubst, dep)).refundBank).toContain('Banco Fictício');
    await expect(addMovement(cSubst, dep, { kind: 'RESTITUICAO', occurredOn: today, amountCents: 50000 })).rejects.toThrow(/comprovante/);
    await addMovement(cSubst, dep, { kind: 'RESTITUICAO', occurredOn: today, amountCents: 50000, reference: 'PIX E123 (fictício)' });
    expect((await getDeposit(cSubst, dep)).deposit.status).toBe('BAIXADO');
  });

  it('livro do mês: lançamentos, totais e saldos coerentes; CSV com cabeçalho do livro', async () => {
    const b = await bookMonth(cOwner, month, 'RI');
    expect(b.totals).toMatchObject({ converted: 120000, passed: 31000, refunded: 50000, reversed: 1000 });
    expect(b.opening + b.totals.received - b.totals.converted - b.totals.passed - b.totals.refunded + b.totals.reversed).toBe(b.closing);
    expect(b.closing).toBe(0);
    expect(b.lines.at(-1)!.balanceAfter).toBe(0);
    await expect(bookMonth(cColab, month)).rejects.toThrow();
    const csv = (await bookCsv(cOwner, month)).toString('utf8');
    expect(csv).toContain('Livro de Controle de Depósito Prévio');
    expect(csv).toContain('Conversão em emolumentos');
    expect((await verifyAuditChain(getPool())).ok).toBe(true);
  });
});
