import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Creators & Royalties',
  description:
    'Publish original domain knowledge to the VeraLM Knowledge Vault under a non-exclusive license and earn up to 90% of net revenue.',
  alternates: { canonical: '/creators' },
};

export default function CreatorsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
