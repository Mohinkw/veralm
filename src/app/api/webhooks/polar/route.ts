import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { apiCreditTransactions, apiKeys, processedWebhookEvents, users } from '@/db/schema';
import { isValidUuid } from '@/lib/auth/request';
import { verifyPolarWebhookSignature } from '@/lib/polar-webhook';

type PolarObj = Record<string, unknown>;

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asMetadata(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as PolarObj)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

function resolvePolarEventTime(event: { timestamp?: unknown; data?: PolarObj }, webhookTs: string | null): Date {
  const candidates = [
    event.data?.modified_at,
    event.data?.updated_at,
    event.data?.created_at,
    event.timestamp,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      const parsed = new Date(cand);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
  }
  const tsNum = Number(webhookTs);
  return Number.isFinite(tsNum) && tsNum > 0 ? new Date(tsNum * 1000) : new Date();
}

async function setProTierTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  opts: {
    userId?: string | null;
    email?: string | null;
    subscriptionId?: string | null;
    subscriptionStatus: string;
    tier: 'pro' | 'free';
    proExpiresAt: Date | null;
    eventTime: Date;
    allowProviderSwitch?: boolean;
  }
) {
  const now = new Date();
  const baseSet = {
    subscriptionTier: opts.tier,
    proExpiresAt: opts.proExpiresAt,
    billingProvider: 'polar',
    subscriptionStatus: opts.subscriptionStatus,
    ...(opts.subscriptionId ? { providerSubscriptionId: opts.subscriptionId } : {}),
    lastBillingEventAt: opts.eventTime,
    updatedAt: now,
  };

  let existing:
    | {
        id: string;
        isActive: boolean;
        lastBillingEventAt: Date | null;
        billingProvider: string | null;
        providerSubscriptionId: string | null;
      }
    | undefined;

  if (opts.userId && isValidUuid(opts.userId)) {
    [existing] = await tx
      .select({
        id: users.id,
        isActive: users.isActive,
        lastBillingEventAt: users.lastBillingEventAt,
        billingProvider: users.billingProvider,
        providerSubscriptionId: users.providerSubscriptionId,
      })
      .from(users)
      .where(eq(users.id, opts.userId))
      .limit(1);
  } else if (opts.subscriptionId || opts.email) {
    const cond = opts.subscriptionId
      ? eq(users.providerSubscriptionId, opts.subscriptionId)
      : eq(users.email, opts.email!);
    [existing] = await tx
      .select({
        id: users.id,
        isActive: users.isActive,
        lastBillingEventAt: users.lastBillingEventAt,
        billingProvider: users.billingProvider,
        providerSubscriptionId: users.providerSubscriptionId,
      })
      .from(users)
      .where(cond)
      .limit(1);
  }

  if (!existing) {
    if (opts.tier === 'pro' && opts.userId && isValidUuid(opts.userId)) {
      await tx
        .insert(users)
        .values({
          id: opts.userId,
          email: opts.email || `${opts.userId}@veralm.user`,
          role: 'creator',
          isActive: true,
          ...baseSet,
        })
        .onConflictDoNothing();
    }
    return;
  }

  if (!existing.isActive && opts.tier === 'pro') {
    return;
  }

  if (existing.lastBillingEventAt && existing.lastBillingEventAt > opts.eventTime) {
    return;
  }

  if (!opts.allowProviderSwitch) {
    if (existing.billingProvider && existing.billingProvider !== 'polar') {
      return;
    }
    if (
      existing.providerSubscriptionId &&
      opts.subscriptionId &&
      existing.providerSubscriptionId !== opts.subscriptionId
    ) {
      return;
    }
  }

  await tx.update(users).set(baseSet).where(eq(users.id, existing.id));
}

export async function POST(request: NextRequest) {
  const secret = process.env.POLAR_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: 'POLAR_WEBHOOK_SECRET is not configured.' },
      { status: 503 }
    );
  }

  const rawBody = await request.text();
  const webhookId = request.headers.get('webhook-id');
  const webhookTs = request.headers.get('webhook-timestamp');
  const valid = verifyPolarWebhookSignature(
    rawBody,
    {
      id: webhookId,
      timestamp: webhookTs,
      signature: request.headers.get('webhook-signature'),
    },
    secret
  );

  if (!valid) {
    return NextResponse.json({ error: 'Invalid Polar webhook signature.' }, { status: 400 });
  }

  let event: { type?: string; timestamp?: unknown; data?: PolarObj };
  try {
    event = JSON.parse(rawBody) as { type?: string; timestamp?: unknown; data?: PolarObj };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload.' }, { status: 400 });
  }

  const data = event.data ?? {};
  const metadata = asMetadata(data.metadata);
  const customer =
    data.customer && typeof data.customer === 'object' ? (data.customer as PolarObj) : {};
  const userId = metadata.userId || asString(customer.external_id) || asString(data.customer_external_id);
  const email = asString(customer.email) || asString(data.customer_email);
  const subscriptionId = asString(data.id);
  const periodEndStr = asString(data.current_period_end);
  const periodEnd = periodEndStr ? new Date(periodEndStr) : null;

  const eventTime = resolvePolarEventTime(event, webhookTs);
  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const eventId = webhookId || `${event.type || 'unknown'}:${payloadHash}`;
  if (!webhookId) console.warn('[Polar Webhook] Missing webhook id; using payload-hash fallback (VLM-3-01).');

  try {
    const outcome = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .insert(processedWebhookEvents)
        .values({
          provider: 'polar',
          eventId,
          eventType: event.type || 'unknown',
          payloadHash,
        })
        .onConflictDoNothing()
        .returning({ id: processedWebhookEvents.id });

      if (!claimed) {
        return { duplicate: true };
      }

      switch (event.type) {
        case 'subscription.active':
        case 'subscription.created': {
          const status = asString(data.status) || 'active';
          if (event.type === 'subscription.active' || status === 'active' || status === 'trialing') {
            await setProTierTx(tx, {
              userId,
              email,
              subscriptionId,
              subscriptionStatus: status,
              tier: 'pro',
              proExpiresAt:
                periodEnd && !Number.isNaN(periodEnd.getTime())
                  ? periodEnd
                  : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
              eventTime,
              allowProviderSwitch: true,
            });
          }
          break;
        }

        case 'subscription.updated': {
          const status = asString(data.status) || 'updated';
          if (status === 'active' || status === 'trialing') {
            await setProTierTx(tx, {
              userId,
              email,
              subscriptionId,
              subscriptionStatus: status,
              tier: 'pro',
              proExpiresAt:
                periodEnd && !Number.isNaN(periodEnd.getTime())
                  ? periodEnd
                  : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
              eventTime,
            });
          } else if (status === 'canceled' || status === 'past_due') {
            const stillActive = Boolean(
              periodEnd && !Number.isNaN(periodEnd.getTime()) && periodEnd.getTime() > Date.now()
            );
            await setProTierTx(tx, {
              userId,
              email,
              subscriptionId,
              subscriptionStatus: status,
              tier: stillActive ? 'pro' : 'free',
              proExpiresAt: stillActive ? periodEnd : null,
              eventTime,
            });
          } else if (status === 'revoked' || status === 'unpaid') {
            await setProTierTx(tx, {
              userId,
              email,
              subscriptionId,
              subscriptionStatus: status,
              tier: 'free',
              proExpiresAt: null,
              eventTime,
            });
          }
          break;
        }

        case 'subscription.canceled': {
          const stillActive = Boolean(
            periodEnd && !Number.isNaN(periodEnd.getTime()) && periodEnd.getTime() > Date.now()
          );
          await setProTierTx(tx, {
            userId,
            email,
            subscriptionId,
            subscriptionStatus: 'canceled',
            tier: stillActive ? 'pro' : 'free',
            proExpiresAt: stillActive ? periodEnd : null,
            eventTime,
          });
          break;
        }

        case 'subscription.revoked': {
          await setProTierTx(tx, {
            userId,
            email,
            subscriptionId,
            subscriptionStatus: 'revoked',
            tier: 'free',
            proExpiresAt: null,
            eventTime,
          });
          break;
        }

        case 'order.paid':
        case 'order.created': {
          const isPaid =
            event.type === 'order.paid' ||
            data.paid === true ||
            asString(data.status) === 'paid';
          if (!isPaid || metadata.type !== 'api_credit_topup') break;

          const orderId = asString(data.id);
          const currency = asString(data.currency)?.toLowerCase() ?? null;
          // Prefer Polar pre-tax net_amount so MoR sales tax/VAT is never credited as API wallet balance (VLM-3-06)
          const settledCents =
            asNumber(data.net_amount) ?? asNumber(data.subtotal_amount) ?? asNumber(data.amount);

          if (
            currency === 'usd' &&
            userId &&
            isValidUuid(userId) &&
            settledCents !== null &&
            settledCents > 0 &&
            orderId
          ) {
            const idempotencyKey = `polar:${orderId}`;
            const [existingTx] = await tx
              .select({ id: apiCreditTransactions.id })
              .from(apiCreditTransactions)
              .where(eq(apiCreditTransactions.stripeSessionId, idempotencyKey))
              .limit(1);

            if (!existingTx) {
              const amountCents = Math.floor(settledCents);
              const [updatedUser] = await tx
                .insert(users)
                .values({
                  id: userId,
                  email: email || `${userId}@veralm.user`,
                  role: 'creator',
                  isActive: true,
                  apiCreditBalanceCents: amountCents,
                  updatedAt: new Date(),
                })
                .onConflictDoUpdate({
                  target: users.id,
                  set: {
                    apiCreditBalanceCents: sql`${users.apiCreditBalanceCents} + ${amountCents}`,
                    updatedAt: new Date(),
                  },
                })
                .returning({ balance: users.apiCreditBalanceCents });

              if (updatedUser) {
                await tx.insert(apiCreditTransactions).values({
                  userId,
                  amountCents,
                  balanceAfterCents: updatedUser.balance,
                  txType: 'topup',
                  description: `Polar wallet top-up ($${(amountCents / 100).toFixed(2)})`,
                  stripeSessionId: idempotencyKey,
                  paymentIntentId: orderId,
                  provider: 'polar',
                  providerEventId: eventId,
                });
              }
            }
          }
          break;
        }

        case 'order.refunded': {
          const orderId = asString(data.id);
          const subId = asString(data.subscription_id);
          if (subId) {
            await setProTierTx(tx, {
              userId,
              email,
              subscriptionId: subId,
              subscriptionStatus: 'refunded',
              tier: 'free',
              proExpiresAt: null,
              eventTime,
            });
          } else if (orderId) {
            const origKey = `polar:${orderId}`;
            const [origTx] = await tx
              .select({ userId: apiCreditTransactions.userId, amountCents: apiCreditTransactions.amountCents })
              .from(apiCreditTransactions)
              .where(eq(apiCreditTransactions.stripeSessionId, origKey))
              .limit(1);

            if (origTx && origTx.amountCents > 0) {
              const totalRefundedCents = Math.floor(
                asNumber(data.refunded_amount) ?? origTx.amountCents
              );
              const reversals = await tx
                .select({
                  amountCents: apiCreditTransactions.amountCents,
                  requestedAmountCents: apiCreditTransactions.requestedAmountCents,
                })
                .from(apiCreditTransactions)
                .where(
                  and(
                    eq(apiCreditTransactions.paymentIntentId, orderId),
                    eq(apiCreditTransactions.txType, 'refund')
                  )
                );
              // Track cumulative requested refund cents so deficit refunds never double-deduct future topups (VLM-3-02)
              const alreadyReversed = reversals.reduce(
                (sum, r) => sum + Math.abs(Number(r.requestedAmountCents ?? r.amountCents ?? 0)),
                0
              );
              const targetReverse = Math.min(origTx.amountCents, totalRefundedCents);
              const deltaCents = Math.max(0, targetReverse - alreadyReversed);

              if (deltaCents > 0) {
                const [existingUser] = await tx
                  .select({ balance: users.apiCreditBalanceCents })
                  .from(users)
                  .where(eq(users.id, origTx.userId))
                  .for('update')
                  .limit(1);

                const currentBalance = existingUser?.balance ?? 0;
                const actualDeducted = Math.min(currentBalance, deltaCents);
                const deficitCents = Math.max(0, deltaCents - actualDeducted);

                const [updatedUser] = await tx
                  .update(users)
                  .set({
                    apiCreditBalanceCents: sql`GREATEST(0, ${users.apiCreditBalanceCents} - ${actualDeducted})`,
                    updatedAt: new Date(),
                  })
                  .where(eq(users.id, origTx.userId))
                  .returning({ balance: users.apiCreditBalanceCents });

                if (updatedUser) {
                  await tx.insert(apiCreditTransactions).values({
                    userId: origTx.userId,
                    amountCents: -actualDeducted,
                    requestedAmountCents: deltaCents,
                    balanceAfterCents: updatedUser.balance,
                    txType: 'refund',
                    description: `Polar order refund (${orderId}, requested ${deltaCents}c${deficitCents > 0 ? `, deficit=${deficitCents}c` : ''})`,
                    paymentIntentId: orderId,
                    provider: 'polar',
                    providerRefundId: `polar_refund:${orderId}:${targetReverse}`,
                    providerEventId: eventId,
                  });

                  if (deficitCents > 0) {
                    await tx
                      .update(apiKeys)
                      .set({ isActive: false, disabledReason: 'chargeback_deficit' })
                      .where(eq(apiKeys.userId, origTx.userId));
                  }
                }
              }
            }
          }
          break;
        }

        default:
          break;
      }

      return { duplicate: false };
    });

    return NextResponse.json({ received: true, ...outcome });
  } catch (err) {
    console.error('[Polar Webhook] Error:', err);
    return NextResponse.json({ error: 'Webhook processing failed.' }, { status: 500 });
  }
}
