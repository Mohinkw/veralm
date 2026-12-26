import * as Sentry from '@sentry/nextjs';

function scrubSentryEvent<T extends Sentry.Event>(event: T): T | null {
  // Dynamically enforce consent withdrawal / GPC on every client error event (VLM-6-03)
  if (!hasClientErrorMonitoringConsent()) return null;
  if (event.request?.headers) {
    const cleanHeaders = { ...event.request.headers };
    delete cleanHeaders.authorization;
    delete cleanHeaders.cookie;
    delete cleanHeaders['x-api-key'];
    event.request.headers = cleanHeaders;
  }
  if (event.request) {
    delete event.request.data;
    if (typeof event.request.query_string === 'string') {
      event.request.query_string = event.request.query_string.replace(
        /([?&]?(?:token|citation_token|key|secret|email)=)[^&]*/gi,
        '$1[REDACTED]'
      );
    }
  }
  if (event.user) {
    event.user = { id: event.user.id };
  }
  return event;
}

function hasClientErrorMonitoringConsent(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const gpc = (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl;
    if (gpc === true) return false;
    if (document.cookie.split(';').some((c) => c.trim() === 'veralm_gpc=1')) return false;
    const raw = localStorage.getItem('veralm_consent_v1');
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { analytics?: boolean };
    return Boolean(parsed?.analytics);
  } catch {
    return false;
  }
}

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();

if (dsn && hasClientErrorMonitoringConsent()) {
  Sentry.init({
    dsn,
    beforeSend: scrubSentryEvent,
    tracesSampleRate: process.env.NODE_ENV === 'development' ? 1.0 : 0.1,
    // Disable EventTarget.addEventListener wrapping (avoids blaming Sentry chunks for 3rd-party unload listeners)
    // and omit eager replayIntegration from initial bundle to minimize startup TBT.
    integrations: (defaults) =>
      defaults
        .filter((integration) => integration.name !== 'BrowserApiErrors' && integration.name !== 'Replay')
        .concat(Sentry.browserApiErrorsIntegration({ eventTarget: false })),
  });
}

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
