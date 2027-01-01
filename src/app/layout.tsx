import type { Metadata, Viewport } from 'next';
import { Inter, JetBrains_Mono, Noto_Sans_Bengali } from 'next/font/google';
import '@/styles/globals.css';
import { ThemeProvider } from '@/components/theme-provider';
import { AccountProvider } from '@/lib/account-context';
import { AdSenseScript } from '@/components/adsense-script';
import { CookieConsentBanner } from '@/components/cookie-consent';
import { DeferredAnalytics } from '@/components/third-party-scripts';
import { getSiteUrl, safeJsonLd } from '@/lib/utils';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-sans',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-mono',
  display: 'swap',
});

const notoBengali = Noto_Sans_Bengali({
  subsets: ['bengali'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-bengali',
  display: 'swap',
  preload: false,
});

const siteUrl = getSiteUrl();

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: 'VeraLM — Next-Generation Human-Powered AI Model',
    template: '%s | VeraLM',
  },
  description:
    'VeraLM is the Next-Generation Human-Powered AI Model: get verified, human-written answers with clickable citations and zero hallucinations, while authors earn 90% of net revenue.',
  keywords: [
    'Next-Generation Human-Powered AI',
    'human-powered AI',
    'human-written AI answers',
    'AI with real citations',
    'VeraLM',
    'VeraLM AI model',
    'zero hallucination AI',
    'verified human knowledge',
    'creator royalties',
    'get paid for writing AI',
    'grounded RAG AI',
  ],
  authors: [{ name: 'VeraLM', url: siteUrl }],
  creator: 'VeraLM',
  publisher: 'VeraLM',
  alternates: {
    canonical: '/',
  },
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: 'any' },
      { url: '/icon.png', type: 'image/png', sizes: '192x192' },
    ],
    shortcut: '/favicon.ico',
    apple: '/apple-touch-icon.png',
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-video-preview': -1,
      'max-image-preview': 'large',
      'max-snippet': -1,
    },
  },
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: siteUrl,
    title: 'VeraLM — Next-Generation Human-Powered AI Model',
    description:
      'Get verified AI answers grounded in expert-authored Human Brain articles, complete with real citations and fair creator royalties.',
    siteName: 'VeraLM',
    images: [
      {
        url: '/opengraph-image',
        width: 1200,
        height: 630,
        alt: 'VeraLM - Verified Human Brain AI',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'VeraLM — Next-Generation Human-Powered AI Model',
    description:
      'Get verified AI answers grounded in expert-authored Human Brain articles, complete with real citations and fair creator royalties.',
    images: ['/opengraph-image'],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: 'white' },
    { media: '(prefers-color-scheme: dark)', color: '#0f172a' },
  ],
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${siteUrl}/#website`,
        url: siteUrl,
        name: 'VeraLM',
        description:
          'Next-Generation Human-Powered AI Model grounded in verified human-written knowledge with real citations and 90% creator royalties.',
        potentialAction: {
          '@type': 'SearchAction',
          target: {
            '@type': 'EntryPoint',
            urlTemplate: `${siteUrl}/?q={search_term_string}`,
          },
          'query-input': 'required name=search_term_string',
        },
      },
      {
        '@type': 'Organization',
        '@id': `${siteUrl}/#organization`,
        name: 'VeraLM',
        url: siteUrl,
        logo: `${siteUrl}/icon.png`,
        sameAs: ['https://twitter.com/veralm'],
      },
    ],
  };

  const gaMeasurementId = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID;
  const adsenseClientId = process.env.NEXT_PUBLIC_ADSENSE_CLIENT || 'ca-pub-7274262727880951';
  const posthogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const posthogHost = process.env.NEXT_PUBLIC_POSTHOG_HOST || 'https://us.i.posthog.com';

  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${inter.variable} ${jetbrainsMono.variable} ${notoBengali.variable}`}
    >
      <head>
        {adsenseClientId && (
          <meta name="google-adsense-account" content={adsenseClientId} />
        )}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: safeJsonLd(jsonLd) }}
        />
      </head>
      <body className="font-sans antialiased">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          <AccountProvider>
            {children}
            <CookieConsentBanner />
            <AdSenseScript clientId={adsenseClientId} />
            <DeferredAnalytics
              gaMeasurementId={gaMeasurementId}
              posthogKey={posthogKey}
              posthogHost={posthogHost}
            />
          </AccountProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
