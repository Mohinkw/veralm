'use client';

import { useEffect, useState } from 'react';
import Script from 'next/script';
import { useAccount } from '@/lib/account-context';
import { CONSENT_EVENT, readConsentPreferences, type ConsentPreferences } from './cookie-consent';

const INTERACTION_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'scroll'] as const;

export function useConsentState(): ConsentPreferences {
  const [prefs, setPrefs] = useState<ConsentPreferences>({ analytics: false, advertising: false });

  useEffect(() => {
    const initial = readConsentPreferences();
    if (initial) setPrefs(initial);
    const handler = (ev: Event) => {
      const gpcActive = Boolean(
        (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl
      );
      if (gpcActive) {
        setPrefs({ analytics: false, advertising: false });
        return;
      }
      const detail = (ev as CustomEvent<ConsentPreferences>).detail;
      if (detail && typeof detail.analytics === 'boolean') {
        setPrefs(detail);
      }
    };
    window.addEventListener(CONSENT_EVENT, handler);
    return () => window.removeEventListener(CONSENT_EVENT, handler);
  }, []);

  return prefs;
}

export function useAnalyticsConsent(): boolean {
  return useConsentState().analytics;
}

/**
 * Returns true after first user interaction or after `idleDelayMs` post-load,
 * keeping third-party analytics and ad scripts off the initial TBT critical path.
 */
export function useDeferredThirdPartyReady(idleDelayMs = 3800): boolean {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (ready) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let activated = false;

    const activate = () => {
      if (activated) return;
      activated = true;
      if (timer) clearTimeout(timer);
      for (const evt of INTERACTION_EVENTS) {
        window.removeEventListener(evt, activate);
      }
      window.removeEventListener('load', scheduleIdle);
      setReady(true);
    };

    const scheduleIdle = () => {
      timer = setTimeout(activate, idleDelayMs);
    };

    for (const evt of INTERACTION_EVENTS) {
      window.addEventListener(evt, activate, { once: true, passive: true });
    }

    if (document.readyState === 'complete') {
      scheduleIdle();
    } else {
      window.addEventListener('load', scheduleIdle, { once: true });
    }

    return () => {
      if (timer) clearTimeout(timer);
      for (const evt of INTERACTION_EVENTS) {
        window.removeEventListener(evt, activate);
      }
      window.removeEventListener('load', scheduleIdle);
    };
  }, [idleDelayMs, ready]);

  return ready;
}

export function DeferredAnalytics({
  gaMeasurementId,
  posthogKey,
  posthogHost,
}: {
  gaMeasurementId?: string;
  posthogKey?: string;
  posthogHost: string;
}) {
  const ready = useDeferredThirdPartyReady(3800);
  const consented = useAnalyticsConsent();
  const { user, isLoading } = useAccount();
  const allowTracking = ready && consented && !isLoading && !user.isPro && !user.isAdmin;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const win = window as unknown as Record<string, unknown> & {
      gtag?: (...args: unknown[]) => void;
      posthog?: { opt_out_capturing?: () => void; opt_in_capturing?: () => void; reset?: () => void };
    };
    if (!consented || user.isPro || user.isAdmin) {
      if (gaMeasurementId) {
        win[`ga-disable-${gaMeasurementId}`] = true;
      }
      win.gtag?.('consent', 'update', {
        analytics_storage: 'denied',
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
      });
      win.posthog?.opt_out_capturing?.();
      win.posthog?.reset?.();
    } else {
      if (gaMeasurementId) {
        win[`ga-disable-${gaMeasurementId}`] = false;
      }
      win.posthog?.opt_in_capturing?.();
    }
  }, [consented, gaMeasurementId, user.isPro, user.isAdmin]);

  if (!allowTracking) {
    return null;
  }

  return (
    <>
      {gaMeasurementId && (
        <>
          <Script
            id="ga4-loader"
            src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaMeasurementId)}`}
            strategy="afterInteractive"
          />
          <Script id="ga4-init" strategy="afterInteractive">
            {`
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('js', new Date());
              gtag('config', ${JSON.stringify(gaMeasurementId)}, { anonymize_ip: true });
            `}
          </Script>
        </>
      )}
      {posthogKey && (
        <Script id="posthog-init" strategy="afterInteractive">
          {`
            !function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="init capture register register_once register_for_session unregister opt_out_capturing has_opted_out_capturing opt_in_capturing reset isFeatureEnabled getFeatureFlag getFeatureFlagPayload reloadFeatureFlags group identify setPersonProperties setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags resetGroups onFeatureFlags addFeatureFlagsHandler onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey getNextSurveyStep".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);
            posthog.init(${JSON.stringify(posthogKey)}, {
              api_host: ${JSON.stringify(posthogHost)},
              person_profiles: 'identified_only',
              disable_surveys: true,
              capture_dead_clicks: false
            });
          `}
        </Script>
      )}
    </>
  );
}
