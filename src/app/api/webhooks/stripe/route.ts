import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { apiCreditTransactions, processedWebhookEvents, users } from '@/db/schema';
import { isValidUuid } from '@/lib/auth/request';
import { verifyStripeSignature } from '@/lib/stripe-webhook';

type StripeObject = Record<string, unknown>;

interface StripeEvent {
  id: string;
  type: string;
  created?: number;
  data?: {
    object?: StripeObject;
  };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asMetadata(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

async function fetchSubscriptionPeriodEnd(subscriptionId: string): Promise<Date | null> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return null;

  try {
    const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Bearer ${stripeKey}` },
    });
    if (!res.ok) return null;
    const sub = (await res.json()) as StripeObject;
    const periodEnd = asNumber(sub.current_period_end);
    return periodEnd ? new Date(periodEnd * 1000) : null;
  } catch {
    return null;
  }
}

async function updateUserSubscriptionTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  opts: {
    userId?: string | null;
    customerId?: string | null;
    subscriptionId?: string | null;
    subscriptionStatus: string;
    email?: string | null;
    tier: 'pro' | 'free';
    proExpiresAt: Date | null;
    eventTime: Date;
  }
) {
  const now = new Date();
  const baseSet = {
    subscriptionTier: opts.tier,
    proExpiresAt: opts.proExpiresAt,
    billingProvider: 'stripe',
    subscriptionStatus: opts.subscriptionStatus,
    ...(opts.customerId ? { stripeCustomerId: opts.customerId } : {}),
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

  const lookupCond = opts.subscriptionId
    ? eq(users.providerSubscriptionId, opts.subscriptionId)
    : opts.customerId
      ? eq(users.stripeCustomerId, opts.customerId)
      : opts.email
        ? eq(users.email, opts.email)
        : null;

  if (!lookupCond) return;

  const [existing] = await tx
    .select({ id: users.id, lastBillingEventAt: users.lastBillingEventAt })
    .from(users)
    .where(lookupCond)
    .limit(1);

  if (existing && (!existing.lastBillingEventAt || existing.lastBillingEventAt <= opts.eventTime)) {
    await tx.update(users).set(baseSet).where(eq(users.id, existing.id));
  }
}

export async function POST(request: NextRequest) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return NextResponse.json(
      { error: 'STRIPE_WEBHOOK_SECRET is not configured.' },
      { status: 503 }
    );
  }

  const rawBody = await request.text();
  const signature = request.headers.get('stripe-signature');

  if (!verifyStripeSignature(rawBody, signature, webhookSecret)) {
    return NextResponse.json({ error: 'Invalid Stripe webhook signature.' }, { status: 400 });
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(rawBody) as StripeEvent;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload.' }, { status: 400 });
  }

  const obj = event.data?.object ?? {};
  const metadata = asMetadata(obj.metadata);
  const eventTime =
    typeof event.created === 'number' && Number.isFinite(event.created)
      ? new Date(event.created * 1000)
      : new Date();
  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const eventId = event.id || `${event.type}:${payloadHash.slice(0, 24)}`;

  try {
    // Pre-fetch subscription period end outside DB transaction if needed
    let preFetchedExpiresAt: Date | null = null;
    if (event.type === 'checkout.session.completed' && metadata.type !== 'api_credit_topup') {
      const subId = asString(obj.subscription);
      preFetchedExpiresAt = subId ? await fetchSubscriptionPeriodEnd(subId) : null;
    }

    const outcome = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .insert(processedWebhookEvents)
        .values({
          provider: 'stripe',
          eventId,
          eventType: event.type,
          payloadHash,
        })
        .onConflictDoNothing()
        .returning({ id: processedWebhookEvents.id });

      if (!claimed) {
        return { duplicate: true };
      }

      switch (event.type) {
        case 'checkout.session.completed': {
          const paymentStatus = asString(obj.payment_status);
          if (paymentStatus && paymentStatus !== 'paid' && paymentStatus !== 'no_payment_required') {
            break;
          }
          const userId = metadata.userId || asString(obj.client_reference_id);
          const sessionId = asString(obj.id);
          const paymentIntentId = asString(obj.payment_intent);

          if (metadata.type === 'api_credit_topup') {
            const amountCents = Number(metadata.amountCents || 0);
            if (userId && isValidUuid(userId) && Number.isFinite(amountCents) && amountCents > 0) {
              const idempotencyKey = sessionId || (paymentIntentId ? `pi:${paymentIntentId}` : null);
              const existingTx = idempotencyKey
                ? await tx
                    .select({ id: apiCreditTransactions.id })
                    .from(apiCreditTransactions)
                    .where(eq(apiCreditTransactions.stripeSessionId, idempotencyKey))
                    .limit(1)
                : [];

              if (existingTx.length === 0) {
                const floored = Math.floor(amountCents);
                const [updatedUser] = await tx
                  .update(users)
                  .set({
                    apiCreditBalanceCents: sql`${users.apiCreditBalanceCents} + ${floored}`,
                    updatedAt: new Date(),
                  })
                  .where(eq(users.id, userId))
                  .returning({ balance: users.apiCreditBalanceCents });

                if (updatedUser) {
                  await tx.insert(apiCreditTransactions).values({
                    userId,
                    amountCents: floored,
                    balanceAfterCents: updatedUser.balance,
                    txType: 'topup',
                    description: paymentIntentId
                      ? `Stripe wallet top-up ($${(floored / 100).toFixed(2)}) [${paymentIntentId}]`
                      : `Stripe wallet top-up ($${(floored / 100).toFixed(2)})`,
                    stripeSessionId: idempotencyKey,
                  });
                }
              }
            }
            break;
          }

          const customerId = asString(obj.customer);
          const customerDetails =
            obj.customer_details && typeof obj.customer_details === 'object'
              ? (obj.customer_details as StripeObject)
              : null;
          const email = asString(obj.customer_email) || asString(customerDetails?.email);
          const subscriptionId = asString(obj.subscription);
          const billingCycle = metadata.billingCycle === 'annual' ? 'annual' : 'monthly';
          const expiresAt =
            preFetchedExpiresAt ||
            new Date(Date.now() + (billingCycle === 'annual' ? 365 : 30) * 24 * 60 * 60 * 1000);

          await updateUserSubscriptionTx(tx, {
            userId,
            customerId,
            subscriptionId,
            subscriptionStatus: 'active',
            email,
            tier: 'pro',
            proExpiresAt: expiresAt,
            eventTime,
          });
          break;
        }

        case 'customer.subscription.updated': {
          const status = asString(obj.status) || 'updated';
          const customerId = asString(obj.customer);
          const subscriptionId = asString(obj.id);
          const userId = metadata.userId || null;
          const periodEnd = asNumber(obj.current_period_end);

          if (status === 'active' || status === 'trialing') {
            await updateUserSubscriptionTx(tx, {
              userId,
              customerId,
              subscriptionId,
              subscriptionStatus: status,
              tier: 'pro',
              proExpiresAt: periodEnd ? new Date(periodEnd * 1000) : null,
              eventTime,
            });
          } else if (status === 'canceled' || status === 'unpaid' || status === 'incomplete_expired') {
            await updateUserSubscriptionTx(tx, {
              userId,
              customerId,
              subscriptionId,
              subscriptionStatus: status,
              tier: 'free',
              proExpiresAt: null,
              eventTime,
            });
          }
          break;
        }

        case 'customer.subscription.deleted': {
          await updateUserSubscriptionTx(tx, {
            userId: metadata.userId || null,
            customerId: asString(obj.customer),
            subscriptionId: asString(obj.id),
            subscriptionStatus: 'canceled',
            tier: 'free',
            proExpiresAt: null,
            eventTime,
          });
          break;
        }

        case 'charge.refunded':
        case 'charge.dispute.created': {
          const customerId = asString(obj.customer);
          const chargeId = asString(obj.id) || asString(obj.charge);
          const paymentIntentId = asString(obj.payment_intent);
          const invoiceId = asString(obj.invoice);
          const amountRefunded = asNumber(obj.amount_refunded) || asNumber(obj.amount);
          const refundKey = chargeId ? `stripe_${event.type}:${chargeId}` : null;

          if (customerId) {
            const [userRow] = await tx
              .select({ id: users.id, apiCreditBalanceCents: users.apiCreditBalanceCents })
              .from(users)
              .where(eq(users.stripeCustomerId, customerId))
              .limit(1);

            if (userRow && refundKey) {
              const piLookup = paymentIntentId ? `pi:${paymentIntentId}` : null;
              const [topupTx] = paymentIntentId
                ? await tx
                    .select({ id: apiCreditTransactions.id, amountCents: apiCreditTransactions.amountCents })
                    .from(apiCreditTransactions)
                    .where(
                      sql`(${apiCreditTransactions.stripeSessionId} = ${piLookup} OR ${apiCreditTransactions.description} LIKE ${'%[' + paymentIntentId + ']%'}) AND ${apiCreditTransactions.txType} = 'topup'`
                    )
                    .limit(1)
                : [];

              if (topupTx && amountRefunded && amountRefunded > 0) {
                const [already] = await tx
                  .select({ id: apiCreditTransactions.id })
                  .from(apiCreditTransactions)
                  .where(eq(apiCreditTransactions.stripeSessionId, refundKey))
                  .limit(1);

                if (!already) {
                  const deductCents = Math.min(topupTx.amountCents, Math.floor(amountRefunded));
                  const [updatedUser] = await tx
                    .update(users)
                    .set({
                      apiCreditBalanceCents: sql`GREATEST(0, ${users.apiCreditBalanceCents} - ${deductCents})`,
                      updatedAt: new Date(),
                    })
                    .where(eq(users.id, userRow.id))
                    .returning({ balance: users.apiCreditBalanceCents });

                  if (updatedUser) {
                    await tx.insert(apiCreditTransactions).values({
                      userId: userRow.id,
                      amountCents: -deductCents,
                      balanceAfterCents: updatedUser.balance,
                      txType: event.type === 'charge.dispute.created' ? 'dispute' : 'refund',
                      description: `Stripe ${event.type} wallet reversal`,
                      stripeSessionId: refundKey,
                    });
                  }
                }
              } else if (invoiceId || event.type === 'charge.dispute.created') {
                // Full subscription refund or dispute: downgrade Pro entitlement
                await updateUserSubscriptionTx(tx, {
                  userId: userRow.id,
                  customerId,
                  subscriptionStatus: event.type === 'charge.dispute.created' ? 'disputed' : 'refunded',
                  tier: 'free',
                  proExpiresAt: null,
                  eventTime,
                });
              }
            }
          }
          break;
        }

        case 'invoice.payment_failed': {
          console.warn('[Stripe Webhook] Invoice payment failed for customer:', asString(obj.customer));
          break;
        }

        default:
          break;
      }

      return { duplicate: false };
    });

    return NextResponse.json({ received: true, ...outcome });
  } catch (err) {
    console.error('[Stripe Webhook] Handler error:', err);
    return NextResponse.json({ error: 'Webhook processing failed.' }, { status: 500 });
  }
}
