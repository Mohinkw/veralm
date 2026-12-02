import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Contact VeraLM',
  description:
    'Reach the VeraLM team for creator support, licensing inquiries, security disclosures, or enterprise API partnerships.',
  alternates: { canonical: '/contact' },
};

export default function ContactLayout({ children }: { children: React.ReactNode }) {
  return children;
}
