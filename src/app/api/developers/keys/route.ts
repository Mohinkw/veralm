import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { apiCreditTransactions, apiKeys, users } from '@/db/schema';
import {
  FREE_HOURLY_LIMIT,
  FREE_MONTHLY_QUOTA,
  PAYG_HOURLY_LIMIT,
  PRO_HOURLY_LIMIT,
  PRO_MONTHLY_QUOTA,
} from '@/lib/api-key-auth';
import { bearerToken, isValidUuid, parseJsonObject, requireUser } from '@/lib/auth/request';
import { isRateLimited } from '@/lib/rate-limit';
import { createServerClient } from '@/lib/supabase';
import { createApiKeySchema, parseWithSchema, updateApiKeySchema } from '@/lib/validation/schemas';

async function touchUserLastSignIn(userId: string, email: string | null) {
  const now = new Date();
  await db
    .insert(users)
    .values({
      id: userId,
      email: email || `${userId}@veralm.user`,
      role: 'creator',
      lastSignIn: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: users.id,
      set: { lastSignIn: now, updatedAt: now },
    });
}

export async function GET(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`dev-keys:get:${auth.user.id}`, 60)) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 });
  }

  try {
    const [[accountRow], keys, transactions] = await Promise.all([
      db
        .select({
          subscriptionTier: users.subscriptionTier,
          proExpiresAt: users.proExpiresAt,
          apiCreditBalanceCents: users.apiCreditBalanceCents,
          isActive: users.isActive,
          lastSignIn: users.lastSignIn,
        })
        .from(users)
        .where(eq(users.id, auth.user.id))
        .limit(1),
      db
        .select({
          id: apiKeys.id,
          name: apiKeys.name,
          keyPrefix: apiKeys.keyPrefix,
          tier: apiKeys.tier,
          monthlyQuota: apiKeys.monthlyQuota,
          requestsUsed: apiKeys.requestsUsed,
          hourlyRequestsUsed: apiKeys.hourlyRequestsUsed,
          scopes: apiKeys.scopes,
          allowedIps: apiKeys.allowedIps,
          expiresAt: apiKeys.expiresAt,
          lastUsedIp: apiKeys.lastUsedIp,
          disabledReason: apiKeys.disabledReason,
          isActive: apiKeys.isActive,
          lastUsedAt: apiKeys.lastUsedAt,
          createdAt: apiKeys.createdAt,
        })
        .from(apiKeys)
        .where(eq(apiKeys.userId, auth.user.id))
        .orderBy(desc(apiKeys.createdAt))
        .limit(20),
      db
        .select({
          id: apiCreditTransactions.id,
          amountCents: apiCreditTransactions.amountCents,
          balanceAfterCents: apiCreditTransactions.balanceAfterCents,
          txType: apiCreditTransactions.txType,
          description: apiCreditTransactions.description,
          createdAt: apiCreditTransactions.createdAt,
        })
        .from(apiCreditTransactions)
        .where(eq(apiCreditTransactions.userId, auth.user.id))
        .orderBy(desc(apiCreditTransactions.createdAt))
        .limit(15),
    ]);

    const now = new Date();
    const isPro =
      accountRow?.subscriptionTier === 'pro' &&
      (!accountRow.proExpiresAt || accountRow.proExpiresAt > now);

    return NextResponse.json(
      {
        keys,
        transactions,
        account: {
          plan: isPro ? 'pro' : 'free',
          creditBalanceCents: accountRow?.apiCreditBalanceCents ?? 0,
          hourlyLimit: isPro ? PRO_HOURLY_LIMIT : FREE_HOURLY_LIMIT,
          monthlyLimit: isPro ? PRO_MONTHLY_QUOTA : FREE_MONTHLY_QUOTA,
          paygHourlyLimit: PAYG_HOURLY_LIMIT,
          lastSignIn: accountRow?.lastSignIn ?? now,
        },
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Developer Keys GET] Error:', err);
    return NextResponse.json({ error: 'Could not load API keys.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`dev-keys:user:${auth.user.id}`, 20, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many API key requests. Please wait a minute.' }, { status: 429 });
  }

  // Enforce verified account before minting API keys
  const token = bearerToken(request);
  if (token) {
    const sb = createServerClient();
    const { data } = await sb.auth.getUser(token);
    const sbUser = data.user;
    if (!sbUser || (!sbUser.email_confirmed_at && !sbUser.confirmed_at)) {
      return NextResponse.json(
        { error: 'Please verify your account email before generating API keys.' },
        { status: 403 }
      );
    }
  }

  const parsedJson = await parseJsonObject(request);
  if ('error' in parsedJson) return parsedJson.error;

  const validated = parseWithSchema(createApiKeySchema, parsedJson.data);
  if ('error' in validated) return validated.error;
  const input = validated.data;

  const rawName = input.name;
  const allowedIps = input.allowedIps;
  const scopes = input.scopes;
  const expiresAt =
    typeof input.expiresInDays === 'number'
      ? new Date(Date.now() + Math.floor(input.expiresInDays) * 24 * 60 * 60 * 1000)
      : null;

  try {
    await touchUserLastSignIn(auth.user.id, auth.user.email);

    const [accountRow] = await db
      .select({
        subscriptionTier: users.subscriptionTier,
        proExpiresAt: users.proExpiresAt,
        apiCreditBalanceCents: users.apiCreditBalanceCents,
        isActive: users.isActive,
      })
      .from(users)
      .where(eq(users.id, auth.user.id))
      .limit(1);

    if (accountRow && !accountRow.isActive) {
      return NextResponse.json({ error: 'Suspended accounts cannot create API keys.' }, { status: 403 });
    }

    const now = new Date();
    const isPro =
      accountRow?.subscriptionTier === 'pro' &&
      (!accountRow.proExpiresAt || accountRow.proExpiresAt > now);
    const requestedTier = input.tier === 'payg' ? 'payg' : isPro ? 'pro' : 'free';

    if (requestedTier === 'payg' && (accountRow?.apiCreditBalanceCents ?? 0) <= 0) {
      return NextResponse.json(
        { error: 'Load funds into your Pay-As-You-Go API wallet before creating a Paid API key.' },
        { status: 402 }
      );
    }

    // 192-bit high-entropy key with detectable prefix for secret scanners
    const rawKey = `vlm_live_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = rawKey.slice(0, 16);
    const monthlyQuota =
      requestedTier === 'payg' ? 0 : requestedTier === 'pro' ? PRO_MONTHLY_QUOTA : FREE_MONTHLY_QUOTA;
    const nextMonthReset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

    const created = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${auth.user.id}))`);

      const [deficitKey] = await tx
        .select({ id: apiKeys.id })
        .from(apiKeys)
        .where(
          and(
            eq(apiKeys.userId, auth.user.id),
            eq(apiKeys.disabledReason, 'chargeback_deficit')
          )
        )
        .limit(1);

      if (deficitKey) {
        return { chargebackLocked: true as const };
      }

      const disputeRows = await tx
        .select({
          txType: apiCreditTransactions.txType,
          providerRefundId: apiCreditTransactions.providerRefundId,
          description: apiCreditTransactions.description,
        })
        .from(apiCreditTransactions)
        .where(
          and(
            eq(apiCreditTransactions.userId, auth.user.id),
            sql`${apiCreditTransactions.txType} IN ('dispute', 'refund', 'adjustment')`
          )
        );
      const wonIds = new Set(
        disputeRows
          .filter((r) => r.txType === 'adjustment' && r.providerRefundId?.startsWith('dp_won:'))
          .map((r) => r.providerRefundId!.slice('dp_won:'.length))
      );
      const hasOpenDispute = disputeRows.some(
        (r) =>
          (r.txType === 'dispute' &&
            (!r.providerRefundId?.startsWith('dp:') ||
              !wonIds.has(r.providerRefundId.slice('dp:'.length)))) ||
          (r.txType === 'refund' && Boolean(r.description?.includes('deficit=')))
      );
      if (hasOpenDispute) {
        return { chargebackLocked: true as const };
      }

      const existing = await tx
        .select({ id: apiKeys.id })
        .from(apiKeys)
        .where(and(eq(apiKeys.userId, auth.user.id), eq(apiKeys.isActive, true)));

      if (existing.length >= 10) {
        return { limitReached: true as const };
      }

      const [row] = await tx
        .insert(apiKeys)
        .values({
          userId: auth.user.id,
          name: rawName,
          keyHash,
          keyPrefix,
          tier: requestedTier,
          monthlyQuota,
          scopes,
          allowedIps,
          expiresAt,
          quotaResetAt: nextMonthReset,
          hourlyWindowStart: new Date(Math.floor(now.getTime() / (60 * 60 * 1000)) * 60 * 60 * 1000),
        })
        .returning({
          id: apiKeys.id,
          name: apiKeys.name,
          keyPrefix: apiKeys.keyPrefix,
          tier: apiKeys.tier,
          monthlyQuota: apiKeys.monthlyQuota,
          requestsUsed: apiKeys.requestsUsed,
          scopes: apiKeys.scopes,
          allowedIps: apiKeys.allowedIps,
          expiresAt: apiKeys.expiresAt,
          isActive: apiKeys.isActive,
          createdAt: apiKeys.createdAt,
        });
      return { row };
    });

    if ('chargebackLocked' in created) {
      return NextResponse.json(
        { error: 'Account has an unresolved chargeback deficit and cannot create new API keys.' },
        { status: 403 }
      );
    }

    if ('limitReached' in created || !created.row) {
      return NextResponse.json(
        { error: 'Maximum of 10 active API keys reached. Revoke an unused key first.' },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { key: created.row, rawKey },
      { status: 201, headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Developer Keys POST] Error:', err);
    return NextResponse.json({ error: 'Could not create API key.' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`dev-keys:user:${auth.user.id}`, 20, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many API key requests. Please wait a minute.' }, { status: 429 });
  }

  const parsedJson = await parseJsonObject(request);
  if ('error' in parsedJson) return parsedJson.error;

  const validated = parseWithSchema(updateApiKeySchema, parsedJson.data);
  if ('error' in validated) return validated.error;
  const input = validated.data;
  const id = input.id;

  try {
    await touchUserLastSignIn(auth.user.id, auth.user.email);

    const updates: Record<string, unknown> = {};
    let rotatedRawKey: string | undefined;

    if (typeof input.isActive === 'boolean') {
      updates.isActive = input.isActive;
      updates.disabledReason = input.isActive ? null : 'manual';
    }
    if (input.allowedIps !== undefined) {
      updates.allowedIps = input.allowedIps;
    }
    if (input.scopes !== undefined) {
      updates.scopes = input.scopes;
    }
    if (input.rotate === true) {
      rotatedRawKey = `vlm_live_${crypto.randomBytes(24).toString('hex')}`;
      updates.keyHash = crypto.createHash('sha256').update(rotatedRawKey).digest('hex');
      updates.keyPrefix = rotatedRawKey.slice(0, 16);
      updates.isActive = true;
      updates.disabledReason = null;
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: 'No valid update fields supplied.' }, { status: 400 });
    }

    const txResult = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${auth.user.id}))`);

      const [existingKey] = await tx
        .select({
          id: apiKeys.id,
          isActive: apiKeys.isActive,
          disabledReason: apiKeys.disabledReason,
        })
        .from(apiKeys)
        .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, auth.user.id)))
        .limit(1);

      if (!existingKey) return { notFound: true as const };

      const touchesStatusOrKey = typeof input.isActive === 'boolean' || input.rotate === true;
      const userRecoverableReasons = new Set(['manual', 'inactive_account_30d']);
      if (
        touchesStatusOrKey &&
        existingKey.disabledReason &&
        !userRecoverableReasons.has(existingKey.disabledReason)
      ) {
        return {
          forbidden: `This key is suspended (${existingKey.disabledReason}) and cannot be modified or reactivated by the user.`,
        };
      }

      const wantsReactivate = input.isActive === true || input.rotate === true;
      if (wantsReactivate && !existingKey.isActive) {
        const activeRows = await tx
          .select({ id: apiKeys.id })
          .from(apiKeys)
          .where(and(eq(apiKeys.userId, auth.user.id), eq(apiKeys.isActive, true)));
        if (activeRows.length >= 10) {
          return { limitReached: true as const };
        }
      }

      const [updated] = await tx
        .update(apiKeys)
        .set(updates)
        .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, auth.user.id)))
        .returning({
          id: apiKeys.id,
          name: apiKeys.name,
          keyPrefix: apiKeys.keyPrefix,
          tier: apiKeys.tier,
          isActive: apiKeys.isActive,
          disabledReason: apiKeys.disabledReason,
          scopes: apiKeys.scopes,
          allowedIps: apiKeys.allowedIps,
        });

      return { updated };
    });

    if ('notFound' in txResult) {
      return NextResponse.json({ error: 'API key not found.' }, { status: 404 });
    }
    if ('forbidden' in txResult) {
      return NextResponse.json({ error: txResult.forbidden }, { status: 403 });
    }
    if ('limitReached' in txResult) {
      return NextResponse.json(
        { error: 'Maximum of 10 active API keys reached. Revoke an unused key first.' },
        { status: 400 }
      );
    }
    if (!txResult.updated) {
      return NextResponse.json({ error: 'API key not found.' }, { status: 404 });
    }

    return NextResponse.json(
      { key: txResult.updated, ...(rotatedRawKey ? { rawKey: rotatedRawKey } : {}) },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Developer Keys PATCH] Error:', err);
    return NextResponse.json({ error: 'Could not update API key.' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`dev-keys:user:${auth.user.id}`, 20, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many API key requests. Please wait a minute.' }, { status: 429 });
  }

  const id = request.nextUrl.searchParams.get('id')?.trim() || '';
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Valid key id is required.' }, { status: 400 });
  }

  try {
    const delResult = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${auth.user.id}))`);

      const [existingKey] = await tx
        .select({ id: apiKeys.id, disabledReason: apiKeys.disabledReason })
        .from(apiKeys)
        .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, auth.user.id)))
        .limit(1);

      if (!existingKey) return { notFound: true as const };

      if (
        existingKey.disabledReason &&
        existingKey.disabledReason !== 'manual' &&
        existingKey.disabledReason !== 'inactive_account_30d'
      ) {
        return {
          forbidden: `This key is locked (${existingKey.disabledReason}) and cannot be deleted by the user.`,
        };
      }

      await tx.delete(apiKeys).where(and(eq(apiKeys.id, id), eq(apiKeys.userId, auth.user.id)));
      return { revoked: true as const };
    });

    if ('notFound' in delResult) {
      return NextResponse.json({ error: 'API key not found.' }, { status: 404 });
    }
    if ('forbidden' in delResult) {
      return NextResponse.json({ error: delResult.forbidden }, { status: 403 });
    }

    return NextResponse.json({ revoked: true, id });
  } catch (err) {
    console.error('[Developer Keys DELETE] Error:', err);
    return NextResponse.json({ error: 'Could not revoke API key.' }, { status: 500 });
  }
}
