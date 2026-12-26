import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { apiCreditTransactions, apiKeys, processedWebhookEvents, users } from '@/db/schema';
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

function extractSubscriptionPeriodEnd(sub: StripeObject): number | null {
  const topLevel = asNumber(sub.current_period_end);
  if (topLevel) return topLevel;
  const items = sub.items as StripeObject | undefined;
  const data = Array.isArray(items?.data) ? (items.data as StripeObject[]) : [];
  for (const item of data) {
    const itemEnd = asNumber(item?.current_period_end);
    if (itemEnd) return itemEnd;
  }
  return null;
}

async function fetchSubscriptionPeriodEnd(subscriptionId: string): Promise<Date | null> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return null;

  try {
    const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Bearer ${stripeKey}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const sub = (await res.json()) as StripeObject;
    const periodEnd = extractSubscriptionPeriodEnd(sub);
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
    proExpiresAt: Date | null | undefined;
    eventTime: Date;
    allowProviderSwitch?: boolean;
  }
) {
  const now = new Date();
  const baseSet = {
    subscriptionTier: opts.tier,
    ...(opts.proExpiresAt !== undefined ? { proExpiresAt: opts.proExpiresAt } : {}),
    billingProvider: 'stripe',
    subscriptionStatus: opts.subscriptionStatus,
    ...(opts.customerId ? { stripeCustomerId: opts.customerId } : {}),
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
  } else {
    const lookupCond = opts.subscriptionId
      ? eq(users.providerSubscriptionId, opts.subscriptionId)
      : opts.customerId
        ? eq(users.stripeCustomerId, opts.customerId)
        : opts.email
          ? eq(users.email, opts.email)
          : null;
    if (lookupCond) {
      [existing] = await tx
        .select({
          id: users.id,
          isActive: users.isActive,
          lastBillingEventAt: users.lastBillingEventAt,
          billingProvider: users.billingProvider,
          providerSubscriptionId: users.providerSubscriptionId,
        })
        .from(users)
        .where(lookupCond)
        .limit(1);
    }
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

  // Prevent stale Stripe events from wiping or hijacking an active subscription on another provider/subscription
  if (!opts.allowProviderSwitch) {
    if (existing.billingProvider && existing.billingProvider !== 'stripe') {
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
  const eventId = event.id || `${event.type}:${payloadHash}`;
  if (!event.id) console.warn('[Stripe Webhook] Missing provider event.id; using payload-hash fallback (VLM-3-01).');

  try {
    let preFetchedExpiresAt: Date | null = null;
    if (event.type === 'checkout.session.completed' && metadata.type !== 'api_credit_topup') {
      const subId = asString(obj.subscription);
      preFetchedExpiresAt = subId ? await fetchSubscriptionPeriodEnd(subId) : null;
    } else if (
      event.type === 'customer.subscription.updated' &&
      !extractSubscriptionPeriodEnd(obj)
    ) {
      const subId = asString(obj.id);
      preFetchedExpiresAt = subId ? await fetchSubscriptionPeriodEnd(subId) : null;
    }

    let resolvedDisputeCustomerId: string | null = null;
    let resolvedDisputeInvoiceId: string | null = null;
    let resolvedSubscriptionId: string | null = asString(obj.subscription);
    if (
      (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.closed') &&
      !asString(obj.customer)
    ) {
      const disputeChargeId = asString(obj.charge);
      const secretKey = process.env.STRIPE_SECRET_KEY;
      if (disputeChargeId && secretKey) {
        const chargeRes = await fetch(
          `https://api.stripe.com/v1/charges/${encodeURIComponent(disputeChargeId)}`,
          {
            headers: { Authorization: `Bearer ${secretKey}` },
            signal: AbortSignal.timeout(8_000),
          }
        );
        if (!chargeRes.ok && chargeRes.status !== 404) {
          throw new Error(`Stripe /v1/charges lookup failed (${chargeRes.status})`);
        }
        if (chargeRes.ok) {
          const chargeJson = (await chargeRes.json()) as StripeObject;
          resolvedDisputeCustomerId = asString(chargeJson.customer);
          resolvedDisputeInvoiceId = asString(chargeJson.invoice);
        }
      }
    }

    if (
      (event.type === 'charge.refunded' || event.type === 'charge.dispute.created') &&
      !resolvedSubscriptionId
    ) {
      const effInvoiceId = asString(obj.invoice) || resolvedDisputeInvoiceId;
      const secretKey = process.env.STRIPE_SECRET_KEY;
      if (effInvoiceId && secretKey) {
        const invRes = await fetch(
          `https://api.stripe.com/v1/invoices/${encodeURIComponent(effInvoiceId)}`,
          {
            headers: { Authorization: `Bearer ${secretKey}` },
            signal: AbortSignal.timeout(8_000),
          }
        );
        if (!invRes.ok && invRes.status !== 404) {
          throw new Error(`Stripe /v1/invoices lookup failed (${invRes.status})`);
        }
        if (invRes.ok) {
          const invJson = (await invRes.json()) as StripeObject;
          resolvedSubscriptionId = asString(invJson.subscription);
        }
      }
    }

    // Pre-fetch subscription period end for won subscription disputes outside db.transaction (VLM-3-04)
    let disputeWonRestoredExpiry: Date | null = null;
    if (event.type === 'charge.dispute.closed' && asString(obj.status) === 'won') {
      const disputeCustId = asString(obj.customer) || resolvedDisputeCustomerId;
      if (disputeCustId) {
        const [disputedUserPre] = await db
          .select({ providerSubscriptionId: users.providerSubscriptionId })
          .from(users)
          .where(eq(users.stripeCustomerId, disputeCustId))
          .limit(1);
        if (disputedUserPre?.providerSubscriptionId) {
          disputeWonRestoredExpiry = await fetchSubscriptionPeriodEnd(
            disputedUserPre.providerSubscriptionId
          );
        }
      }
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
          const customerId = asString(obj.customer);

          if (metadata.type === 'api_credit_topup') {
            const currency = asString(obj.currency)?.toLowerCase() ?? null;
            const amountCents = asNumber(obj.amount_total);

            if (
              currency === 'usd' &&
              userId &&
              isValidUuid(userId) &&
              amountCents !== null &&
              Number.isFinite(amountCents) &&
              amountCents > 0
            ) {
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
                const customerDetailsEmail =
                  obj.customer_details && typeof obj.customer_details === 'object'
                    ? asString((obj.customer_details as StripeObject).email)
                    : null;
                const fallbackEmail =
                  asString(obj.customer_email) || customerDetailsEmail || `${userId}@veralm.user`;

                const [updatedUser] = await tx
                  .insert(users)
                  .values({
                    id: userId,
                    email: fallbackEmail,
                    role: 'creator',
                    isActive: true,
                    apiCreditBalanceCents: floored,
                    ...(customerId ? { stripeCustomerId: customerId } : {}),
                    updatedAt: new Date(),
                  })
                  .onConflictDoUpdate({
                    target: users.id,
                    set: {
                      apiCreditBalanceCents: sql`${users.apiCreditBalanceCents} + ${floored}`,
                      ...(customerId ? { stripeCustomerId: customerId } : {}),
                      updatedAt: new Date(),
                    },
                  })
                  .returning({ balance: users.apiCreditBalanceCents });

                if (updatedUser) {
                  await tx.insert(apiCreditTransactions).values({
                    userId,
                    amountCents: floored,
                    balanceAfterCents: updatedUser.balance,
                    txType: 'topup',
                    description: `Stripe wallet top-up ($${(floored / 100).toFixed(2)})`,
                    stripeSessionId: idempotencyKey,
                    paymentIntentId,
                    provider: 'stripe',
                    providerEventId: eventId,
                  });
                }
              }
            }
            break;
          }

          const customerDetails =
            obj.customer_details && typeof obj.customer_details === 'object'
              ? (obj.customer_details as StripeObject)
              : null;
          const email = asString(obj.customer_email) || asString(customerDetails?.email);
          const subscriptionId = resolvedSubscriptionId;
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
            allowProviderSwitch: true,
          });
          break;
        }

        case 'customer.subscription.updated': {
          const status = asString(obj.status) || 'updated';
          const customerId = asString(obj.customer);
          const subscriptionId = asString(obj.id);
          const userId = metadata.userId || null;
          const periodEnd = extractSubscriptionPeriodEnd(obj);

          if (status === 'active' || status === 'trialing') {
            const resolvedExpiry = periodEnd
              ? new Date(periodEnd * 1000)
              : preFetchedExpiresAt ?? undefined;
            await updateUserSubscriptionTx(tx, {
              userId,
              customerId,
              subscriptionId,
              subscriptionStatus: status,
              tier: 'pro',
              // Preserve existing proExpiresAt when sparse webhook omits periodEnd (never set null perpetual Pro)
              proExpiresAt: resolvedExpiry,
              eventTime,
            });
          } else if (status === 'past_due') {
            await updateUserSubscriptionTx(tx, {
              userId,
              customerId,
              subscriptionId,
              subscriptionStatus: 'past_due',
              tier: periodEnd && periodEnd * 1000 > Date.now() ? 'pro' : 'free',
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
          const customerId = asString(obj.customer) || resolvedDisputeCustomerId;
          const chargeId =
            event.type === 'charge.dispute.created'
              ? asString(obj.charge) || asString(obj.id)
              : asString(obj.id) || asString(obj.charge);
          const disputeId = event.type === 'charge.dispute.created' ? asString(obj.id) : null;
          const paymentIntentId = asString(obj.payment_intent);
          const invoiceId = asString(obj.invoice) || resolvedDisputeInvoiceId;
          const subscriptionId = resolvedSubscriptionId;
          const totalRefundedOrDisputed = Math.floor(
            asNumber(obj.amount_refunded) ?? asNumber(obj.amount) ?? 0
          );

          // 1. Reconcile API wallet top-up via paymentIntentId (works even if stripeCustomerId was NULL)
          if (paymentIntentId && totalRefundedOrDisputed > 0) {
            const [topupTx] = await tx
              .select({
                userId: apiCreditTransactions.userId,
                amountCents: apiCreditTransactions.amountCents,
              })
              .from(apiCreditTransactions)
              .where(
                and(
                  eq(apiCreditTransactions.paymentIntentId, paymentIntentId),
                  eq(apiCreditTransactions.txType, 'topup')
                )
              )
              .limit(1);

            if (topupTx) {
              const reversals = await tx
                .select({
                  txType: apiCreditTransactions.txType,
                  amountCents: apiCreditTransactions.amountCents,
                  requestedAmountCents: apiCreditTransactions.requestedAmountCents,
                  providerRefundId: apiCreditTransactions.providerRefundId,
                })
                .from(apiCreditTransactions)
                .where(
                  and(
                    eq(apiCreditTransactions.paymentIntentId, paymentIntentId),
                    sql`${apiCreditTransactions.txType} IN ('refund', 'dispute')`
                  )
                );
              // Track cumulative REQUESTED reversal amount so partial/deficit refunds never double-deduct future balances (VLM-3-02)
              const alreadyReversedTotal = reversals.reduce(
                (sum, r) => sum + Math.abs(Number(r.requestedAmountCents ?? r.amountCents ?? 0)),
                0
              );
              const remainingReversible = Math.max(0, topupTx.amountCents - alreadyReversedTotal);

              const latestRefundId =
                obj.refunds &&
                typeof obj.refunds === 'object' &&
                Array.isArray((obj.refunds as StripeObject).data)
                  ? asString(((obj.refunds as StripeObject).data as StripeObject[])[0]?.id)
                  : null;
              const providerRefundId =
                event.type === 'charge.dispute.created'
                  ? `dp:${disputeId || chargeId || eventId}`
                  : `re:${latestRefundId || `${chargeId || eventId}:${totalRefundedOrDisputed}`}`;

              let deltaCents = 0;
              if (event.type === 'charge.dispute.created') {
                const duplicateDispute = reversals.some((r) => r.providerRefundId === providerRefundId);
                if (!duplicateDispute) {
                  deltaCents = Math.min(totalRefundedOrDisputed, remainingReversible);
                }
              } else {
                const alreadyRefunded = reversals
                  .filter((r) => r.txType === 'refund')
                  .reduce(
                    (sum, r) => sum + Math.abs(Number(r.requestedAmountCents ?? r.amountCents ?? 0)),
                    0
                  );
                const targetRefund = Math.min(topupTx.amountCents, totalRefundedOrDisputed);
                const rawDelta = Math.max(0, targetRefund - alreadyRefunded);
                deltaCents = Math.min(rawDelta, remainingReversible);
              }

              if (deltaCents > 0) {
                // Row-level lock prevents concurrent API spend from racing balance subtraction (VLM-3-02)
                const [existingUser] = await tx
                  .select({ balance: users.apiCreditBalanceCents })
                  .from(users)
                  .where(eq(users.id, topupTx.userId))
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
                  .where(eq(users.id, topupTx.userId))
                  .returning({ balance: users.apiCreditBalanceCents });

                if (updatedUser) {
                  await tx.insert(apiCreditTransactions).values({
                    userId: topupTx.userId,
                    amountCents: -actualDeducted,
                    requestedAmountCents: deltaCents,
                    balanceAfterCents: updatedUser.balance,
                    txType: event.type === 'charge.dispute.created' ? 'dispute' : 'refund',
                    description: `Stripe ${event.type} wallet reversal (${providerRefundId}, requested ${deltaCents}c${deficitCents > 0 ? `, deficit=${deficitCents}c` : ''})`,
                    paymentIntentId,
                    provider: 'stripe',
                    providerRefundId,
                    providerEventId: eventId,
                  });

                  // Suspend keys if chargeback/refund exceeded remaining balance (unrecovered deficit)
                  if (deficitCents > 0) {
                    await tx
                      .update(apiKeys)
                      .set({ isActive: false, disabledReason: 'chargeback_deficit' })
                      .where(eq(apiKeys.userId, topupTx.userId));
                  }
                }
              }
              break;
            }
          }

          // 2. Reconcile Pro subscription refund/dispute (only full refunds or disputes downgrade)
          const chargeAmount = asNumber(obj.amount);
          const amountRefunded = asNumber(obj.amount_refunded);
          const isFullRefund =
            obj.refunded === true ||
            (chargeAmount !== null &&
              chargeAmount > 0 &&
              amountRefunded !== null &&
              amountRefunded >= chargeAmount);
          if (
            customerId &&
            (event.type === 'charge.dispute.created' || (invoiceId && isFullRefund))
          ) {
            await updateUserSubscriptionTx(tx, {
              customerId,
              subscriptionId,
              subscriptionStatus: event.type === 'charge.dispute.created' ? 'disputed' : 'refunded',
              tier: 'free',
              proExpiresAt: null,
              eventTime,
            });
          }
          break;
        }

        case 'charge.dispute.closed': {
          const status = asString(obj.status);
          const paymentIntentId = asString(obj.payment_intent);
          const disputeId = asString(obj.id);
          if (status === 'won' && paymentIntentId) {
            const [topupTx] = await tx
              .select({ userId: apiCreditTransactions.userId })
              .from(apiCreditTransactions)
              .where(
                and(
                  eq(apiCreditTransactions.paymentIntentId, paymentIntentId),
                  eq(apiCreditTransactions.txType, 'topup')
                )
              )
              .limit(1);
            if (topupTx) {
              const disputeReversalId = disputeId ? `dp:${disputeId}` : null;
              const wonCreditId = disputeId ? `dp_won:${disputeId}` : `dp_won:${eventId}`;

              const disputeRows = await tx
                .select({
                  amountCents: apiCreditTransactions.amountCents,
                  providerRefundId: apiCreditTransactions.providerRefundId,
                })
                .from(apiCreditTransactions)
                .where(
                  and(
                    eq(apiCreditTransactions.paymentIntentId, paymentIntentId),
                    eq(apiCreditTransactions.txType, 'dispute')
                  )
                );

              const matchedDispute = disputeReversalId
                ? disputeRows.find((r) => r.providerRefundId === disputeReversalId)
                : disputeRows[0];

              // Always record dp_won resolution even when actualDeducted was 0 so chargeback_deficit keys unlock (VLM-3-02)
              if (matchedDispute) {
                const creditCents = matchedDispute.amountCents < 0 ? Math.abs(matchedDispute.amountCents) : 0;
                const [existingWon] = await tx
                  .select({ id: apiCreditTransactions.id })
                  .from(apiCreditTransactions)
                  .where(eq(apiCreditTransactions.providerRefundId, wonCreditId))
                  .limit(1);

                if (!existingWon) {
                  let balanceAfter = 0;
                  if (creditCents > 0) {
                    const [updatedUser] = await tx
                      .update(users)
                      .set({
                        apiCreditBalanceCents: sql`${users.apiCreditBalanceCents} + ${creditCents}`,
                        updatedAt: new Date(),
                      })
                      .where(eq(users.id, topupTx.userId))
                      .returning({ balance: users.apiCreditBalanceCents });
                    balanceAfter = updatedUser?.balance ?? 0;
                  } else {
                    const [currentUser] = await tx
                      .select({ balance: users.apiCreditBalanceCents })
                      .from(users)
                      .where(eq(users.id, topupTx.userId))
                      .limit(1);
                    balanceAfter = currentUser?.balance ?? 0;
                  }

                  await tx.insert(apiCreditTransactions).values({
                    userId: topupTx.userId,
                    amountCents: creditCents,
                    requestedAmountCents: creditCents,
                    balanceAfterCents: balanceAfter,
                    txType: 'adjustment',
                    description: `Stripe dispute won resolution (${wonCreditId}, restored ${creditCents}c)`,
                    paymentIntentId,
                    provider: 'stripe',
                    providerRefundId: wonCreditId,
                    providerEventId: eventId,
                  });
                }
              }

              // Only clear chargeback_deficit if no unresolved disputes remain for this user
              const allUserDisputes = await tx
                .select({
                  txType: apiCreditTransactions.txType,
                  providerRefundId: apiCreditTransactions.providerRefundId,
                })
                .from(apiCreditTransactions)
                .where(
                  and(
                    eq(apiCreditTransactions.userId, topupTx.userId),
                    sql`${apiCreditTransactions.txType} IN ('dispute', 'adjustment')`
                  )
                );
              const wonIds = new Set(
                allUserDisputes
                  .filter((r) => r.txType === 'adjustment' && r.providerRefundId?.startsWith('dp_won:'))
                  .map((r) => r.providerRefundId!.slice('dp_won:'.length))
              );
              const hasOpenDispute = allUserDisputes.some(
                (r) =>
                  r.txType === 'dispute' &&
                  (!r.providerRefundId?.startsWith('dp:') ||
                    !wonIds.has(r.providerRefundId.slice('dp:'.length)))
              );

              if (!hasOpenDispute) {
                await tx
                  .update(apiKeys)
                  .set({ isActive: true, disabledReason: null })
                  .where(
                    and(
                      eq(apiKeys.userId, topupTx.userId),
                      eq(apiKeys.disabledReason, 'chargeback_deficit')
                    )
                  );
              }
            } else {
              const disputeCustomerId = asString(obj.customer) || resolvedDisputeCustomerId;
              if (disputeCustomerId) {
                const [disputedUser] = await tx
                  .select({
                    id: users.id,
                    subscriptionStatus: users.subscriptionStatus,
                    providerSubscriptionId: users.providerSubscriptionId,
                  })
                  .from(users)
                  .where(eq(users.stripeCustomerId, disputeCustomerId))
                  .limit(1);

                if (disputedUser && disputedUser.subscriptionStatus === 'disputed') {
                  await updateUserSubscriptionTx(tx, {
                    userId: disputedUser.id,
                    customerId: disputeCustomerId,
                    subscriptionId: disputedUser.providerSubscriptionId,
                    subscriptionStatus: 'active',
                    tier: 'pro',
                    proExpiresAt:
                      disputeWonRestoredExpiry || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
                    eventTime,
                  });
                }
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
