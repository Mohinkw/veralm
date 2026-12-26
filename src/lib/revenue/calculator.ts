export interface PostRevenueInput {
  articleId: string;
  creatorId: string;
  views: number;
  grossAdRevenue: number;
  queryContributions?: number;
  contributionWeightSum?: number;
  minimumPayout?: number;
}

export interface PostRevenueAllocation {
  articleId: string;
  creatorId: string;
  views: number;
  grossAdRevenue: number;
  grossCitationRevenue?: number;
  allocatedServerCost: number;
  platformFee: number;
  creatorNetEarnings: number;
}

export interface CreatorRevenueSummary {
  creatorId: string;
  articleCount: number;
  totalViews: number;
  totalQueryContributions: number;
  totalContributionWeight: number;
  grossEarnings: number;
  allocatedServerCost: number;
  platformFee: number;
  netEarnings: number;
  sharePct: number;
  status: 'confirmed' | 'below_threshold';
}

export interface PeriodRevenueDistribution {
  totalGrossAdRevenue: number;
  totalSubscriptionApiRevenue: number;
  totalServerCost: number;
  totalPlatformFee: number;
  totalCreatorPool: number;
  creatorPoolPct: number;
  posts: PostRevenueAllocation[];
  creators: CreatorRevenueSummary[];
}

export interface RevenueDistributionOptions {
  subscriptionRevenueUsd?: number;
  apiRevenueUsd?: number;
}

export const DEFAULT_PLATFORM_FEE_RATE = 0.1; // 10% platform fee -> 90% creator pool
const MICRO_SCALE = 10000; // $0.0001 precision (matches decimal(12, 4))

function toMicro(usd: number): number {
  return Math.max(0, Math.round(usd * MICRO_SCALE));
}

function fromMicro(micro: number): number {
  return micro / MICRO_SCALE;
}

/**
 * Largest-remainder integer allocation so distributed micro-cent parts always sum
 * strictly to `totalMicro` with zero floating-point drift.
 */
function allocateMicroByWeights(totalMicro: number, weights: number[]): number[] {
  const n = weights.length;
  if (n === 0 || totalMicro <= 0) return new Array(n).fill(0);
  const totalWeight = weights.reduce((s, w) => s + Math.max(0, w), 0);
  const safeWeights = totalWeight > 0 ? weights.map((w) => Math.max(0, w)) : new Array(n).fill(1);
  const denom = totalWeight > 0 ? totalWeight : n;

  const exact = safeWeights.map((w) => (totalMicro * w) / denom);
  const floors = exact.map((e) => Math.floor(e));
  let remainder = totalMicro - floors.reduce((s, f) => s + f, 0);

  const ranked = exact
    .map((e, idx) => ({ idx, frac: e - floors[idx] }))
    .sort((a, b) => b.frac - a.frac);

  for (let i = 0; i < ranked.length && remainder > 0; i++) {
    floors[ranked[i].idx] += 1;
    remainder -= 1;
  }

  return floors;
}

/**
 * Distributes period revenue strictly from the net distributable pool using exact
 * micro-cent ($0.0001) largest-remainder accounting:
 *   NetDistributablePool = MAX(0, GrossAd + Subscription + API - InfrastructureCosts)
 *   CreatorPool = (1 - platformFeeRate) * NetDistributablePool
 */
export function calculateRevenueDistribution(
  posts: PostRevenueInput[],
  totalServerCost: number,
  platformFeeRate = DEFAULT_PLATFORM_FEE_RATE,
  options?: RevenueDistributionOptions
): PeriodRevenueDistribution {
  const serverCostMicro = toMicro(Math.max(0, totalServerCost));
  const clampedFeeRate = Math.min(1, Math.max(0, platformFeeRate));
  const creatorRate = 1 - clampedFeeRate;

  const totalCitationWeight = posts.reduce(
    (sum, p) => sum + Math.max(0, p.contributionWeightSum ?? p.queryContributions ?? 0),
    0
  );
  const grossAdMicro = posts.reduce((sum, p) => sum + toMicro(Math.max(0, p.grossAdRevenue)), 0);
  const subApiMicro = toMicro(
    Math.max(0, (options?.subscriptionRevenueUsd ?? 0) + (options?.apiRevenueUsd ?? 0))
  );

  const combinedGrossMicro = grossAdMicro + subApiMicro;
  const netDistributableMicro = Math.max(0, combinedGrossMicro - serverCostMicro);

  const postWeights = posts.map((post) => {
    const grossAd = toMicro(Math.max(0, post.grossAdRevenue));
    const citWeight = Math.max(0, post.contributionWeightSum ?? post.queryContributions ?? 0);
    const citationShare = totalCitationWeight > 0 ? citWeight / totalCitationWeight : 0;
    const grossCitationMicro = subApiMicro * citationShare;
    return {
      post,
      grossAdMicro: grossAd,
      grossCitationMicro,
      totalGrossWeight: grossAd + grossCitationMicro,
    };
  });

  // Weight by combined gross contribution (GA4 ad revenue + citation-weighted subscription/API share)
  // so ad-only articles earn their fair share alongside cited articles (VLM-3-03).
  const totalGrossWeight = postWeights.reduce((sum, p) => sum + p.totalGrossWeight, 0);
  const hasEligibleContribution = totalGrossWeight > 0 || totalCitationWeight > 0;
  const targetCreatorPoolMicro = hasEligibleContribution
    ? Math.round(netDistributableMicro * creatorRate)
    : 0;
  const targetPlatformFeeMicro = netDistributableMicro - targetCreatorPoolMicro;

  const weightVector =
    totalGrossWeight > 0
      ? postWeights.map((p) => p.totalGrossWeight)
      : totalCitationWeight > 0
        ? postWeights.map((p) =>
            Math.max(0, p.post.contributionWeightSum ?? p.post.queryContributions ?? 0)
          )
        : postWeights.map(() => 0);
  const costAllocMicros = allocateMicroByWeights(serverCostMicro, weightVector);
  const feeAllocMicros = allocateMicroByWeights(targetPlatformFeeMicro, weightVector);
  const netAllocMicros = allocateMicroByWeights(targetCreatorPoolMicro, weightVector);

  const postAllocations: PostRevenueAllocation[] = postWeights.map((entry, idx) => ({
    articleId: entry.post.articleId,
    creatorId: entry.post.creatorId,
    views: Math.max(0, entry.post.views),
    grossAdRevenue: fromMicro(entry.grossAdMicro),
    grossCitationRevenue: fromMicro(Math.round(entry.grossCitationMicro)),
    allocatedServerCost: fromMicro(costAllocMicros[idx]),
    platformFee: fromMicro(feeAllocMicros[idx]),
    creatorNetEarnings: fromMicro(netAllocMicros[idx]),
  }));

  const creatorMap = new Map<
    string,
    {
      articleCount: number;
      totalViews: number;
      totalQueryContributions: number;
      totalContributionWeight: number;
      grossMicro: number;
      costMicro: number;
      feeMicro: number;
      netMicro: number;
      minimumPayout: number;
    }
  >();

  posts.forEach((post, idx) => {
    const current = creatorMap.get(post.creatorId) || {
      articleCount: 0,
      totalViews: 0,
      totalQueryContributions: 0,
      totalContributionWeight: 0,
      grossMicro: 0,
      costMicro: 0,
      feeMicro: 0,
      netMicro: 0,
      minimumPayout: post.minimumPayout ?? 50,
    };

    current.articleCount += 1;
    current.totalViews += Math.max(0, post.views);
    current.totalQueryContributions += Math.max(0, post.queryContributions ?? 0);
    current.totalContributionWeight += Math.max(
      0,
      post.contributionWeightSum ?? post.queryContributions ?? 0
    );
    current.grossMicro +=
      postWeights[idx].grossAdMicro + Math.round(postWeights[idx].grossCitationMicro);
    current.costMicro += costAllocMicros[idx];
    current.feeMicro += feeAllocMicros[idx];
    current.netMicro += netAllocMicros[idx];
    creatorMap.set(post.creatorId, current);
  });

  const creators: CreatorRevenueSummary[] = Array.from(creatorMap.entries()).map(
    ([creatorId, c]) => {
      const netEarnings = fromMicro(c.netMicro);
      const sharePct =
        targetCreatorPoolMicro > 0
          ? Math.round((c.netMicro / targetCreatorPoolMicro) * 1000000) / 10000
          : 0;

      return {
        creatorId,
        articleCount: c.articleCount,
        totalViews: c.totalViews,
        totalQueryContributions: c.totalQueryContributions,
        totalContributionWeight: Math.round(c.totalContributionWeight * 1000000) / 1000000,
        grossEarnings: fromMicro(c.grossMicro),
        allocatedServerCost: fromMicro(c.costMicro),
        platformFee: fromMicro(c.feeMicro),
        netEarnings,
        sharePct,
        status: netEarnings >= c.minimumPayout ? 'confirmed' : 'below_threshold',
      };
    }
  );

  return {
    totalGrossAdRevenue: fromMicro(grossAdMicro),
    totalSubscriptionApiRevenue: fromMicro(subApiMicro),
    totalServerCost: fromMicro(serverCostMicro),
    totalPlatformFee: fromMicro(targetPlatformFeeMicro),
    totalCreatorPool: fromMicro(targetCreatorPoolMicro),
    creatorPoolPct: Math.round(creatorRate * 10000) / 100,
    posts: postAllocations,
    creators,
  };
}
