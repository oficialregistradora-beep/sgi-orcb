import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { BOOKS, previewBook, type BookType } from '@/server/modules/books.ts';
import { SPECIALTIES, type Specialty } from '@/server/modules/prepaid.ts';
import { errorResponse, fileResponse } from '../_respond.ts';

export const dynamic = 'force-dynamic';

/** PDF preliminar (marca d'água; não é guardado). */
export async function GET(req: Request) {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  const q = new URL(req.url).searchParams;
  const tipo = q.get('tipo') ?? '';
  const esp = q.get('esp') && q.get('esp')! in SPECIALTIES ? (q.get('esp') as Specialty) : null;
  if (!(tipo in BOOKS)) return new NextResponse('Livro inválido', { status: 400 });
  try {
    const r = await previewBook(st.ctx, tipo as BookType, q.get('mes') ?? '', esp);
    return fileResponse(r.bytes, r.filename, 'application/pdf', true);
  } catch (err) { return errorResponse(err); }
}
