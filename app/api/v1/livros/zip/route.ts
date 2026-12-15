import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { zipMonth } from '@/server/modules/books.ts';
import { errorResponse, fileResponse } from '../_respond.ts';

export const dynamic = 'force-dynamic';

/** ZIP com as versões vigentes dos livros do mês (assinadas quando importadas). */
export async function GET(req: Request) {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  try {
    const r = await zipMonth(st.ctx, new URL(req.url).searchParams.get('mes') ?? '');
    return fileResponse(r.bytes, r.filename, 'application/zip');
  } catch (err) { return errorResponse(err); }
}
