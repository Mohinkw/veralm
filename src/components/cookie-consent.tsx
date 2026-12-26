'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';

export const CONSENT_STORAGE_KEY = 'veralm_consent_v1';
export const CONSENT_EVENT = 'veralm:consent-changed';

export interface ConsentPreferences {
  analytics: boolean;
  advertising: boolean;
}

export type ConsentChoice = 'accepted' | 'rejected' | ConsentPreferences | null;

function isGpcEnabled(): boolean {
  if (typeof navigator !== 'undefined') {
    if (Boolean((navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl)) {
      return true;
    }
  }
  if (typeof document !== 'undefined') {
    // Also honor server-detected HTTP Sec-GPC: 1 header propagated via cookie (VLM-6-03)
    if (document.cookie.split(';').some((c) => c.trim() === 'veralm_gpc=1')) {
      return true;
    }
  }
  return false;
}

function expireNonEssentialCookies() {
  if (typeof document === 'undefined') return;
  const host = window.location.hostname;
  const domains = ['', `; Domain=${host}`, `; Domain=.${host}`];
  const prefixes = ['_ga', '_gid', '_gat', '_gcl_', 'ph_'];
  for (const raw of document.cookie.split(';')) {
    const name = raw.split('=')[0]?.trim();
    if (!name) continue;
    if (prefixes.some((p) => name === p || name.startsWith(p))) {
      for (const dom of domains) {
        document.cookie = `${name}=; Path=/; Max-Age=0${dom}`;
      }
    }
  }
}

export function readConsentPreferences(): ConsentPreferences | null {
  if (typeof window === 'undefined') return null;
  if (isGpcEnabled()) {
    return { analytics: false, advertising: false };
  }
  try {
    const val = window.localStorage.getItem(CONSENT_STORAGE_KEY);
    if (!val) return null;
    if (val === 'accepted') return { analytics: true, advertising: true };
    if (val === 'rejected') return { analytics: false, advertising: false };
    const parsed = JSON.parse(val) as Partial<ConsentPreferences>;
    if (typeof parsed.analytics === 'boolean' && typeof parsed.advertising === 'boolean') {
      return { analytics: parsed.analytics, advertising: parsed.advertising };
    }
    return null;
  } catch {
    return null;
  }
}

export function readConsentChoice(): 'accepted' | 'rejected' | null {
  const prefs = readConsentPreferences();
  if (!prefs) return null;
  return prefs.analytics || prefs.advertising ? 'accepted' : 'rejected';
}

export function writeConsentPreferences(prefs: ConsentPreferences) {
  if (typeof window === 'undefined') return;
  const gpcActive = isGpcEnabled();
  const effectivePrefs: ConsentPreferences = gpcActive
    ? { analytics: false, advertising: false }
    : prefs;
  try {
    const prevPrefs = readConsentPreferences();
    window.localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify(effectivePrefs));
    const secureFlag = window.location.protocol === 'https:' ? '; Secure' : '';
    const summary = effectivePrefs.analytics || effectivePrefs.advertising ? 'accepted' : 'rejected';
    document.cookie = `veralm_consent=${summary}; Path=/; Max-Age=15552000; SameSite=Lax${secureFlag}`;

    // Actively revoke GA4 / PostHog / cookies / AdSense runtime on consent withdrawal (VLM-6-03)
    const win = window as unknown as {
      gtag?: (...args: unknown[]) => void;
      posthog?: { opt_out_capturing?: () => void; reset?: () => void };
      adsbygoogle?: unknown;
    };
    if (!effectivePrefs.analytics || !effectivePrefs.advertising) {
      win.gtag?.('consent', 'update', {
        analytics_storage: effectivePrefs.analytics ? 'granted' : 'denied',
        ad_storage: effectivePrefs.advertising ? 'granted' : 'denied',
        ad_user_data: effectivePrefs.advertising ? 'granted' : 'denied',
        ad_personalization: effectivePrefs.advertising ? 'granted' : 'denied',
      });
    }
    if (!effectivePrefs.analytics) {
      win.posthog?.opt_out_capturing?.();
      win.posthog?.reset?.();
      expireNonEssentialCookies();
    }

    window.dispatchEvent(new CustomEvent(CONSENT_EVENT, { detail: effectivePrefs }));

    // If AdSense runtime was already loaded and user withdrew advertising consent, reload to cleanly unload it
    if (prevPrefs?.advertising && !effectivePrefs.advertising && win.adsbygoogle) {
      window.location.reload();
    }
  } catch {
    // ignore storage failures
  }
}

export function CookieConsentBanner() {
  const [prefs, setPrefs] = useState<ConsentPreferences | null>({ analytics: false, advertising: false });
  const [showCustomize, setShowCustomize] = useState(false);
  const [analyticsOpt, setAnalyticsOpt] = useState(true);
  const [adsOpt, setAdsOpt] = useState(true);

  useEffect(() => {
    const current = readConsentPreferences();
    setPrefs(current);
    if (current) {
      setAnalyticsOpt(current.analytics);
      setAdsOpt(current.advertising);
    }
  }, []);

  const save = (next: ConsentPreferences) => {
    writeConsentPreferences(next);
    setPrefs(next);
    setShowCustomize(false);
  };

  if (prefs !== null && !showCustomize) {
    return (
      <button
        type="button"
        onClick={() => setShowCustomize(true)}
        aria-label="Manage privacy preferences"
        className="fixed bottom-3 right-3 z-40 inline-flex items-center gap-1 rounded-full border border-border bg-card/85 backdrop-blur px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground shadow-sm"
      >
        <SlidersHorizontal className="h-3 w-3" />
        <span>Privacy</span>
      </button>
    );
  }

  return (
    <div
      role="region"
      aria-label="Cookie and analytics preferences"
      className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-4 sm:max-w-md z-50 rounded-2xl border border-border bg-card/95 backdrop-blur-md p-4 shadow-xl"
    >
      <div className="flex items-start gap-2.5">
        <ShieldCheck className="h-4 w-4 text-primary shrink-0 mt-0.5" />
        <div className="space-y-2.5 text-xs">
          <p className="font-semibold text-foreground">Privacy &amp; Consent Preferences</p>
          <p className="text-muted-foreground leading-relaxed">
            VeraLM uses essential session cookies for security. Choose whether to enable analytics
            or advertising cookies. Read our{' '}
            <Link href="/privacy" className="text-primary underline hover:no-underline">
              Privacy Policy
            </Link>
            .
          </p>

          {showCustomize && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-2.5">
              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <span>Analytics (GA4 &amp; PostHog)</span>
                <input
                  type="checkbox"
                  checked={analyticsOpt}
                  onChange={(e) => setAnalyticsOpt(e.target.checked)}
                />
              </label>
              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <span>Advertising (Google AdSense)</span>
                <input
                  type="checkbox"
                  checked={adsOpt}
                  onChange={(e) => setAdsOpt(e.target.checked)}
                />
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {showCustomize ? (
              <Button size="sm" onClick={() => save({ analytics: analyticsOpt, advertising: adsOpt })} className="h-7 px-3 text-xs">
                Save Choices
              </Button>
            ) : (
              <Button size="sm" onClick={() => save({ analytics: true, advertising: true })} className="h-7 px-3 text-xs">
                Accept All
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => save({ analytics: false, advertising: false })}
              className="h-7 px-3 text-xs"
            >
              Essential Only
            </Button>
            {!showCustomize && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setShowCustomize(true)}
                className="h-7 px-2 text-xs"
              >
                Customize
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
