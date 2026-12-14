import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'About VeraLM — Next-Generation Human-Powered AI Model',
  description:
    'Discover how VeraLM, the Next-Generation Human-Powered AI Model, delivers verified human-written answers with clickable citations and zero hallucinations while paying authors 90% of net revenue.',
  keywords: [
    'Next-Generation Human-Powered AI',
    'human-powered AI model',
    'verified AI answers',
    'zero hallucination AI',
    'AI creator royalties',
    'get paid for writing AI',
  ],
  alternates: { canonical: '/about' },
};

export default function AboutLayout({ children }: { children: React.ReactNode }) {
  return children;
}
