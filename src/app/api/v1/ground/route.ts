import { NextRequest, NextResponse } from 'next/server';
import { authenticateAndMeterApiKey } from '@/lib/api-key-auth';
import { parseJsonObject } from '@/lib/auth/request';
import { recordQueryAndAttribution } from '@/lib/services/attribution';
import { mapCitation, mapArticle, searchKnowledgeBase } from '@/lib/services/knowledge';
import type { SearchArticleUsed } from '@/types';

export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if ('error' in parsed) return parsed.error;

    const query = typeof parsed.data.query === 'string' ? parsed.data.query.trim() : '';
    const category = typeof parsed.data.category === 'string' ? parsed.data.category.trim() : undefined;
    const rawLimit = Number(parsed.data.limit ?? 5);
    const limit = Number.isFinite(rawLimit) ? Math.min(10, Math.max(1, Math.floor(rawLimit))) : 5;

    if (query.length < 2 || query.length > 500) {
      return NextResponse.json(
        { error: 'query must be between 2 and 500 characters.' },
        { status: 400 }
      );
    }

    const keyResult = await authenticateAndMeterApiKey(request, 'ground:read');
    if ('error' in keyResult) return keyResult.error;
    const keyAuth = keyResult.auth;

    const startMs = Date.now();
    const { vaultResults, vaultSource } = await searchKnowledgeBase(query, {
      categorySlug: category,
      limit,
    });
    const sessionId = `api:${keyAuth.keyPrefix}`;
    // Only Pro or Pay-As-You-Go API keys receive full-article Citation Pass unlock tokens (VLM-4-01)
    const allowFullUnlockToken = keyAuth.plan === 'pro' || keyAuth.billedToWallet;
    const citations = vaultResults.map((row, idx) =>
      mapCitation(row, idx, sessionId, allowFullUnlockToken)
    );

    const articlesMap = new Map<string, SearchArticleUsed>();
    for (const row of vaultResults) {
      if (!articlesMap.has(row.article_id)) {
        articlesMap.set(row.article_id, mapArticle(row, sessionId, allowFullUnlockToken));
      }
    }
    const articlesUsed = Array.from(articlesMap.values());

    // Record transactional attribution against verified live article_usage_events schema
    const share = vaultResults.length > 0 ? 1 / vaultResults.length : 0;
    const queryId = await recordQueryAndAttribution({
      sessionId,
      userId: keyAuth.userId,
      queryText: query,
      latencyMs: Date.now() - startMs,
      modelUsed: 'grounding-api-v1',
      wasCached: false,
      subscriptionQuery: keyAuth.plan === 'pro',
      rows: vaultResults.map((row, idx) => ({
        row,
        retrievalRank: idx + 1,
        wasCited: true,
        wasPrimarySource: idx === 0,
        contributionWeight: share,
      })),
    });

    return NextResponse.json(
      {
        query_id: queryId,
        query,
        vault_source: vaultSource,
        sources: articlesUsed,
        citations,
        quota: {
          plan: keyAuth.plan,
          billed_to_wallet: keyAuth.billedToWallet,
          hourly_used: keyAuth.hourlyUsed,
          hourly_limit: keyAuth.hourlyLimit,
          monthly_used: keyAuth.requestsUsed,
          monthly_limit: keyAuth.monthlyLimit,
          credit_balance_cents: keyAuth.creditBalanceCents,
        },
      },
      { headers: keyAuth.headers }
    );
  } catch (err) {
    console.error('[Grounding API v1] Error:', err);
    return NextResponse.json({ error: 'Grounding query failed.' }, { status: 500 });
  }
}
