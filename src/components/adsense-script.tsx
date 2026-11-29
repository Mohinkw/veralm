'use client';

import { useEffect, useState } from 'react';
import Script from 'next/script';
import { useAccount } from '@/lib/account-context';
import { useDeferredThirdPartyReady } from './third-party-scripts';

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
 * Loads Google AdSense only in public non-Pro production sessions once interactive/idle,
 * preventing local dev/test CSP noise and keeping AdSense/FundingChoices off initial TBT.
 */
export function AdSenseScript({ clientId }: { clientId?: string }) {
  const { user, isLoading } = useAccount();
  const ready = useDeferredThirdPartyReady(3800);
  const [allowAds, setAllowAds] = useState(false);

  useEffect(() => {
      if (!ready || isLoading || !clientId || user.isPro) {
        setAllowAds(false);
        return;
      }
      if (typeof window !== 'undefined' && !isLocalHostname(window.location.hostname)) {
        setAllowAds(true);
      }
}, [ready, clientId, user.isPro, isLoading]);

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
