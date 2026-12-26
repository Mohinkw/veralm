import { NextResponse, type NextRequest } from 'next/server';

/**
 * Edge guard (VLM-2-01): defense-in-depth page protection for privileged routes.
 * Protects /admin/* and private creator workspace routes while keeping
 * /creators, /creators/apply, and public /creators/[slug] profiles accessible.
 * Authoritative auth remains enforced by server API guards
 * (src/lib/auth/request.ts, src/lib/admin/auth.ts).
 */
const PRIVATE_PREFIXES = [
  '/admin',
  '/creators/dashboard',
  '/creators/articles',
  '/creators/profile',
  '/creators/analytics',
  '/creators/earnings',
];

function hasSession(request: NextRequest): boolean {
  const hasPresence = request.cookies.get('veralm_has_session')?.value === '1';
  const hasSbCookie = request.cookies
    .getAll()
    .some((c) => /sb-[^ ]*-auth-token/.test(c.name) && Boolean(c.value));
  return hasPresence || hasSbCookie;
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isPrivate = PRIVATE_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );

  // Propagate HTTP Sec-GPC: 1 signal to client consent layer (VLM-6-03)
  const gpcHeader = request.headers.get('sec-gpc') === '1';

  if (isPrivate && !hasSession(request)) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.searchParams.set('redirect', pathname);
    const res = NextResponse.redirect(url);
    res.headers.set('x-veralm-guard', 'session-required');
    return res;
  }

  const res = NextResponse.next();
  if (gpcHeader) {
    res.cookies.set('veralm_gpc', '1', {
      path: '/',
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 86400,
    });
  }
  return res;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api/).*)',
  ],
};
