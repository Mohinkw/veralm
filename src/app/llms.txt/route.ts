import { NextResponse } from 'next/server';
import { asc, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { categories, creatorProfiles } from '@/db/schema';

export const revalidate = 3600;

export async function GET() {
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://veralm.com';

  try {
    const dataPromise = Promise.all([
      db
        .select({
          name: categories.name,
          slug: categories.slug,
          description: categories.description,
        })
        .from(categories)
        .where(eq(categories.isActive, true))
        .orderBy(asc(categories.sortOrder), asc(categories.name))
        .limit(30),
      db
        .select({
          displayName: creatorProfiles.displayName,
          slug: creatorProfiles.slug,
          verifiedDomain: creatorProfiles.verifiedDomain,
          totalArticlesApproved: creatorProfiles.totalArticlesApproved,
        })
        .from(creatorProfiles)
        .where(eq(creatorProfiles.isActive, true))
        .orderBy(desc(creatorProfiles.totalQueryContributions))
        .limit(15),
    ]);

    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('llms.txt query timeout')), 8000)
    );

    const [activeCategories, topCreators] = await Promise.race([dataPromise, timeoutPromise]);

    const lines: string[] = [
      '# VeraLM',
      '',
      '> VeraLM is an expert-contributed, quality-scored, and licensed AI knowledge platform. Every citation attributes original human authors and splits platform revenue with contributors.',
      '',
      '## AI Grounding & Developer Endpoints',
      `- [Grounding REST API](${baseUrl}/api/v1/ground): POST endpoint requiring Bearer vlm_live_... API key for structured RAG retrieval and citations`,
      `- [Model Context Protocol (MCP) Server](${baseUrl}/api/mcp): Remote JSON-RPC 2.0 MCP endpoint (initialize, tools/list, tools/call)`,
      `- [Developer Portal & API Keys](${baseUrl}/developers): Mint API keys, manage scopes/IP allowlists, and fund Pay-As-You-Go credits`,
      `- [Knowledge Vault Categories](${baseUrl}/categories): Browse verified expert publications by domain`,
      `- [AI Licensing & Attribution Policy](${baseUrl}/licensing): Machine-readable AI retrieval, grounding, and attribution licensing terms`,
      `- [Robots Policy](${baseUrl}/robots.txt): Crawler directives and agent access rules`,
      '',
      '## Knowledge Categories',
      ...activeCategories.map(
        (c) => `- [${c.name}](${baseUrl}/categories/${c.slug}): ${c.description || c.slug}`
      ),
      '',
      '## Featured Verified Contributors',
      ...topCreators.map((cr) => {
        const domain = cr.verifiedDomain ? ` [${cr.verifiedDomain}]` : '';
        return `- [${cr.displayName}](${baseUrl}/creators/${cr.slug})${domain}: ${cr.totalArticlesApproved} approved articles`;
      }),
      '',
    ];

    return new NextResponse(lines.join('\n'), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400',
      },
    });
  } catch (err) {
    console.error('[llms.txt] Fallback:', err);
    const fallback = [
      '# VeraLM',
      '',
      '> VeraLM is an expert-contributed, verified human AI knowledge platform with transparent source attribution.',
      '',
      '## Endpoints',
      `- [Home](${baseUrl}/): Grounded AI model and verified Knowledge Vault answers`,
      `- [Knowledge Categories](${baseUrl}/categories): Browse verified domains`,
      `- [Developer Portal](${baseUrl}/developers): Grounding REST API and MCP documentation`,
      `- [AI Licensing](${baseUrl}/licensing): Content licensing and attribution terms`,
      '',
    ].join('\n');

    return new NextResponse(fallback, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=300, s-maxage=600',
      },
    });
  }
}
