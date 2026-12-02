import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Developer Grounding API & MCP',
  description:
    'Integrate VeraLM verified human knowledge into your LLM agents via REST Grounding API and Model Context Protocol (MCP).',
  alternates: { canonical: '/developers' },
};

export default function DevelopersLayout({ children }: { children: React.ReactNode }) {
  return children;
}
