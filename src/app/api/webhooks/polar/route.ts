import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, or, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { apiCreditTransactions, processedWebhookEvents, users } from '@/db/schema';
import { isValidUuid } from '@/lib/auth/request';
import { verifyPolarWebhookSignature } from '@/lib/polar-webhook';

type PolarObj = Record<string, unknown>;

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function asMetadata(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as PolarObj)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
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

  if (opts.userId && isValidUuid(opts.userId)) {
    const [existing] = await tx
      .select({ id: users.id, lastBillingEventAt: users.lastBillingEventAt })
      .from(users)
      .where(eq(users.id, opts.userId))
      .limit(1);

    if (existing?.lastBillingEventAt && existing.lastBillingEventAt > opts.eventTime) {
      return;
    }

    if (existing) {
      await tx.update(users).set(baseSet).where(eq(users.id, existing.id));
    } else if (opts.tier === 'pro') {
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

  if (opts.subscriptionId || opts.email) {
    const cond = opts.subscriptionId
      ? eq(users.providerSubscriptionId, opts.subscriptionId)
      : eq(users.email, opts.email!);
    const [existing] = await tx
      .select({ id: users.id, lastBillingEventAt: users.lastBillingEventAt })
      .from(users)
      .where(cond)
      .limit(1);

    if (existing && (!existing.lastBillingEventAt || existing.lastBillingEventAt <= opts.eventTime)) {
      await tx.update(users).set(baseSet).where(eq(users.id, existing.id));
    }
  }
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

  let event: { type?: string; data?: PolarObj };
  try {
    event = JSON.parse(rawBody) as { type?: string; data?: PolarObj };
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

  const tsNum = Number(webhookTs);
  const eventTime = Number.isFinite(tsNum) && tsNum > 0 ? new Date(tsNum * 1000) : new Date();
  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const eventId = webhookId || `${event.type || 'unknown'}:${payloadHash.slice(0, 24)}`;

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
          } else if (status === 'canceled') {
            const stillActive =
              Boolean(periodEnd && !Number.isNaN(periodEnd.getTime()) && periodEnd.getTime() > Date.now());
            await setProTierTx(tx, {
              userId,
              email,
              subscriptionId,
              subscriptionStatus: 'canceled',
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
          const rawAmount = Number(metadata.amountCents || data.amount || data.subtotal_amount || 0);
          if (userId && isValidUuid(userId) && Number.isFinite(rawAmount) && rawAmount > 0 && orderId) {
            const idempotencyKey = `polar:${orderId}`;
            const [existingTx] = await tx
              .select({ id: apiCreditTransactions.id })
              .from(apiCreditTransactions)
              .where(eq(apiCreditTransactions.stripeSessionId, idempotencyKey))
              .limit(1);

            if (!existingTx) {
              const amountCents = Math.floor(rawAmount);
              const [updatedUser] = await tx
                .update(users)
                .set({
                  apiCreditBalanceCents: sql`${users.apiCreditBalanceCents} + ${amountCents}`,
                  updatedAt: new Date(),
                })
                .where(eq(users.id, userId))
                .returning({ balance: users.apiCreditBalanceCents });

              if (updatedUser) {
                await tx.insert(apiCreditTransactions).values({
                  userId,
                  amountCents,
                  balanceAfterCents: updatedUser.balance,
                  txType: 'topup',
                  description: `Polar wallet top-up ($${(amountCents / 100).toFixed(2)})`,
                  stripeSessionId: idempotencyKey,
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
            const refundKey = `polar_refund:${orderId}`;
            const [origTx] = await tx
              .select({ userId: apiCreditTransactions.userId, amountCents: apiCreditTransactions.amountCents })
              .from(apiCreditTransactions)
              .where(eq(apiCreditTransactions.stripeSessionId, origKey))
              .limit(1);

            const [alreadyRefunded] = await tx
              .select({ id: apiCreditTransactions.id })
              .from(apiCreditTransactions)
              .where(eq(apiCreditTransactions.stripeSessionId, refundKey))
              .limit(1);

            if (origTx && origTx.amountCents > 0 && !alreadyRefunded) {
              const [updatedUser] = await tx
                .update(users)
                .set({
                  apiCreditBalanceCents: sql`GREATEST(0, ${users.apiCreditBalanceCents} - ${origTx.amountCents})`,
                  updatedAt: new Date(),
                })
                .where(eq(users.id, origTx.userId))
                .returning({ balance: users.apiCreditBalanceCents });

              if (updatedUser) {
                await tx.insert(apiCreditTransactions).values({
                  userId: origTx.userId,
                  amountCents: -origTx.amountCents,
                  balanceAfterCents: updatedUser.balance,
                  txType: 'refund',
                  description: `Polar order refund (${orderId})`,
                  stripeSessionId: refundKey,
                });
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
