import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { downloadBook } from '@/server/modules/books.ts';
import { errorResponse, fileResponse } from '../_respond.ts';

export const dynamic = 'force-dynamic';

/** PDF definitivo guardado (original gerado pelo SGI ou o assinado importado). */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  const { id } = await params;
  try {
    const r = await downloadBook(st.ctx, id, new URL(req.url).searchParams.get('assinado') === '1');
    const res = fileResponse(r.bytes, r.filename, 'application/pdf');
    res.headers.set('x-sha256', r.sha256);
    return res;
  } catch (err) { return errorResponse(err); }
}
