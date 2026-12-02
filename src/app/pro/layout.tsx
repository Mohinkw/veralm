import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'VeraLM Pro',
  description:
    'Upgrade to VeraLM Pro for ad-free AI research, unlimited full-text access to verified knowledge articles, and higher API limits.',
  alternates: { canonical: '/pro' },
};

export default function ProLayout({ children }: { children: React.ReactNode }) {
  return children;
}
