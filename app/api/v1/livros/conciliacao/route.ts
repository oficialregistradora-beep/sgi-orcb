import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { booksReconciliationCsv } from '@/server/modules/books.ts';
import { errorResponse, fileResponse } from '../_respond.ts';

export const dynamic = 'force-dynamic';

/** Conciliação LDARD × Livro Caixa do mês (CSV). */
export async function GET(req: Request) {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  const mes = new URL(req.url).searchParams.get('mes') ?? '';
  try {
    return fileResponse(await booksReconciliationCsv(st.ctx, mes), `CONCILIACAO_LDARD_LIVRO_CAIXA_${mes.replace('-', '_')}.csv`, 'text/csv; charset=utf-8');
  } catch (err) { return errorResponse(err); }
}
