import { NextResponse, type NextRequest } from 'next/server';

/**
 * Edge guard (VLM-2-01): deny-by-default page protection for privileged areas.
 * API routes remain protected by their own server-side auth helpers
 * (src/lib/auth/request.ts, src/lib/admin/auth.ts) — middleware is defense-in-depth,
 * not a replacement. Role checks stay server-side; here we only require a session cookie.
 */
const PROTECTED_PREFIXES = ['/admin', '/creators'];
const PUBLIC_CREATOR_PATHS = ['/creators', '/creators/apply'];

function hasSession(request: NextRequest): boolean {
  // Supabase browser client persists session in localStorage by default, so edge
  // cookie detection is best-effort. API/page server components remain authoritative.
  return request.cookies.getAll().some((c) => /sb-[^ ]*-auth-token/.test(c.name) && Boolean(c.value));
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isProtected = PROTECTED_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
  if (!isProtected) return NextResponse.next();
  if (PUBLIC_CREATOR_PATHS.includes(pathname)) return NextResponse.next();
  if (hasSession(request)) return NextResponse.next();

  const url = request.nextUrl.clone();
  url.pathname = pathname.startsWith('/admin') ? '/admin' : '/login';
  url.searchParams.set('redirect', pathname);
  const res = NextResponse.redirect(url);
  res.headers.set('x-veralm-guard', 'session-required');
  return res;
}

export const config = {
  matcher: ['/admin/:path*', '/creators/:path*'],
};
