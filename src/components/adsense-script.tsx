'use client';

import { useEffect, useState } from 'react';
import Script from 'next/script';
import { useAccount } from '@/lib/account-context';
import { useConsentState, useDeferredThirdPartyReady } from './third-party-scripts';

export function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower.endsWith('.local')
  );
}

/**
 * Loads Google AdSense only in consented, non-Pro, non-Admin production sessions
 * once interactive/idle, keeping AdSense off initial TBT and Pro/Admin views.
 */
export function AdSenseScript({ clientId }: { clientId?: string }) {
  const { user, isLoading } = useAccount();
  const ready = useDeferredThirdPartyReady(3800);
  const consented = useConsentState().advertising;
  const [allowAds, setAllowAds] = useState(false);

  const isPrivilegedAdFree = Boolean(user.isPro || user.isAdmin);

  useEffect(() => {
    if (!ready || !consented || isLoading || !clientId || isPrivilegedAdFree) {
      setAllowAds(false);
      return;
    }
    if (typeof window !== 'undefined' && !isLocalHostname(window.location.hostname)) {
      setAllowAds(true);
    }
  }, [ready, consented, clientId, isPrivilegedAdFree, isLoading]);

  if (!allowAds || !clientId) {
    return null;
  }

  return (
    <Script
      id="adsense-loader"
      src={`https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${clientId}`}
      crossOrigin="anonymous"
      strategy="afterInteractive"
    />
  );
}
