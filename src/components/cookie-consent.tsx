'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';

export const CONSENT_STORAGE_KEY = 'veralm_consent_v1';
export const CONSENT_EVENT = 'veralm:consent-changed';

export type ConsentChoice = 'accepted' | 'rejected' | null;

export function readConsentChoice(): ConsentChoice {
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage.getItem(CONSENT_STORAGE_KEY);
    if (val === 'accepted' || val === 'rejected') return val;
    return null;
  } catch {
    return null;
  }
}

export function writeConsentChoice(choice: 'accepted' | 'rejected') {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CONSENT_STORAGE_KEY, choice);
    document.cookie = `veralm_consent=${choice}; Path=/; Max-Age=15552000; SameSite=Lax`;
    window.dispatchEvent(new CustomEvent(CONSENT_EVENT, { detail: choice }));
  } catch {
    // ignore storage failures
  }
}

export function CookieConsentBanner() {
  const [choice, setChoice] = useState<ConsentChoice>('accepted');

  useEffect(() => {
    setChoice(readConsentChoice());
  }, []);

  if (choice !== null) return null;

  const choose = (val: 'accepted' | 'rejected') => {
    writeConsentChoice(val);
    setChoice(val);
  };

  return (
    <div
      role="region"
      aria-label="Cookie and analytics preferences"
      className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-4 sm:max-w-md z-50 rounded-2xl border border-border bg-card/95 backdrop-blur-md p-4 shadow-xl"
    >
      <div className="flex items-start gap-2.5">
        <ShieldCheck className="h-4 w-4 text-primary shrink-0 mt-0.5" />
        <div className="space-y-2.5 text-xs">
          <p className="font-semibold text-foreground">Privacy &amp; Analytics Preferences</p>
          <p className="text-muted-foreground leading-relaxed">
            VeraLM uses essential session cookies for security. With your consent, we also load
            analytics and ad scripts that help fund creator royalties. Read our{' '}
            <Link href="/privacy" className="text-primary underline hover:no-underline">
              Privacy Policy
            </Link>
            .
          </p>
          <div className="flex items-center gap-2 pt-0.5">
            <Button size="sm" onClick={() => choose('accepted')} className="h-7 px-3 text-xs">
              Accept Analytics
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => choose('rejected')}
              className="h-7 px-3 text-xs"
            >
              Essential Only
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
