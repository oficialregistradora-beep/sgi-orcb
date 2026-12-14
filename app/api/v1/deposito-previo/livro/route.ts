import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { bookCsv, SPECIALTIES, type Specialty } from '@/server/modules/prepaid.ts';
import { AppError, publicMessage } from '@/server/errors.ts';

export const dynamic = 'force-dynamic';

/** Livro de Controle de Depósito Prévio do mês (CSV para conferência; o PDF formal vem com a Central de Livros). */
export async function GET(req: Request) {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  const q = new URL(req.url).searchParams;
  const mes = q.get('mes') ?? '';
  const esp = q.get('esp') && q.get('esp')! in SPECIALTIES ? (q.get('esp') as Specialty) : undefined;
  try {
    const bytes = await bookCsv(st.ctx, mes, esp);
    return new NextResponse(new Uint8Array(bytes), { headers: {
      'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store',
      'content-disposition': `attachment; filename="LIVRO_DEPOSITO_PREVIO_${mes.replace(/[^0-9]/g, '_')}${esp ? `_${esp}` : '_CONSOLIDADO'}.csv"` } });
  } catch (err) {
    return new NextResponse(publicMessage(err), { status: err instanceof AppError ? err.status : 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
}
