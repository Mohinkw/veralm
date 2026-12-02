import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Apply as a Creator',
  description:
    'Apply to join the VeraLM Creator Network, keep 100% copyright ownership, and earn continuous royalties from verified AI citations.',
  alternates: { canonical: '/creators/apply' },
};

export default function CreatorApplyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
