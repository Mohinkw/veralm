import crypto from 'crypto';
import * as Sentry from '@sentry/nextjs';
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  auditLog,
  creatorEarnings,
  creatorPayoutMethods,
  creatorProfiles,
  payoutBatches,
  payoutItems,
} from '@/db/schema';

export interface PayoutExecutionItem {
  earningId: string;
  creatorId: string;
  revenuePeriod: string;
  amountUsd: number;
  methodType: string;
  status: 'paid' | 'pending_payout' | 'skipped';
  reference?: string;
  reason?: string;
}

export interface PayoutExecutionSummary {
  processed: number;
  paidCount: number;
  queuedCount: number;
  skippedCount: number;
  totalPaidUsd: number;
  items: PayoutExecutionItem[];
}

function maskIdentifier(val: string): string {
  if (val.length <= 6) return '***';
  return `${val.slice(0, 3)}***${val.slice(-3)}`;
}

async function createStripeConnectTransfer(opts: {
  amountUsd: number;
  destinationAccountId: string;
  revenuePeriod: string;
  idempotencyKey: string;
  creatorId: string;
}): Promise<string> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }

  const amountCents = Math.round(opts.amountUsd * 100);
  if (amountCents < 100) {
    throw new Error('Transfer amount below $1.00 minimum');
  }

  const params = new URLSearchParams({
    amount: String(amountCents),
    currency: 'usd',
    destination: opts.destinationAccountId,
    transfer_group: `veralm_${opts.revenuePeriod}`,
    'metadata[creatorId]': opts.creatorId,
    'metadata[revenuePeriod]': opts.revenuePeriod,
  });

  const res = await fetch('https://api.stripe.com/v1/transfers', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${stripeKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': opts.idempotencyKey,
    },
    body: params.toString(),
    signal: AbortSignal.timeout(15_000),
  });

  const data = (await res.json()) as { id?: string; error?: { message?: string } };
  if (!res.ok || !data.id) {
    throw new Error(data.error?.message || `Stripe transfer failed (${res.status})`);
  }

  return data.id;
}

/**
 * Executes payouts atomically for eligible creator_earnings (`confirmed` + cumulative `below_threshold` rollover)
 * belonging to tax-compliant, active creators when combined unpaid balance meets minimum threshold.
 */
export async function executeCreatorPayouts(options?: {
  period?: string;
  actorId?: string;
}): Promise<PayoutExecutionSummary> {
  // Reconcile any pending_payout rows that already have a Stripe transfer ID recorded
  const strandedStripeRows = await db
    .select({
      id: creatorEarnings.id,
      creatorId: creatorEarnings.creatorId,
      revenuePeriod: creatorEarnings.revenuePeriod,
      netEarnings: creatorEarnings.creatorNetEarnings,
      stripeTransferId: creatorEarnings.stripeTransferId,
    })
    .from(creatorEarnings)
    .where(
      and(
        eq(creatorEarnings.status, 'pending_payout'),
        sql`${creatorEarnings.stripeTransferId} IS NOT NULL`
      )
    );

  if (strandedStripeRows.length > 0) {
    const byTransfer = new Map<string, typeof strandedStripeRows>();
    for (const r of strandedStripeRows) {
      if (!r.stripeTransferId) continue;
      const list = byTransfer.get(r.stripeTransferId) ?? [];
      list.push(r);
      byTransfer.set(r.stripeTransferId, list);
    }
    for (const [transferId, tRows] of byTransfer.entries()) {
      const tIds = tRows.map((r) => r.id);
      const tAmount = tRows.reduce((s, r) => s + Number(r.netEarnings || 0), 0);
      const tCreatorId = tRows[0].creatorId;
      const tPeriod = tRows.map((r) => r.revenuePeriod).sort().at(-1) ?? tRows[0].revenuePeriod;
      const now = new Date();
      try {
        await db.transaction(async (tx) => {
          const updated = await tx
            .update(creatorEarnings)
            .set({
              status: 'paid',
              paidAt: now,
              payoutReference: transferId,
              notes: `Reconciled Stripe Connect (${transferId})`,
              updatedAt: now,
            })
            .where(and(inArray(creatorEarnings.id, tIds), eq(creatorEarnings.status, 'pending_payout')))
            .returning({ id: creatorEarnings.id });
          if (updated.length > 0) {
            await tx
              .update(creatorProfiles)
              .set({
                totalLifetimeEarnings: sql`${creatorProfiles.totalLifetimeEarnings} + ${tAmount.toFixed(4)}::numeric`,
                updatedAt: now,
              })
              .where(eq(creatorProfiles.id, tCreatorId));
          }
        });
      } catch (recErr) {
        Sentry.captureException(recErr);
        console.error('[Payouts] Failed to reconcile stranded Stripe transfer:', transferId, recErr);
      }
    }
  }

  const conditions = [
    inArray(creatorEarnings.status, ['confirmed', 'below_threshold']),
    eq(creatorProfiles.isActive, true),
  ];
  if (options?.period) {
    conditions.push(lte(creatorEarnings.revenuePeriod, options.period));
  }

  const rows = await db
    .select({
      earningId: creatorEarnings.id,
      creatorId: creatorEarnings.creatorId,
      revenuePeriod: creatorEarnings.revenuePeriod,
      netEarnings: creatorEarnings.creatorNetEarnings,
      status: creatorEarnings.status,
      minimumPayout: creatorProfiles.minimumPayout,
      stripeAccountId: creatorProfiles.stripeAccountId,
      taxCountry: creatorProfiles.taxCountry,
      taxId: creatorProfiles.taxId,
    })
    .from(creatorEarnings)
    .innerJoin(creatorProfiles, eq(creatorEarnings.creatorId, creatorProfiles.id))
    .where(and(...conditions));

  const byCreator = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byCreator.get(row.creatorId) ?? [];
    list.push(row);
    byCreator.set(row.creatorId, list);
  }

  const items: PayoutExecutionItem[] = [];
  let paidCount = 0;
  let queuedCount = 0;
  let skippedCount = 0;
  let totalPaidUsd = 0;

  for (const [creatorId, creatorRows] of byCreator.entries()) {
    const amountUsd =
      Math.round(creatorRows.reduce((sum, r) => sum + Number(r.netEarnings || 0), 0) * 10000) /
      10000;
    const minPayout = Number(creatorRows[0]?.minimumPayout || '50');
    const latestPeriod = creatorRows.map((r) => r.revenuePeriod).sort().at(-1) || 'current';
    const earningIds = creatorRows.map((r) => r.earningId);

    // Enforce tax documentation compliance before releasing funds
    if (!creatorRows[0]?.taxCountry || !creatorRows[0]?.taxId) {
      skippedCount += creatorRows.length;
      for (const r of creatorRows) {
        items.push({
          earningId: r.earningId,
          creatorId,
          revenuePeriod: r.revenuePeriod,
          amountUsd: Number(r.netEarnings || 0),
          methodType: 'none',
          status: 'skipped',
          reason: 'Tax documentation (W-9 / W-8BEN) required before payout release',
        });
      }
      continue;
    }

    if (amountUsd <= 0 || amountUsd < minPayout) {
      const confirmedIds = creatorRows.filter((r) => r.status === 'confirmed').map((r) => r.earningId);
      if (confirmedIds.length > 0) {
        await db
          .update(creatorEarnings)
          .set({ status: 'below_threshold', updatedAt: new Date() })
          .where(inArray(creatorEarnings.id, confirmedIds));
      }

      skippedCount += creatorRows.length;
      for (const r of creatorRows) {
        items.push({
          earningId: r.earningId,
          creatorId,
          revenuePeriod: r.revenuePeriod,
          amountUsd: Number(r.netEarnings || 0),
          methodType: 'none',
          status: 'skipped',
          reason: `Combined unpaid balance ($${amountUsd.toFixed(2)}) below minimum threshold ($${minPayout.toFixed(2)})`,
        });
      }
      continue;
    }

    const [defaultMethod] = await db
      .select({
        id: creatorPayoutMethods.id,
        methodType: creatorPayoutMethods.methodType,
        accountIdentifier: creatorPayoutMethods.accountIdentifier,
        currency: creatorPayoutMethods.currency,
      })
      .from(creatorPayoutMethods)
      .where(eq(creatorPayoutMethods.creatorId, creatorId))
      .orderBy(desc(creatorPayoutMethods.isDefault), desc(creatorPayoutMethods.createdAt))
      .limit(1);

    const methodType: string =
      defaultMethod?.methodType || (creatorRows[0]?.stripeAccountId ? 'stripe_connect' : 'none');

    if (methodType === 'none') {
      skippedCount += creatorRows.length;
      for (const r of creatorRows) {
        items.push({
          earningId: r.earningId,
          creatorId,
          revenuePeriod: r.revenuePeriod,
          amountUsd: Number(r.netEarnings || 0),
          methodType: 'none',
          status: 'skipped',
          reason: 'No payout method configured',
        });
      }
      continue;
    }

    const maskedForClaim = maskIdentifier(defaultMethod?.accountIdentifier || '');
    const claimSnapshot = defaultMethod
      ? {
          methodType,
          accountIdentifier: defaultMethod.accountIdentifier,
          maskedAccountIdentifier: maskedForClaim,
          currency: defaultMethod.currency,
        }
      : null;

    // Atomic all-or-nothing claim + snapshot inside a single transaction so partial claims roll back cleanly
    const claimOk = await db.transaction(async (tx) => {
      const claimed = await tx
        .update(creatorEarnings)
        .set({
          status: 'pending_payout',
          payoutMethodSnapshot: claimSnapshot,
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(creatorEarnings.id, earningIds),
            inArray(creatorEarnings.status, ['confirmed', 'below_threshold'])
          )
        )
        .returning({ id: creatorEarnings.id });

      if (claimed.length !== earningIds.length) {
        throw new Error('PARTIAL_CLAIM_CONFLICT');
      }
      return true;
    }).catch(() => false);

    if (!claimOk) {
      skippedCount += creatorRows.length;
      for (const r of creatorRows) {
        items.push({
          earningId: r.earningId,
          creatorId,
          revenuePeriod: r.revenuePeriod,
          amountUsd: Number(r.netEarnings || 0),
          methodType,
          status: 'skipped',
          reason: 'Already claimed by concurrent payout run',
        });
      }
      continue;
    }

    if (methodType === 'stripe_connect') {
      const destination =
        creatorRows[0]?.stripeAccountId ||
        (defaultMethod?.accountIdentifier.startsWith('acct_')
          ? defaultMethod.accountIdentifier
          : null);

      if (!destination || !process.env.STRIPE_SECRET_KEY) {
        await db
          .update(creatorEarnings)
          .set({
            payoutMethodSnapshot: {
              methodType: 'stripe_connect',
              accountIdentifier: maskIdentifier(defaultMethod?.accountIdentifier || ''),
              currency: defaultMethod?.currency || 'USD',
            },
            notes: !process.env.STRIPE_SECRET_KEY
              ? 'Queued: STRIPE_SECRET_KEY not configured'
              : `Queued for Stripe Connect (${maskIdentifier(defaultMethod?.accountIdentifier || '')})`,
            updatedAt: new Date(),
          })
          .where(inArray(creatorEarnings.id, earningIds));

        queuedCount += creatorRows.length;
        for (const r of creatorRows) {
          items.push({
            earningId: r.earningId,
            creatorId,
            revenuePeriod: r.revenuePeriod,
            amountUsd: Number(r.netEarnings || 0),
            methodType,
            status: 'pending_payout',
            reason: !process.env.STRIPE_SECRET_KEY
              ? 'STRIPE_SECRET_KEY not configured'
              : 'No Stripe Connect account ID (acct_...)',
          });
        }
        continue;
      }

      let transferCreatedId: string | null = null;
      try {
        // Collision-free SHA-256 idempotency key covering the entire sorted earning ID list
        const idHash = crypto
          .createHash('sha256')
          .update([...earningIds].sort().join(','))
          .digest('hex')
          .slice(0, 32);
        const idempotencyKey = `veralm_payout_${idHash}`;

        // Persist durable payout attempt reference BEFORE calling Stripe
        await db
          .update(creatorEarnings)
          .set({
            payoutReference: idempotencyKey,
            notes: `Initiating Stripe Connect transfer (${idempotencyKey})`,
            updatedAt: new Date(),
          })
          .where(inArray(creatorEarnings.id, earningIds));

        const transferId = await createStripeConnectTransfer({
          amountUsd,
          destinationAccountId: destination,
          revenuePeriod: latestPeriod,
          idempotencyKey,
          creatorId,
        });
        transferCreatedId = transferId;

        const now = new Date();
        await db.transaction(async (tx) => {
          await tx
            .update(creatorEarnings)
            .set({
              status: 'paid',
              stripeTransferId: transferId,
              payoutReference: transferId,
              payoutMethodSnapshot: defaultMethod
                ? {
                    methodType,
                    accountIdentifier: maskIdentifier(defaultMethod.accountIdentifier),
                    currency: defaultMethod.currency,
                  }
                : {
                    methodType: 'stripe_connect',
                    accountIdentifier: maskIdentifier(destination),
                    currency: 'USD',
                  },
              settledBy: options?.actorId || null,
              paidAt: now,
              notes: `Paid via Stripe Connect (${transferId})`,
              updatedAt: now,
            })
            .where(inArray(creatorEarnings.id, earningIds));

          await tx
            .update(creatorProfiles)
            .set({
              totalLifetimeEarnings: sql`${creatorProfiles.totalLifetimeEarnings} + ${amountUsd.toFixed(4)}::numeric`,
              updatedAt: now,
            })
            .where(eq(creatorProfiles.id, creatorId));

          const [batch] = await tx
            .insert(payoutBatches)
            .values({
              revenuePeriod: latestPeriod,
              payoutReference: transferId,
              settledBy: options?.actorId || null,
              totalAmountUsd: amountUsd.toFixed(4),
              itemCount: creatorRows.length,
            })
            .returning({ id: payoutBatches.id });

          if (batch) {
            await tx.insert(payoutItems).values(
              creatorRows.map((r) => ({
                batchId: batch.id,
                earningId: r.earningId,
                creatorId,
                amountUsd: Number(r.netEarnings || 0).toFixed(4),
                methodType,
                destinationSnapshot: maskedForClaim || destination,
              }))
            );
          }

          await tx.insert(auditLog).values({
            actorId: options?.actorId || null,
            actorRole: options?.actorId ? 'superadmin' : 'system',
            action: 'creator.payout_executed',
            entityType: 'creator_earnings',
            entityId: earningIds[0],
            metadata: {
              creatorId,
              earningIds,
              revenuePeriod: latestPeriod,
              amountUsd,
              methodType,
              transferId,
            },
          });
        });

        paidCount += creatorRows.length;
        totalPaidUsd += amountUsd;
        for (const r of creatorRows) {
          items.push({
            earningId: r.earningId,
            creatorId,
            revenuePeriod: r.revenuePeriod,
            amountUsd: Number(r.netEarnings || 0),
            methodType,
            status: 'paid',
            reference: transferId,
          });
        }
      } catch (transferErr) {
        const msg = transferErr instanceof Error ? transferErr.message : 'Transfer error';
        try {
          if (transferCreatedId) {
            // Stripe transfer already succeeded; keep rows locked in pending_payout with transfer ID for reconciliation
            await db
              .update(creatorEarnings)
              .set({
                status: 'pending_payout',
                stripeTransferId: transferCreatedId,
                payoutReference: transferCreatedId,
                notes: `Transfer created (${transferCreatedId}); DB reconciliation pending: ${msg.slice(0, 160)}`,
                updatedAt: new Date(),
              })
              .where(inArray(creatorEarnings.id, earningIds));
          } else {
            // Transfer never completed; restore each row's exact prior status
            for (const r of creatorRows) {
              await db
                .update(creatorEarnings)
                .set({
                  status: r.status,
                  notes: `Transfer retry needed: ${msg.slice(0, 200)}`,
                  updatedAt: new Date(),
                })
                .where(eq(creatorEarnings.id, r.earningId));
            }
          }
        } catch (fallbackDbErr) {
          Sentry.captureException(fallbackDbErr);
          console.error('[Payouts] Failed to persist transfer error fallback state:', fallbackDbErr);
        }

        skippedCount += creatorRows.length;
        for (const r of creatorRows) {
          items.push({
            earningId: r.earningId,
            creatorId,
            revenuePeriod: r.revenuePeriod,
            amountUsd: Number(r.netEarnings || 0),
            methodType,
            status: 'skipped',
            reason: msg,
          });
        }
      }
      continue;
    }

    const masked = maskIdentifier(defaultMethod?.accountIdentifier || '');
    const batchNote = `Queued for ${methodType} payout (${masked}, ${defaultMethod?.currency || 'USD'})`;
    await db
      .update(creatorEarnings)
      .set({
        notes: batchNote,
        payoutMethodSnapshot: defaultMethod
          ? {
              methodType,
              accountIdentifier: defaultMethod.accountIdentifier,
              maskedAccountIdentifier: masked,
              currency: defaultMethod.currency,
            }
          : null,
        updatedAt: new Date(),
      })
      .where(inArray(creatorEarnings.id, earningIds));

    await db.insert(auditLog).values({
      actorId: options?.actorId || null,
      actorRole: options?.actorId ? 'superadmin' : 'system',
      action: 'creator.payout_queued',
      entityType: 'creator_earnings',
      entityId: earningIds[0],
      metadata: {
        creatorId,
        earningIds,
        revenuePeriod: latestPeriod,
        amountUsd,
        methodType,
      },
    });

    queuedCount += creatorRows.length;
    for (const r of creatorRows) {
      items.push({
        earningId: r.earningId,
        creatorId,
        revenuePeriod: r.revenuePeriod,
        amountUsd: Number(r.netEarnings || 0),
        methodType,
        status: 'pending_payout',
        reason: batchNote,
      });
    }
  }

  return {
    processed: rows.length,
    paidCount,
    queuedCount,
    skippedCount,
    totalPaidUsd,
    items,
  };
}
