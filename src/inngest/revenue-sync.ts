import { inngest } from './client';
import { db } from '@/db/client';
import {
  articleUsageEvents,
  articles,
  creatorEarnings,
  creatorProfiles,
  platformRevenue,
} from '@/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import {
  calculateRevenueDistribution,
  type PostRevenueInput,
} from '@/lib/revenue/calculator';
import { fetchGa4ArticleRevenue } from '@/lib/revenue/ga4';

/**
 * Monthly revenue distribution cron (1st of each month at 05:00 UTC).
 * Uses period-scoped article_usage_events and optional GA4 ad metrics,
 * and refuses to overwrite already closed/audited periods.
 */
export const syncMonthlyCreatorRevenue = inngest.createFunction(
  { id: 'sync-monthly-creator-revenue', triggers: [{ cron: '0 5 1 * *' }] },
  async ({ step }) => {
    const now = new Date();
    const prevMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const prevMonthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    const revenuePeriod = `${prevMonthStart.getUTCFullYear()}-${String(prevMonthStart.getUTCMonth() + 1).padStart(2, '0')}`;
    const startDate = prevMonthStart.toISOString().slice(0, 10);
    const endDate = prevMonthEnd.toISOString().slice(0, 10);

    const [existingPeriod] = await step.run('check-period-status', async () => {
      return await db
        .select({
          id: platformRevenue.id,
          status: platformRevenue.status,
          subscriptionRevenue: platformRevenue.subscriptionRevenue,
          enterpriseRevenue: platformRevenue.enterpriseRevenue,
        })
        .from(platformRevenue)
        .where(eq(platformRevenue.revenuePeriod, revenuePeriod))
        .limit(1);
    });

    if (existingPeriod && (existingPeriod.status === 'closed' || existingPeriod.status === 'audited')) {
      return { status: 'skipped', revenuePeriod, reason: 'Period already closed/audited' };
    }

    const propertyId = process.env.GA4_PROPERTY_ID;
    const ga4Rows = propertyId
      ? await step.run('fetch-ga4-ad-revenue', async () => {
          return await fetchGa4ArticleRevenue({ propertyId, startDate, endDate });
        })
      : [];

    const subscriptionRevenueUsd = Math.max(0, Number(existingPeriod?.subscriptionRevenue ?? 0) || 0);
    const apiRevenueUsd = Math.max(0, Number(existingPeriod?.enterpriseRevenue ?? 0) || 0);

    if (ga4Rows.length === 0 && subscriptionRevenueUsd <= 0 && apiRevenueUsd <= 0) {
      return { status: 'skipped', revenuePeriod, reason: 'No ad, subscription, or API revenue for period' };
    }

    const monthlyServerCost = Number(process.env.MONTHLY_SERVER_COST_USD || '45');

    const distribution = await step.run('compute-and-persist-revenue', async () => {
      const dbArticles = await db
        .select({
          id: articles.id,
          slug: articles.slug,
          creatorId: articles.creatorId,
          minimumPayout: creatorProfiles.minimumPayout,
        })
        .from(articles)
        .innerJoin(creatorProfiles, eq(articles.creatorId, creatorProfiles.id))
        .where(eq(articles.status, 'approved'));

      // Query period-scoped citations instead of lifetime cumulative counters
      const periodCounts = await db
        .select({
          articleId: articleUsageEvents.articleId,
          citedCount: sql<number>`count(*)::int`,
        })
        .from(articleUsageEvents)
        .where(
          and(
            eq(articleUsageEvents.revenuePeriod, revenuePeriod),
            eq(articleUsageEvents.wasCited, true)
          )
        )
        .groupBy(articleUsageEvents.articleId);

      const citationsByArticle = new Map(periodCounts.map((c) => [c.articleId, c.citedCount]));
      const ga4BySlug = new Map(ga4Rows.map((r) => [r.slug, r]));

      const inputs: PostRevenueInput[] = [];
      for (const art of dbArticles) {
        const ga4 = ga4BySlug.get(art.slug);
        const periodCitations = citationsByArticle.get(art.id) ?? 0;
        if (!ga4 && periodCitations <= 0) continue;

        inputs.push({
          articleId: art.id,
          creatorId: art.creatorId,
          views: ga4?.views ?? 0,
          grossAdRevenue: ga4?.adRevenue ?? 0,
          queryContributions: periodCitations,
          minimumPayout: Number(art.minimumPayout || '50'),
        });
      }

      const result = calculateRevenueDistribution(inputs, monthlyServerCost, undefined, {
        subscriptionRevenueUsd,
        apiRevenueUsd,
      });
      const combinedGrossRevenue = result.totalGrossAdRevenue + result.totalSubscriptionApiRevenue;

      await db.transaction(async (tx) => {
        const [revRow] = await tx
          .insert(platformRevenue)
          .values({
            revenuePeriod,
            subscriptionRevenue: subscriptionRevenueUsd.toFixed(4),
            enterpriseRevenue: apiRevenueUsd.toFixed(4),
            adRevenue: result.totalGrossAdRevenue.toFixed(4),
            grossRevenue: combinedGrossRevenue.toFixed(4),
            infrastructureCost: result.totalServerCost.toFixed(4),
            creatorPool: result.totalCreatorPool.toFixed(4),
            creatorPoolPct: result.creatorPoolPct.toFixed(2),
            status: 'closed',
            closedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: platformRevenue.revenuePeriod,
            set: {
              adRevenue: result.totalGrossAdRevenue.toFixed(4),
              grossRevenue: combinedGrossRevenue.toFixed(4),
              infrastructureCost: result.totalServerCost.toFixed(4),
              creatorPool: result.totalCreatorPool.toFixed(4),
              creatorPoolPct: result.creatorPoolPct.toFixed(2),
              status: 'closed',
              closedAt: new Date(),
              updatedAt: new Date(),
            },
          })
          .returning({ id: platformRevenue.id });

        for (const c of result.creators) {
          await tx
            .insert(creatorEarnings)
            .values({
              creatorId: c.creatorId,
              revenuePeriod,
              platformRevenueId: revRow.id,
              totalQueryContributions: c.totalQueryContributions,
              contributionSharePct: c.sharePct.toFixed(4),
              creatorGrossEarnings: c.grossEarnings.toFixed(4),
              creatorNetEarnings: c.netEarnings.toFixed(4),
              articleCount: c.articleCount,
              status: c.status,
              confirmedAt: c.status === 'confirmed' ? new Date() : null,
            })
            .onConflictDoUpdate({
              target: [creatorEarnings.creatorId, creatorEarnings.revenuePeriod],
              set: {
                totalQueryContributions: c.totalQueryContributions,
                contributionSharePct: c.sharePct.toFixed(4),
                creatorGrossEarnings: c.grossEarnings.toFixed(4),
                creatorNetEarnings: c.netEarnings.toFixed(4),
                articleCount: c.articleCount,
                status: c.status,
                updatedAt: new Date(),
              },
            });
        }

        for (const p of result.posts) {
          if (p.creatorNetEarnings <= 0) continue;
          await tx
            .update(articles)
            .set({
              totalEarningsAttributed: sql`${articles.totalEarningsAttributed} + ${p.creatorNetEarnings.toFixed(4)}::numeric`,
            })
            .where(eq(articles.id, p.articleId));
        }
      });

      return {
        revenuePeriod,
        creatorPool: result.totalCreatorPool,
        creatorsUpdated: result.creators.length,
      };
    });

    return { status: 'completed', ...distribution };
  }
);
