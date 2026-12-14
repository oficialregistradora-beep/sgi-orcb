import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { exportPlanCsv } from '@/server/modules/financePlan.ts';
import { AppError, publicMessage } from '@/server/errors.ts';

export const dynamic = 'force-dynamic';

/** Exportação integral do plano de contas (CSV para Excel, Categoria CNJ por extenso). */
export async function GET() {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  try {
    const bytes = await exportPlanCsv(st.ctx);
    return new NextResponse(new Uint8Array(bytes), { headers: {
      'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="PLANO_DE_CONTAS_FINANCEIRO.csv"', 'cache-control': 'no-store' } });
  } catch (err) {
    return new NextResponse(publicMessage(err), { status: err instanceof AppError ? err.status : 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
}
