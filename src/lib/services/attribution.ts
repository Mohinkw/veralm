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

      const articleIds: string[] = [];
      const retrievalRanks: number[] = [];
      const cosineSims: Array<number | null> = [];
      const bm25Scores: Array<number | null> = [];
      const hybridScores: number[] = [];
      const weights: number[] = [];
      const primaryFlags: boolean[] = [];
      const citedFlags: boolean[] = [];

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

        articleIds.push(item.row.article_id);
        retrievalRanks.push(item.retrievalRank);
        cosineSims.push(sim);
        bm25Scores.push(bm25);
        hybridScores.push(hybrid);
        weights.push(weight);
        primaryFlags.push(item.wasPrimarySource);
        citedFlags.push(item.wasCited);
      }

      // Single batched CTE eliminates the N+1 attribution loop (VERALM-H) and cuts DB round-trips & Disk IO
      await client.query(
        `WITH input_rows AS (
           SELECT *
           FROM unnest(
             $2::uuid[],
             $3::int[],
             $4::numeric[],
             $5::numeric[],
             $6::numeric[],
             $7::numeric[],
             $8::boolean[],
             $9::boolean[]
           ) AS t(
             article_id,
             retrieval_rank,
             cosine_similarity,
             bm25_score,
             hybrid_score,
             contribution_weight,
             was_primary_source,
             was_cited
           )
         ),
         ins AS (
           INSERT INTO article_usage_events (
             query_id, article_id, creator_id, retrieval_rank,
             cosine_similarity, bm25_score, hybrid_score,
             contribution_score, contribution_weight,
             was_primary_source, was_cited, chunks_used, revenue_period
           )
           SELECT
             $1::uuid,
             a.id,
             a.creator_id,
             ir.retrieval_rank,
             ir.cosine_similarity,
             ir.bm25_score,
             ir.hybrid_score,
             ir.contribution_weight,
             ir.contribution_weight,
             ir.was_primary_source,
             ir.was_cited,
             1,
             $10
           FROM input_rows ir
           INNER JOIN articles a ON a.id = ir.article_id
           WHERE a.creator_id IS NOT NULL
           RETURNING article_id, creator_id, was_cited
         ),
         art_counts AS (
           SELECT article_id, COUNT(*)::int AS cited_cnt
           FROM ins
           WHERE was_cited = true
           GROUP BY article_id
         ),
         upd_art AS (
           UPDATE articles a
           SET total_query_contributions = a.total_query_contributions + ac.cited_cnt
           FROM art_counts ac
           WHERE a.id = ac.article_id
         ),
         creator_counts AS (
           SELECT creator_id, COUNT(*)::int AS cited_cnt
           FROM ins
           WHERE was_cited = true
           GROUP BY creator_id
         )
         UPDATE creator_profiles cp
         SET total_query_contributions = cp.total_query_contributions + cc.cited_cnt
         FROM creator_counts cc
         WHERE cp.id = cc.creator_id`,
        [
          queryId,
          articleIds,
          retrievalRanks,
          cosineSims,
          bm25Scores,
          hybridScores,
          weights,
          primaryFlags,
          citedFlags,
          revenuePeriod,
        ]
      );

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
