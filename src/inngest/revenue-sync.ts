import * as Sentry from '@sentry/nextjs';
import { inngest } from './client';
import { db } from '@/db/client';
import {
  articleUsageEvents,
  articles,
  creatorEarnings,
  creatorProfiles,
  platformRevenue,
} from '@/db/schema';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import {
  calculateRevenueDistribution,
  type PostRevenueInput,
} from '@/lib/revenue/calculator';
import { fetchGa4ArticleRevenue } from '@/lib/revenue/ga4';

/**
 * Monthly revenue distribution cron (1st of each month at 05:00 UTC).
 * - Includes ALL articles that accrued eligible citations in revenuePeriod (even if later withdrawn)
 * - Uses summed contribution_weight from article_usage_events
 * - Locks platform_revenue atomically inside a transaction so closed/audited/paid rows are immutable
 */
export const syncMonthlyCreatorRevenue = inngest.createFunction(
  {
    id: 'sync-monthly-creator-revenue',
    concurrency: { limit: 1 },
    retries: 2,
    triggers: [{ cron: '0 5 1 * *' }],
    onFailure: async ({ error }: { error: unknown }) => {
      Sentry.captureException(error, { tags: { inngest_function: 'sync-monthly-creator-revenue' } });
    },
  },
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
          otherRevenue: platformRevenue.otherRevenue,
          adRevenue: platformRevenue.adRevenue,
          infrastructureCost: platformRevenue.infrastructureCost,
          aiInferenceCost: platformRevenue.aiInferenceCost,
          paymentProcessingCost: platformRevenue.paymentProcessingCost,
          plagiarismApiCost: platformRevenue.plagiarismApiCost,
          otherCosts: platformRevenue.otherCosts,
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

    const periodTopupUsd = await step.run('aggregate-api-topup-revenue', async () => {
      // Subtract full REQUESTED refunds/disputes so $0-clawback chargebacks are never distributed as revenue (VLM-3-03)
      const res = await db.execute(sql`
        SELECT COALESCE(SUM(
          CASE
            WHEN tx_type = 'topup' THEN amount_cents
            WHEN tx_type IN ('refund', 'dispute') THEN -COALESCE(requested_amount_cents, ABS(amount_cents))
            ELSE amount_cents
          END
        ), 0)::bigint AS total_cents
        FROM api_credit_transactions
        WHERE tx_type IN ('topup', 'refund', 'dispute', 'adjustment')
          AND to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') = ${revenuePeriod}
      `);
      const cents = Number((res.rows?.[0] as { total_cents?: string | number } | undefined)?.total_cents ?? 0);
      return Math.max(0, cents / 100);
    });

    const subscriptionRevenueUsd = Math.max(0, Number(existingPeriod?.subscriptionRevenue ?? 0) || 0);
    const existingAdRevenueUsd = Math.max(0, Number(existingPeriod?.adRevenue ?? 0) || 0);
    const existingOtherUsd = Math.max(0, Number(existingPeriod?.otherRevenue ?? 0) || 0);
    const existingApiUsd = Math.max(0, Number(existingPeriod?.enterpriseRevenue ?? 0) || 0);
    const apiRevenueUsd = existingApiUsd > 0 ? existingApiUsd : periodTopupUsd;

    if (
      ga4Rows.length === 0 &&
      existingAdRevenueUsd <= 0 &&
      subscriptionRevenueUsd <= 0 &&
      apiRevenueUsd <= 0 &&
      existingOtherUsd <= 0
    ) {
      return { status: 'skipped', revenuePeriod, reason: 'No ad, subscription, or API revenue for period' };
    }

    const existingInfra = Number(existingPeriod?.infrastructureCost ?? 0);
    const infraCost =
      Number.isFinite(existingInfra) && existingInfra > 0
        ? existingInfra
        : Number(process.env.MONTHLY_SERVER_COST_USD || '45');
    const aiCost = Math.max(0, Number(existingPeriod?.aiInferenceCost ?? 0) || 0);
    const paymentCost = Math.max(0, Number(existingPeriod?.paymentProcessingCost ?? 0) || 0);
    const plagiarismCost = Math.max(0, Number(existingPeriod?.plagiarismApiCost ?? 0) || 0);
    const otherCost = Math.max(0, Number(existingPeriod?.otherCosts ?? 0) || 0);
    const monthlyServerCost = infraCost + aiCost + paymentCost + plagiarismCost + otherCost;

    const distribution = await step.run('compute-and-persist-revenue', async () => {
      return await db.transaction(async (tx) => {
        // Re-verify period status atomically inside the transaction
        const [lockedPeriod] = await tx
          .select({ id: platformRevenue.id, status: platformRevenue.status })
          .from(platformRevenue)
          .where(eq(platformRevenue.revenuePeriod, revenuePeriod))
          .limit(1);

        if (lockedPeriod && (lockedPeriod.status === 'closed' || lockedPeriod.status === 'audited')) {
          return { skipped: true as const, revenuePeriod };
        }

        // Sum period-scoped citations & contribution weights across ALL articles cited in the period
        // (including articles later withdrawn so earned royalties remain payable).
        const periodCounts = await tx
          .select({
            articleId: articleUsageEvents.articleId,
            citedCount: sql<number>`count(*)::int`,
            weightSum: sql<string>`COALESCE(SUM(${articleUsageEvents.contributionWeight}), 0)::text`,
          })
          .from(articleUsageEvents)
          .where(
            and(
              eq(articleUsageEvents.revenuePeriod, revenuePeriod),
              eq(articleUsageEvents.wasCited, true)
            )
          )
          .groupBy(articleUsageEvents.articleId);

        const usageByArticle = new Map(
          periodCounts.map((c) => [
            c.articleId,
            { citedCount: c.citedCount, weightSum: Number(c.weightSum || 0) },
          ])
        );
        const ga4BySlug = new Map(ga4Rows.map((r) => [r.slug, r]));
        const citedIds = periodCounts.map((c) => c.articleId);
        const ga4Slugs = ga4Rows.map((r) => r.slug);

        const eligibleArticles =
          citedIds.length > 0 || ga4Slugs.length > 0
            ? await tx
                .select({
                  id: articles.id,
                  slug: articles.slug,
                  creatorId: articles.creatorId,
                  minimumPayout: creatorProfiles.minimumPayout,
                })
                .from(articles)
                .innerJoin(creatorProfiles, eq(articles.creatorId, creatorProfiles.id))
                .where(
                  citedIds.length > 0 && ga4Slugs.length > 0
                    ? sql`(${inArray(articles.id, citedIds)} OR ${inArray(articles.slug, ga4Slugs)})`
                    : citedIds.length > 0
                      ? inArray(articles.id, citedIds)
                      : inArray(articles.slug, ga4Slugs)
                )
            : [];

        const inputs: PostRevenueInput[] = [];
        for (const art of eligibleArticles) {
          const ga4 = ga4BySlug.get(art.slug);
          const usage = usageByArticle.get(art.id);
          if (!ga4 && (!usage || usage.citedCount <= 0)) continue;

          inputs.push({
            articleId: art.id,
            creatorId: art.creatorId,
            views: ga4?.views ?? 0,
            grossAdRevenue: ga4?.adRevenue ?? 0,
            queryContributions: usage?.citedCount ?? 0,
            contributionWeightSum:
              usage && usage.weightSum > 0 ? usage.weightSum : (usage?.citedCount ?? 0),
            minimumPayout: Number(art.minimumPayout || '50'),
          });
        }

        const result = calculateRevenueDistribution(inputs, monthlyServerCost, undefined, {
          subscriptionRevenueUsd:
            subscriptionRevenueUsd + existingOtherUsd + (ga4Rows.length === 0 ? existingAdRevenueUsd : 0),
          apiRevenueUsd,
        });
        const effectiveAdRevenueUsd = ga4Rows.length > 0 ? result.totalGrossAdRevenue : existingAdRevenueUsd;
        const combinedGrossRevenue =
          effectiveAdRevenueUsd + subscriptionRevenueUsd + apiRevenueUsd + existingOtherUsd;

        const now = new Date();
        // Keep status as 'calculating' until superadmin reviews subscription/cost entries and explicitly closes the period (VLM-3-03)
        const [revRow] = await tx
          .insert(platformRevenue)
          .values({
            revenuePeriod,
            subscriptionRevenue: subscriptionRevenueUsd.toFixed(4),
            enterpriseRevenue: apiRevenueUsd.toFixed(4),
            otherRevenue: existingOtherUsd.toFixed(4),
            adRevenue: effectiveAdRevenueUsd.toFixed(4),
            grossRevenue: combinedGrossRevenue.toFixed(4),
            infrastructureCost: infraCost.toFixed(4),
            aiInferenceCost: aiCost.toFixed(4),
            paymentProcessingCost: paymentCost.toFixed(4),
            plagiarismApiCost: plagiarismCost.toFixed(4),
            otherCosts: otherCost.toFixed(4),
            creatorPool: result.totalCreatorPool.toFixed(4),
            creatorPoolPct: result.creatorPoolPct.toFixed(2),
            status: 'calculating',
          })
          .onConflictDoUpdate({
            target: platformRevenue.revenuePeriod,
            where: sql`${platformRevenue.status} NOT IN ('closed', 'audited')`,
            set: {
              enterpriseRevenue: apiRevenueUsd.toFixed(4),
              otherRevenue: existingOtherUsd.toFixed(4),
              adRevenue: effectiveAdRevenueUsd.toFixed(4),
              grossRevenue: combinedGrossRevenue.toFixed(4),
              infrastructureCost: infraCost.toFixed(4),
              aiInferenceCost: aiCost.toFixed(4),
              paymentProcessingCost: paymentCost.toFixed(4),
              plagiarismApiCost: plagiarismCost.toFixed(4),
              otherCosts: otherCost.toFixed(4),
              creatorPool: result.totalCreatorPool.toFixed(4),
              creatorPoolPct: result.creatorPoolPct.toFixed(2),
              status: 'calculating',
              updatedAt: now,
            },
          })
          .returning({ id: platformRevenue.id });

        if (!revRow) {
          return { skipped: true as const, revenuePeriod };
        }

        const [settledRow] = await tx
          .select({ id: creatorEarnings.id })
          .from(creatorEarnings)
          .where(
            and(
              eq(creatorEarnings.revenuePeriod, revenuePeriod),
              sql`${creatorEarnings.status} IN ('paid', 'pending_payout')`
            )
          )
          .limit(1);

        if (settledRow) {
          return { skipped: true as const, revenuePeriod };
        }

        for (const c of result.creators) {
          await tx
            .insert(creatorEarnings)
            .values({
              creatorId: c.creatorId,
              revenuePeriod,
              platformRevenueId: revRow.id,
              totalQueryContributions: c.totalQueryContributions,
              totalContributionWeight: c.totalContributionWeight.toFixed(6),
              contributionSharePct: c.sharePct.toFixed(4),
              creatorGrossEarnings: c.grossEarnings.toFixed(4),
              creatorNetEarnings: c.netEarnings.toFixed(4),
              articleCount: c.articleCount,
              status: c.status,
              confirmedAt: c.status === 'confirmed' ? new Date() : null,
            })
            .onConflictDoUpdate({
              target: [creatorEarnings.creatorId, creatorEarnings.revenuePeriod],
              where: notInArray(creatorEarnings.status, ['paid', 'pending_payout']),
              set: {
                totalQueryContributions: c.totalQueryContributions,
                totalContributionWeight: c.totalContributionWeight.toFixed(6),
                contributionSharePct: c.sharePct.toFixed(4),
                creatorGrossEarnings: c.grossEarnings.toFixed(4),
                creatorNetEarnings: c.netEarnings.toFixed(4),
                articleCount: c.articleCount,
                status: c.status,
                confirmedAt: c.status === 'confirmed' ? new Date() : null,
                updatedAt: new Date(),
              },
            });
        }

        // Reset period attributed_revenue so re-runs are 100% idempotent
        await tx
          .update(articleUsageEvents)
          .set({ attributedRevenue: '0.0000' })
          .where(eq(articleUsageEvents.revenuePeriod, revenuePeriod));

        for (const p of result.posts) {
          if (p.creatorNetEarnings <= 0) continue;

          const [anchorEvent] = await tx
            .select({ id: articleUsageEvents.id })
            .from(articleUsageEvents)
            .where(
              and(
                eq(articleUsageEvents.articleId, p.articleId),
                eq(articleUsageEvents.revenuePeriod, revenuePeriod),
                eq(articleUsageEvents.wasCited, true)
              )
            )
            .limit(1);

          if (anchorEvent) {
            await tx
              .update(articleUsageEvents)
              .set({ attributedRevenue: p.creatorNetEarnings.toFixed(4) })
              .where(eq(articleUsageEvents.id, anchorEvent.id));
          }

          await tx
            .update(articles)
            .set({
              totalEarningsAttributed: sql`COALESCE((SELECT SUM(attributed_revenue) FROM article_usage_events WHERE article_id = ${p.articleId}), 0)`,
            })
            .where(eq(articles.id, p.articleId));
        }

        return {
          skipped: false as const,
          revenuePeriod,
          creatorPool: result.totalCreatorPool,
          creatorsUpdated: result.creators.length,
        };
      });
    });

    if (distribution.skipped) {
      return { status: 'skipped', revenuePeriod, reason: 'Closed concurrently' };
    }
    return { status: 'completed', ...distribution };
  }
);
