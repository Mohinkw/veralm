import * as Sentry from '@sentry/nextjs';

const SENSITIVE_KEY_RE = /(?:tax|ssn|ein|account|iban|swift|password|secret|token|cookie|authorization|api.?key|email|phone|ip)/i;

function scrubObject(obj: unknown, depth = 0): unknown {
  if (depth > 4 || !obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((v) => scrubObject(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : scrubObject(v, depth + 1);
  }
  return out;
}

const dsn = process.env.SENTRY_DSN?.trim() || process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();

if (dsn) {
  Sentry.init({
    dsn,
    beforeSend(event) {
      if (event.request) {
        if (event.request.headers) {
          const cleanHeaders = { ...event.request.headers };
          delete cleanHeaders.authorization;
          delete cleanHeaders.cookie;
          delete cleanHeaders['x-api-key'];
          event.request.headers = cleanHeaders;
        }
        delete event.request.data;
        if (typeof event.request.query_string === 'string') {
          event.request.query_string = event.request.query_string.replace(
            /([?&]?(?:token|citation_token|key|secret|email)=)[^&]*/gi,
            '$1[REDACTED]'
          );
        }
      }
      if (event.extra) {
        event.extra = scrubObject(event.extra) as Record<string, unknown>;
      }
      if (Array.isArray(event.breadcrumbs)) {
        event.breadcrumbs = event.breadcrumbs.map((b) => ({
          ...b,
          data: b.data ? (scrubObject(b.data) as Record<string, unknown>) : undefined,
        }));
      }
      if (event.user) {
        event.user = { id: event.user.id };
      }
      return event;
    },
    tracesSampleRate: process.env.NODE_ENV === 'development' ? 1.0 : 0.1,
  });
}
