import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { downloadExternalBook } from '@/server/modules/books.ts';
import { errorResponse, fileResponse } from '../../_respond.ts';

export const dynamic = 'force-dynamic';

/** Livro anexado de outro sistema (Asgard). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  try {
    const r = await downloadExternalBook(st.ctx, (await params).id);
    const res = fileResponse(r.bytes, r.filename, 'application/pdf');
    res.headers.set('x-sha256', r.sha256);
    return res;
  } catch (err) { return errorResponse(err); }
}
