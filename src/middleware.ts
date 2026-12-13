import { NextResponse, type NextRequest } from 'next/server';

/**
 * Edge middleware (VLM-2-01):
 * Supabase browser auth in src/lib/supabase.ts persists sessions in localStorage
 * (not cookies), so edge cookie checks cannot detect logged-in sessions and would
 * lock out /admin, /creators/dashboard, and public /creators/[slug] profiles.
 * Authoritative auth remains enforced by server API guards
 * (src/lib/auth/request.ts, src/lib/admin/auth.ts) and page session checks.
 */
export function middleware(_request: NextRequest) {
  return NextResponse.next();
}

export const config = {
  matcher: ['/admin/:path*', '/creators/:path*'],
};
