import { NextResponse } from 'next/server';
import { getSessionState } from '@/server/web/session.ts';
import { downloadExport, managementCsv } from '@/server/modules/asgard.ts';
import { AppError, publicMessage } from '@/server/errors.ts';

export const dynamic = 'force-dynamic';

/**
 * ?exportacao=<id>: planilha de importação do Asgard já gerada (arquivo guardado, com hash).
 * ?gerencial=<AAAA-MM>: tabela gerencial de despesas do mês (CSV de conferência; não vai ao Asgard).
 */
export async function GET(req: Request) {
  const st = await getSessionState();
  if (st.status !== 'AUTENTICADO') return new NextResponse('Não autenticado', { status: 401 });
  const q = new URL(req.url).searchParams;
  try {
    if (q.get('gerencial')) {
      const mes = q.get('gerencial')!;
      const bytes = await managementCsv(st.ctx, mes);
      return new NextResponse(new Uint8Array(bytes), { headers: {
        'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="tabela-despesas-${mes.replace(/[^0-9-]/g, '')}.csv"`, 'cache-control': 'no-store' } });
    }
    const x = await downloadExport(st.ctx, q.get('exportacao') ?? '');
    return new NextResponse(new Uint8Array(x.content), {
      headers: {
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': `attachment; filename="${x.filename}"`,
        'x-sha256': x.sha256,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    return new NextResponse(publicMessage(err), { status: err instanceof AppError ? err.status : 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
}
