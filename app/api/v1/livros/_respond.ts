import { NextResponse } from 'next/server';
import { AppError, publicMessage } from '@/server/errors.ts';

export function fileResponse(bytes: Uint8Array, filename: string, type: string, inline = false) {
  return new NextResponse(new Uint8Array(bytes), { headers: {
    'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${filename.replace(/[^\w.\-]/g, '_')}"` } });
}
export function errorResponse(err: unknown) {
  return new NextResponse(publicMessage(err), { status: err instanceof AppError ? err.status : 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
