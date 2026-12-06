import * as Sentry from '@sentry/nextjs';
import { executeRawSQL } from '@/db/client';
import { createServerClient } from '@/lib/supabase';
import { inngest } from './client';

export const completeArticleWithdrawals = inngest.createFunction(
  {
    id: 'complete-article-withdrawals',
    concurrency: { limit: 1 },
    retries: 2,
    triggers: [{ cron: '*/15 * * * *' }],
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

      const { data: outdatedArticles } = await sb
        .from('articles')
        .select('id')
        .eq('freshness_status', 'outdated')
        .limit(500);

      if (outdatedArticles && outdatedArticles.length > 0) {
        const { invalidateQueryCacheForArticle } = await import('@/lib/ai');
        await Promise.allSettled(
          outdatedArticles.map((a) => invalidateQueryCacheForArticle(a.id))
        );
      }
    });
  },
);
