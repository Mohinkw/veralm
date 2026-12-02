import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'How VeraLM Works',
  description:
    'Learn how VeraLM connects verified human expertise to source-grounded AI answers and distributes up to 90% of net revenue to creators.',
  alternates: { canonical: '/about' },
};

export default function AboutLayout({ children }: { children: React.ReactNode }) {
  return children;
}
