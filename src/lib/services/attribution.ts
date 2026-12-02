import { executeRawSQL, withTransaction } from '@/db/client';
import type { SearchVaultRow } from '@/types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AttributionRowInput {
  row: SearchVaultRow;
  retrievalRank: number;
  wasCited: boolean;
  wasPrimarySource: boolean;
  contributionWeight: number;
}

/**
 * Persists a search_queries row and matching article_usage_events inside a single
 * database transaction using the exact live schema columns (never non-existent columns).
 */
export async function recordQueryAndAttribution(params: {
  sessionId: string;
  userId: string | null;
  queryText: string;
  responseText?: string | null;
  latencyMs: number;
  modelUsed?: string;
  wasCached: boolean;
  subscriptionQuery?: boolean;
  rows: AttributionRowInput[];
}): Promise<string | undefined> {
  const {
    sessionId,
    userId,
    queryText,
    responseText = null,
    latencyMs,
    modelUsed,
    wasCached,
    subscriptionQuery = false,
    rows,
  } = params;

  const realItems = rows.filter((item) => UUID_RE.test(item.row.article_id));
  const citedArticleIds = realItems.filter((i) => i.wasCited).map((i) => i.row.article_id);
  const revenuePeriod = new Date().toISOString().slice(0, 7);

  try {
    return await withTransaction(async (client) => {
      const qRes = await client.query(
        `INSERT INTO search_queries (
           session_id, user_id, query_text, response_text, latency_ms,
           model_used, was_cached, articles_cited, revenue_period, subscription_query
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9, $10)
         RETURNING id`,
        [
          sessionId,
          userId,
          queryText.slice(0, 2000),
          responseText ? responseText.slice(0, 20000) : null,
          Math.max(0, Math.round(latencyMs)),
          modelUsed || 'veralm',
          wasCached,
          citedArticleIds,
          revenuePeriod,
          subscriptionQuery,
        ]
      );

      const queryId = qRes.rows[0]?.id as string | undefined;
      if (!queryId || realItems.length === 0) {
        return queryId;
      }

      for (const item of realItems) {
        const sim =
          typeof item.row.similarity === 'number' && Number.isFinite(item.row.similarity)
            ? Number(item.row.similarity.toFixed(4))
            : null;
        const bm25 =
          typeof item.row.bm25_score === 'number' && Number.isFinite(item.row.bm25_score)
            ? Number(item.row.bm25_score.toFixed(4))
            : null;
        const hybrid =
          sim !== null ? sim : bm25 !== null ? Math.min(1, Number((bm25 / 2).toFixed(4))) : 0.5;
        const weight = Number(Math.max(0, Math.min(1, item.contributionWeight)).toFixed(4));

        await client.query(
          `WITH target AS (
             SELECT id, creator_id FROM articles WHERE id = $2::uuid LIMIT 1
           ),
           ins AS (
             INSERT INTO article_usage_events (
               query_id, article_id, creator_id, retrieval_rank,
               cosine_similarity, bm25_score, hybrid_score,
               contribution_score, contribution_weight,
               was_primary_source, was_cited, chunks_used, revenue_period
             )
             SELECT $1::uuid, target.id, target.creator_id, $3,
                    $4, $5, $6, $7, $7, $8, $9, 1, $10
             FROM target
             RETURNING article_id, creator_id
           ),
           upd_art AS (
             UPDATE articles
             SET total_query_contributions = total_query_contributions + CASE WHEN $9 THEN 1 ELSE 0 END
             WHERE id IN (SELECT article_id FROM ins)
           )
           UPDATE creator_profiles
           SET total_query_contributions = total_query_contributions + CASE WHEN $9 THEN 1 ELSE 0 END
           WHERE id IN (SELECT creator_id FROM ins)`,
          [
            queryId,
            item.row.article_id,
            item.retrievalRank,
            sim,
            bm25,
            hybrid,
            weight,
            item.wasPrimarySource,
            item.wasCited,
            revenuePeriod,
          ]
        );
      }

      return queryId;
    });
  } catch (err) {
    console.error('[Attribution] Failed to record query and article usage events:', err);
    return undefined;
  }
}

export async function recordSimpleFeedbackFallbackCheck(queryId: string): Promise<boolean> {
  const res = await executeRawSQL(`SELECT 1 FROM search_queries WHERE id = $1::uuid`, [queryId]).catch(() => null);
  return Boolean(res?.rows?.length);
}
