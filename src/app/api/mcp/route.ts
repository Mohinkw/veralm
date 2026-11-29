import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db, executeRawSQL } from '@/db/client';
import { categories, searchQueries } from '@/db/schema';
import { authenticateAndMeterApiKey } from '@/lib/api-key-auth';
import { searchKnowledgeBase } from '@/lib/services/search';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MCP_TOOLS = [
  {
    name: 'query_verified_knowledge',
    description:
      'Search VeraLM verified, expert-authored Knowledge Vault articles and return grounded passages with author attribution.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The question or topic to retrieve verified passages for.' },
        category: { type: 'string', description: 'Optional category slug filter (e.g. technology, science, finance).' },
        limit: { type: 'number', description: 'Maximum passages to return (1-8, default 4).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_knowledge_categories',
    description: 'List active VeraLM knowledge categories available for grounding.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function jsonRpcResult(id: string | number | null, result: unknown, headers?: Record<string, string>) {
  return NextResponse.json({ jsonrpc: '2.0', id, result }, headers ? { headers } : undefined);
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
  headers?: Record<string, string>
) {
  return NextResponse.json(
    { jsonrpc: '2.0', id, error: { code, message } },
    headers ? { status, headers } : { status }
  );
}

export async function POST(request: NextRequest) {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonRpcError(null, -32700, 'Parse error', 400);
  }

  const id = body?.id ?? null;
  const method = typeof body?.method === 'string' ? body.method : '';

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'veralm-mcp', version: '1.0.0' },
    });
  }

  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = body?.params?.name;
    const args = body?.params?.arguments || {};

    // Always require a valid vlm_live_... API key with mcp:read scope for tool execution
    const keyResult = await authenticateAndMeterApiKey(request, 'mcp:read');
    if ('error' in keyResult) {
      const errBody = await keyResult.error.json().catch(() => ({ error: 'Unauthorized' }));
      return jsonRpcError(
        id,
        keyResult.error.status === 429 ? -32002 : -32001,
        errBody.error || 'API key rejected',
        keyResult.error.status
      );
    }
    const keyAuth = keyResult.auth;

    if (toolName === 'list_knowledge_categories') {
      const rows = await db
        .select({ name: categories.name, slug: categories.slug, description: categories.description })
        .from(categories)
        .where(eq(categories.isActive, true))
        .limit(30);
      return jsonRpcResult(
        id,
        { content: [{ type: 'text', text: JSON.stringify({ categories: rows }, null, 2) }] },
        keyAuth.headers
      );
    }

    if (toolName === 'query_verified_knowledge') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (query.length < 2 || query.length > 500) {
        return jsonRpcError(
          id,
          -32602,
          'Invalid params: query must be 2 to 500 characters.',
          400,
          keyAuth.headers
        );
      }
      const category = typeof args.category === 'string' ? args.category.trim() : undefined;
      const limit = Math.min(8, Math.max(1, Math.floor(Number(args.limit ?? 4) || 4)));

      const startMs = Date.now();
      const { vaultResults, vaultSource } = await searchKnowledgeBase(query, {
        categorySlug: category,
        limit,
      });
      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://veralm.com';

      // Log attribution so creators earn royalties from MCP tool calls
      try {
        const realRows = vaultResults.filter((r) => UUID_RE.test(r.article_id));
        const [savedQuery] = await db
          .insert(searchQueries)
          .values({
            userId: keyAuth.userId,
            sessionId: `mcp:${keyAuth.keyPrefix}`,
            queryText: query,
            modelUsed: 'mcp-server-v1',
            articlesCited: realRows.map((r) => r.article_id),
            latencyMs: Date.now() - startMs,
            revenuePeriod: new Date().toISOString().slice(0, 7),
          })
          .returning({ id: searchQueries.id });

        if (savedQuery && realRows.length > 0) {
          const share = 1 / realRows.length;
          for (let idx = 0; idx < realRows.length; idx++) {
            const row = realRows[idx];
            await executeRawSQL(
              `WITH target AS (SELECT creator_id FROM articles WHERE id = $2::uuid)
               INSERT INTO article_usage_events (
                 query_id, article_id, creator_id, retrieval_rank,
                 relevance_score, contribution_weight, was_cited
               )
               SELECT $1::uuid, $2::uuid, creator_id, $3, $4, $5, true
               FROM target`,
              [savedQuery.id, row.article_id, idx + 1, row.similarity ?? 0.5, share]
            );
          }
        }
      } catch (attrErr) {
        console.error('[MCP] Attribution log error:', attrErr);
      }

      const formatted = vaultResults.map((r, i) => ({
        index: i + 1,
        title: r.title,
        author: r.author_name,
        freshness: r.freshness_status || 'current',
        verified_domain: r.verified_domain || null,
        url: `${baseUrl}/articles/${r.slug}#passage-${r.chunk_index ?? 0}`,
        excerpt: r.chunk_text,
      }));

      return jsonRpcResult(
        id,
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ query, vault_source: vaultSource, results: formatted }, null, 2),
            },
          ],
        },
        keyAuth.headers
      );
    }

    return jsonRpcError(id, -32601, `Unknown tool: ${String(toolName)}`, 400, keyAuth.headers);
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`, 400);
}
