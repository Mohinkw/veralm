import { NextResponse } from 'next/server';
import { checkDatabaseConnection } from '@/db/client';

export const dynamic = 'force-dynamic';

export async function GET() {
  const dbOk = await checkDatabaseConnection();
  return NextResponse.json(
    { ok: dbOk, database: dbOk ? 'connected' : 'unavailable', timestamp: new Date().toISOString() },
    { status: dbOk ? 200 : 503, headers: { 'Cache-Control': 'no-store' } }
  );
}
