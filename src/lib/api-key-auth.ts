import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, gte, lt, or, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { apiCreditTransactions, apiKeys, users } from '@/db/schema';
import { extractClientIp, isRateLimited, toValidInet } from '@/lib/rate-limit';

export type ApiScope = 'ground:read' | 'chat:write' | 'mcp:read';

export const FREE_MONTHLY_QUOTA = 500;
export const FREE_HOURLY_LIMIT = 3;
export const PRO_MONTHLY_QUOTA = 1000;
export const PRO_HOURLY_LIMIT = 10;
export const PAYG_HOURLY_LIMIT = 120;
export const API_REQUEST_COST_CENTS = 1; // $0.01 per Pay-As-You-Go API call
export const INACTIVITY_DISABLE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function extractApiKeyFromRequest(request: NextRequest): string {
  const authHeader = request.headers.get('authorization')?.trim() || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.startsWith('vlm_live_')) return token;
  }
  const xKey = request.headers.get('x-api-key')?.trim() || '';
  return xKey.startsWith('vlm_live_') ? xKey : '';
}

export function resolvePlanLimits(opts: {
  subscriptionTier: string;
  proExpiresAt: Date | null;
  keyTier: string;
  now?: Date;
}): {
  plan: 'free' | 'pro' | 'payg';
  monthlyLimit: number | null;
  hourlyLimit: number;
} {
  const now = opts.now ?? new Date();
  if (opts.keyTier === 'payg') {
    return { plan: 'payg', monthlyLimit: null, hourlyLimit: PAYG_HOURLY_LIMIT };
  }
  const isPro =
    opts.subscriptionTier === 'pro' && (!opts.proExpiresAt || opts.proExpiresAt > now);
  if (isPro) {
    return { plan: 'pro', monthlyLimit: PRO_MONTHLY_QUOTA, hourlyLimit: PRO_HOURLY_LIMIT };
  }
  return { plan: 'free', monthlyLimit: FREE_MONTHLY_QUOTA, hourlyLimit: FREE_HOURLY_LIMIT };
}

export interface AuthenticatedApiKey {
  keyId: string;
  keyPrefix: string;
  userId: string;
  plan: 'free' | 'pro' | 'payg';
  billedToWallet: boolean;
  requestsUsed: number;
  monthlyLimit: number | null;
  hourlyUsed: number;
  hourlyLimit: number;
  creditBalanceCents: number;
  headers: Record<string, string>;
}

/**
 * Authenticates a `vlm_live_...` key and atomically meters quota/wallet inside a single
 * database transaction, preventing TOCTOU burst bypasses and partial wallet/ledger writes.
 */
export async function authenticateAndMeterApiKey(
  request: NextRequest,
  requiredScope: ApiScope
): Promise<{ error: NextResponse } | { auth: AuthenticatedApiKey }> {
  const rawKey = extractApiKeyFromRequest(request);
  if (!rawKey) {
    return {
      error: NextResponse.json(
        { error: 'Missing or invalid API key. Pass Authorization: Bearer vlm_live_...' },
        { status: 401 }
      ),
    };
  }

  const clientIp = extractClientIp(request);

  // Pre-auth IP rate limit protects PostgreSQL connection pool from bogus vlm_live_ floods (VLM-2-01)
  if (await isRateLimited(`api-key:ip:${clientIp}`, 120, { failClosedOnRedisError: true })) {
    return {
      error: NextResponse.json(
        { error: 'Too many API requests from this IP. Please slow down.' },
        { status: 429, headers: { 'Retry-After': '60' } }
      ),
    };
  }

  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const now = new Date();
  const currentHourStart = new Date(Math.floor(now.getTime() / (60 * 60 * 1000)) * 60 * 60 * 1000);
  const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

  const txResult = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        key: apiKeys,
        user: {
          id: users.id,
          isActive: users.isActive,
          subscriptionTier: users.subscriptionTier,
          proExpiresAt: users.proExpiresAt,
          lastSignIn: users.lastSignIn,
          apiCreditBalanceCents: users.apiCreditBalanceCents,
        },
      })
      .from(apiKeys)
      .innerJoin(users, eq(apiKeys.userId, users.id))
      .where(eq(apiKeys.keyHash, keyHash))
      .for('update', { of: apiKeys })
      .limit(1);

    if (!row) {
      return { error: NextResponse.json({ error: 'API key not found.' }, { status: 401 }) };
    }

    const { key, user } = row;
    if (!user.isActive) {
      return { error: NextResponse.json({ error: 'Account is suspended.' }, { status: 403 }) };
    }

    const activityDates = [user.lastSignIn, key.createdAt].filter(
      (d): d is Date => d instanceof Date && !Number.isNaN(d.getTime())
    );
    const lastActivityAt =
      activityDates.length > 0
        ? new Date(Math.max(...activityDates.map((d) => d.getTime())))
        : now;
    if (now.getTime() - lastActivityAt.getTime() > INACTIVITY_DISABLE_MS) {
      if (key.isActive) {
        await tx
          .update(apiKeys)
          .set({ isActive: false, disabledReason: 'inactive_account_30d' })
          .where(eq(apiKeys.id, key.id));
      }
      return {
        error: NextResponse.json(
          {
            error:
              'API key disabled: this account has not signed in within the last 30 days. Sign in to VeraLM to re-activate your key.',
            code: 'inactive_account_30d',
          },
          { status: 401 }
        ),
      };
    }

    if (!key.isActive) {
      return {
        error: NextResponse.json(
          {
            error:
              key.disabledReason === 'inactive_account_30d'
                ? 'API key disabled due to 30+ days of account inactivity. Re-enable it in /developers.'
                : 'API key is disabled or revoked.',
          },
          { status: 401 }
        ),
      };
    }

    if (key.expiresAt && key.expiresAt <= now) {
      return { error: NextResponse.json({ error: 'API key has expired.' }, { status: 401 }) };
    }

    if (Array.isArray(key.scopes) && !key.scopes.includes(requiredScope)) {
      return {
        error: NextResponse.json(
          { error: `API key lacks required scope: ${requiredScope}` },
          { status: 403 }
        ),
      };
    }

    if (Array.isArray(key.allowedIps) && key.allowedIps.length > 0 && !key.allowedIps.includes(clientIp)) {
      return {
        error: NextResponse.json(
          { error: 'Request IP is not authorized for this API key.' },
          { status: 403 }
        ),
      };
    }

    const limits = resolvePlanLimits({
      subscriptionTier: user.subscriptionTier,
      proExpiresAt: user.proExpiresAt,
      keyTier: key.tier,
      now,
    });

    const hourThreshold = new Date(now.getTime() - 60 * 60 * 1000);
    const effectiveHourlyExpr = sql<number>`CASE WHEN ${apiKeys.hourlyWindowStart} <= ${hourThreshold} THEN 0 ELSE ${apiKeys.hourlyRequestsUsed} END`;
    const effectiveMonthlyExpr = sql<number>`CASE WHEN ${apiKeys.quotaResetAt} <= ${now} THEN 0 ELSE ${apiKeys.requestsUsed} END`;

    // 1. Try atomic plan-quota increment first (if not PAYG-only)
    if (limits.plan !== 'payg') {
      const planWhere = [
        eq(apiKeys.id, key.id),
        eq(apiKeys.isActive, true),
        sql`(${effectiveHourlyExpr}) < ${limits.hourlyLimit}`,
      ];
      if (limits.monthlyLimit !== null) {
        planWhere.push(sql`(${effectiveMonthlyExpr}) < ${limits.monthlyLimit}`);
      }

      const [metered] = await tx
        .update(apiKeys)
        .set({
          hourlyRequestsUsed: sql`(${effectiveHourlyExpr}) + 1`,
          hourlyWindowStart: sql`CASE WHEN ${apiKeys.hourlyWindowStart} <= ${hourThreshold} THEN ${currentHourStart} ELSE ${apiKeys.hourlyWindowStart} END`,
          requestsUsed: sql`(${effectiveMonthlyExpr}) + 1`,
          quotaResetAt: sql`CASE WHEN ${apiKeys.quotaResetAt} <= ${now} THEN ${nextMonthStart} ELSE ${apiKeys.quotaResetAt} END`,
          lastUsedAt: now,
          lastUsedIp: toValidInet(clientIp),
        })
        .where(and(...planWhere))
        .returning({
          requestsUsed: apiKeys.requestsUsed,
          hourlyRequestsUsed: apiKeys.hourlyRequestsUsed,
        });

      if (metered) {
        return {
          auth: {
            keyId: key.id,
            keyPrefix: key.keyPrefix,
            userId: user.id,
            plan: limits.plan,
            billedToWallet: false,
            requestsUsed: metered.requestsUsed,
            monthlyLimit: limits.monthlyLimit,
            hourlyUsed: metered.hourlyRequestsUsed,
            hourlyLimit: limits.hourlyLimit,
            creditBalanceCents: user.apiCreditBalanceCents,
          },
        };
      }
      // Do NOT overflow to wallet billing if the hourly burst cap was hit while monthly quota remains
      const currentHourlyUsed =
        key.hourlyWindowStart && key.hourlyWindowStart > hourThreshold ? key.hourlyRequestsUsed : 0;
      if (currentHourlyUsed >= limits.hourlyLimit) {
        return {
          error: NextResponse.json(
            {
              error: `Hourly rate limit reached (${limits.hourlyLimit} requests/hour on ${limits.plan} plan).`,
              code: 'hourly_rate_limit_exceeded',
            },
            { status: 429 }
          ),
        };
      }
    }

    // 2. PAYG or wallet overflow (monthly quota exhausted): atomically check burst cap + deduct wallet + write ledger
    const [meteredPayg] = await tx
      .update(apiKeys)
      .set({
        hourlyRequestsUsed: sql`(${effectiveHourlyExpr}) + 1`,
        hourlyWindowStart: sql`CASE WHEN ${apiKeys.hourlyWindowStart} <= ${hourThreshold} THEN ${currentHourStart} ELSE ${apiKeys.hourlyWindowStart} END`,
        requestsUsed: sql`(${effectiveMonthlyExpr}) + 1`,
        quotaResetAt: sql`CASE WHEN ${apiKeys.quotaResetAt} <= ${now} THEN ${nextMonthStart} ELSE ${apiKeys.quotaResetAt} END`,
        lastUsedAt: now,
        lastUsedIp: toValidInet(clientIp),
      })
      .where(
        and(
          eq(apiKeys.id, key.id),
          eq(apiKeys.isActive, true),
          sql`(${effectiveHourlyExpr}) < ${PAYG_HOURLY_LIMIT}`
        )
      )
      .returning({
        requestsUsed: apiKeys.requestsUsed,
        hourlyRequestsUsed: apiKeys.hourlyRequestsUsed,
      });

    if (!meteredPayg) {
      return {
        error: NextResponse.json(
          { error: `Hourly burst rate limit (${PAYG_HOURLY_LIMIT}/hour) reached.` },
          { status: 429, headers: { 'Retry-After': '3600' } }
        ),
      };
    }

    const [deducted] = await tx
      .update(users)
      .set({
        apiCreditBalanceCents: sql`${users.apiCreditBalanceCents} - ${API_REQUEST_COST_CENTS}`,
        updatedAt: now,
      })
      .where(
        and(
          eq(users.id, user.id),
          eq(users.isActive, true),
          gte(users.apiCreditBalanceCents, API_REQUEST_COST_CENTS)
        )
      )
      .returning({ balance: users.apiCreditBalanceCents });

    if (!deducted) {
      // Throw inside transaction to roll back key counter increment cleanly
      throw new Error(limits.plan === 'payg' ? 'INSUFFICIENT_WALLET' : 'QUOTA_EXCEEDED_NO_WALLET');
    }

    await tx.insert(apiCreditTransactions).values({
      userId: user.id,
      amountCents: -API_REQUEST_COST_CENTS,
      balanceAfterCents: deducted.balance,
      txType: 'api_usage',
      description: `API request (${key.keyPrefix}...)`,
    });

    return {
      auth: {
        keyId: key.id,
        keyPrefix: key.keyPrefix,
        userId: user.id,
        plan: limits.plan,
        billedToWallet: true,
        requestsUsed: meteredPayg.requestsUsed,
        monthlyLimit: limits.monthlyLimit,
        hourlyUsed: meteredPayg.hourlyRequestsUsed,
        hourlyLimit: PAYG_HOURLY_LIMIT,
        creditBalanceCents: deducted.balance,
      },
    };
  }).catch((err: unknown) => {
    if (err instanceof Error && err.message === 'INSUFFICIENT_WALLET') {
      return {
        error: NextResponse.json(
          { error: 'Insufficient API wallet balance. Load funds in /developers to continue.' },
          { status: 402 }
        ),
      };
    }
    if (err instanceof Error && err.message === 'QUOTA_EXCEEDED_NO_WALLET') {
      return {
        error: NextResponse.json(
          { error: 'Plan quota reached. Upgrade to Pro or load API credits in /developers for overflow.' },
          { status: 429, headers: { 'Retry-After': '3600' } }
        ),
      };
    }
    throw err;
  });

  if (!('auth' in txResult) || !txResult.auth) {
    return { error: txResult.error! };
  }
  const authInfo = txResult.auth;

  const headers: Record<string, string> = {
    'Cache-Control': 'private, no-store',
    'X-RateLimit-Limit-Hour': String(authInfo.hourlyLimit),
    'X-RateLimit-Remaining-Hour': String(Math.max(0, authInfo.hourlyLimit - authInfo.hourlyUsed)),
    'X-RateLimit-Limit-Month':
      authInfo.monthlyLimit === null ? 'unlimited' : String(authInfo.monthlyLimit),
    'X-RateLimit-Remaining-Month':
      authInfo.monthlyLimit === null
        ? 'unlimited'
        : String(Math.max(0, authInfo.monthlyLimit - authInfo.requestsUsed)),
    'X-Credit-Balance-Cents': String(authInfo.creditBalanceCents),
  };

  return { auth: { ...authInfo, headers } };
}
