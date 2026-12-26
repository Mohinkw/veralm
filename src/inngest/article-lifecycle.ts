import * as Sentry from '@sentry/nextjs';
import { executeRawSQL } from '@/db/client';
import { createServerClient } from '@/lib/supabase';
import { inngest } from './client';

export const completeArticleWithdrawals = inngest.createFunction(
  {
    id: 'complete-article-withdrawals',
    concurrency: { limit: 1 },
    retries: 2,
    // Articles are immediately de-indexed on withdrawal request; 6h sweep finalizes 48h status transitions
    // without burning free-tier Inngest executions every 15 minutes.
    triggers: [{ cron: '0 */6 * * *' }],
    onFailure: async ({ error }: { error: unknown }) => {
      Sentry.captureException(error, { tags: { inngest_function: 'complete-article-withdrawals' } });
    },
  },
  async ({ step }) => {
    await step.run('complete-withdrawals-rpc', async () => {
      const { error } = await createServerClient().rpc('complete_article_withdrawals');
      if (error) throw new Error(error.message);
    });

    // Purge vector embeddings and cached answers for any newly withdrawn articles
    await step.run('purge-withdrawn-embeddings-and-cache', async () => {
      await executeRawSQL(
        `DELETE FROM article_embeddings ae
         USING articles a
         WHERE ae.article_id = a.id AND a.status = 'withdrawn'`
      );
      await executeRawSQL(
        `DELETE FROM query_cache qc
         WHERE EXISTS (
           SELECT 1 FROM articles a
           WHERE a.status = 'withdrawn' AND a.id = ANY(qc.articles_cited)
         )`
      );
    });
  },
);

export const monitorArticleFreshness = inngest.createFunction(
  {
    id: 'monitor-article-freshness',
    concurrency: { limit: 1 },
    retries: 2,
    triggers: [{ cron: '0 3 * * 1' }],
    onFailure: async ({ error }: { error: unknown }) => {
      Sentry.captureException(error, { tags: { inngest_function: 'monitor-article-freshness' } });
    },
  },
  async ({ step }) => {
    await step.run('refresh-freshness-rpc', async () => {
      const sb = createServerClient();
      const { error } = await sb.rpc('refresh_article_freshness');
      if (error) throw new Error(error.message);

      // Single set-based SQL delete avoids N+1 connection storms on PG_POOL_MAX=5
      await executeRawSQL(
        `DELETE FROM query_cache qc
         WHERE EXISTS (
           SELECT 1 FROM articles a
           WHERE a.freshness_status = 'outdated' AND a.id = ANY(qc.articles_cited)
         )`
      );
    });
  },
);

/**
 * Daily storage hygiene & GDPR Privacy Policy §8 retention job (04:00 UTC).
 * - Prunes expired 24h query_cache entries to keep Supabase database usage lean
 * - Prunes stale unverified creator_applications older than 7 days past expiry
 * - Anonymizes search_queries older than 24 months while preserving aggregate royalty audit logs
 */
export const cleanupExpiredDataAndRetention = inngest.createFunction(
  {
    id: 'cleanup-expired-data-and-retention',
    concurrency: { limit: 1 },
    retries: 2,
    triggers: [{ cron: '0 4 * * *' }],
    onFailure: async ({ error }: { error: unknown }) => {
      Sentry.captureException(error, {
        tags: { inngest_function: 'cleanup-expired-data-and-retention' },
      });
    },
  },
  async ({ step }) => {
    const expiredCacheDeleted = await step.run('prune-expired-query-cache', async () => {
      const res = await executeRawSQL(`DELETE FROM query_cache WHERE expires_at <= NOW()`);
      return res?.rowCount ?? 0;
    });

    const staleAppsDeleted = await step.run('prune-stale-creator-applications', async () => {
      const res = await executeRawSQL(
        `DELETE FROM creator_applications
         WHERE status = 'pending_verification'
           AND expires_at <= NOW() - INTERVAL '7 days'`
      );
      return res?.rowCount ?? 0;
    });

    const queriesAnonymized = await step.run('enforce-24-month-query-retention', async () => {
      const res = await executeRawSQL(
        `UPDATE search_queries
         SET query_text = '[archived]',
             response_text = NULL,
             user_id = NULL
         WHERE created_at < NOW() - INTERVAL '24 months'
           AND query_text NOT IN ('[archived]', '[deleted]')`
      );
      return res?.rowCount ?? 0;
    });

    return {
      status: 'completed',
      expiredCacheDeleted,
      staleAppsDeleted,
      queriesAnonymized,
    };
  },
);
