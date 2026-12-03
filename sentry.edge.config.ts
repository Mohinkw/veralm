import * as Sentry from '@sentry/nextjs';

const dsn = process.env.SENTRY_DSN?.trim() || process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();

if (dsn) {
  Sentry.init({
    dsn,
    beforeSend(event) {
      if (event.request?.headers) {
        const cleanHeaders = { ...event.request.headers };
        delete cleanHeaders.authorization;
        delete cleanHeaders.cookie;
        delete cleanHeaders['x-api-key'];
        event.request.headers = cleanHeaders;
      }
      if (event.user) {
        event.user = { id: event.user.id };
      }
      return event;
    },
    tracesSampleRate: process.env.NODE_ENV === 'development' ? 1.0 : 0.1,
  });
}
