import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase';
import { db } from '@/db/client';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { extractClientIp, isRateLimited } from '@/lib/rate-limit';

export async function requireAdmin(
  request: NextRequest,
  allowedRoles: ReadonlyArray<'admin' | 'superadmin'> = ['admin', 'superadmin']
) {
  const ip = extractClientIp(request);
  if (await isRateLimited(`admin:ip:${ip}`, 60)) {
    return { error: NextResponse.json({ error: 'Too many admin requests. Please slow down.' }, { status: 429 }) };
  }

  const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return { error: NextResponse.json({ error: 'Sign in required.' }, { status: 401 }) };
  const { data: { user }, error } = await createServerClient().auth.getUser(token);
  if (error || !user) return { error: NextResponse.json({ error: 'Invalid session.' }, { status: 401 }) };
  const [account] = await db.select({ id: users.id, role: users.role, isActive: users.isActive })
    .from(users).where(eq(users.id, user.id));
  if (!account?.isActive || !allowedRoles.includes(account.role as 'admin' | 'superadmin')) {
    return { error: NextResponse.json({ error: 'Forbidden.' }, { status: 403 }) };
  }
  return { account };
}

/**
 * Finance, payout, and settlement operations require superadmin privilege,
 * separating editorial moderation ('admin') from financial disbursements ('superadmin').
 */
export async function requireFinanceAdmin(request: NextRequest) {
  return requireAdmin(request, ['superadmin']);
}
