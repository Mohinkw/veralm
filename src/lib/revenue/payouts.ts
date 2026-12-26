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

// OFAC / comprehensive sanctions jurisdictions blocked from automated payouts
const SANCTIONED_COUNTRIES = new Set([
  'KP', 'IR', 'SY', 'CU', 'RU', 'BY',
  'NORTH KOREA', 'DPRK', 'IRAN', 'SYRIA', 'CUBA', 'RUSSIA', 'BELARUS',
]);

function isSanctionedCountry(country: string | null | undefined): boolean {
  if (!country) return false;
  return SANCTIONED_COUNTRIES.has(country.trim().toUpperCase());
}

class StripeTransferError extends Error {
  readonly httpStatus?: number;
  readonly isDefinitiveClientRejection: boolean;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'StripeTransferError';
    this.httpStatus = httpStatus;
    // Only definitive 4xx client rejections (excluding 408 timeout / 429 rate limit) guarantee Stripe created no transfer
    this.isDefinitiveClientRejection =
      typeof httpStatus === 'number' &&
      httpStatus >= 400 &&
      httpStatus < 500 &&
      httpStatus !== 408 &&
      httpStatus !== 429;
  }
}

async function verifyStripeConnectPayoutsEnabled(accountId: string): Promise<boolean> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return false;
  const res = await fetch(`https://api.stripe.com/v1/accounts/${encodeURIComponent(accountId)}`, {
    headers: { Authorization: `Bearer ${stripeKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return false;
  const acct = (await res.json()) as { payouts_enabled?: boolean };
  return acct.payouts_enabled === true;
}

async function findStripeTransferByIdempotencyKey(
  revenuePeriod: string,
  idempotencyKey: string
): Promise<string | null> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return null;
  try {
    const res = await fetch(
      `https://api.stripe.com/v1/transfers?transfer_group=${encodeURIComponent(`veralm_${revenuePeriod}`)}&limit=100`,
      {
        headers: { Authorization: `Bearer ${stripeKey}` },
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: Array<{ id?: string; metadata?: Record<string, string> }>;
    };
    const match = json.data?.find((t) => t.metadata?.idempotencyKey === idempotencyKey);
    return match?.id ?? null;
  } catch {
    return null;
  }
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
    throw new StripeTransferError('STRIPE_SECRET_KEY is not configured', 400);
  }

  const amountCents = Math.round(opts.amountUsd * 100);
  if (amountCents < 100) {
    throw new StripeTransferError('Transfer amount below $1.00 minimum', 400);
  }

  const params = new URLSearchParams({
    amount: String(amountCents),
    currency: 'usd',
    destination: opts.destinationAccountId,
    transfer_group: `veralm_${opts.revenuePeriod}`,
    'metadata[creatorId]': opts.creatorId,
    'metadata[revenuePeriod]': opts.revenuePeriod,
    'metadata[idempotencyKey]': opts.idempotencyKey,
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
    throw new StripeTransferError(
      data.error?.message || `Stripe transfer failed (${res.status})`,
      res.status
    );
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
  // Reconcile any pending_payout rows that already have a Stripe transfer ID OR an in-flight idempotency key
  const strandedStripeRows = await db
    .select({
      id: creatorEarnings.id,
      creatorId: creatorEarnings.creatorId,
      revenuePeriod: creatorEarnings.revenuePeriod,
      netEarnings: creatorEarnings.creatorNetEarnings,
      stripeTransferId: creatorEarnings.stripeTransferId,
      payoutReference: creatorEarnings.payoutReference,
      payoutMethodSnapshot: creatorEarnings.payoutMethodSnapshot,
    })
    .from(creatorEarnings)
    .where(
      and(
        eq(creatorEarnings.status, 'pending_payout'),
        sql`(${creatorEarnings.stripeTransferId} IS NOT NULL OR ${creatorEarnings.payoutReference} LIKE 'veralm_payout_%')`
      )
    );

  if (strandedStripeRows.length > 0) {
    const byGroup = new Map<string, typeof strandedStripeRows>();
    for (const r of strandedStripeRows) {
      const groupKey = r.stripeTransferId || r.payoutReference;
      if (!groupKey) continue;
      const list = byGroup.get(groupKey) ?? [];
      list.push(r);
      byGroup.set(groupKey, list);
    }
    for (const [groupKey, tRows] of byGroup.entries()) {
      const tIds = tRows.map((r) => r.id);
      const tAmount = tRows.reduce((s, r) => s + Number(r.netEarnings || 0), 0);
      const tCreatorId = tRows[0].creatorId;
      const tPeriod = tRows.map((r) => r.revenuePeriod).sort().at(-1) ?? tRows[0].revenuePeriod;
      let resolvedTransferId = tRows[0].stripeTransferId || null;

      if (!resolvedTransferId && groupKey.startsWith('veralm_payout_')) {
        resolvedTransferId = await findStripeTransferByIdempotencyKey(tPeriod, groupKey);
        if (!resolvedTransferId) {
          // Ambiguous timeout not yet confirmed on Stripe: keep locked in pending_payout (never double-pay)
          continue;
        }
      }
      if (!resolvedTransferId) continue;

      const snap = (tRows[0].payoutMethodSnapshot as {
        methodType?: string;
        accountIdentifier?: string;
        currency?: string;
      } | null) ?? null;
      const maskedDestSnapshot = {
        methodType: snap?.methodType || 'stripe_connect',
        accountIdentifier: maskIdentifier(snap?.accountIdentifier || ''),
        currency: snap?.currency || 'USD',
      };

      const now = new Date();
      try {
        await db.transaction(async (tx) => {
          const updated = await tx
            .update(creatorEarnings)
            .set({
              status: 'paid',
              paidAt: now,
              stripeTransferId: resolvedTransferId,
              payoutReference: resolvedTransferId,
              payoutMethodSnapshot: maskedDestSnapshot,
              notes: `Reconciled Stripe Connect (${resolvedTransferId})`,
              updatedAt: now,
            })
            .where(and(inArray(creatorEarnings.id, tIds), eq(creatorEarnings.status, 'pending_payout')))
            .returning({ id: creatorEarnings.id });

          if (updated.length > 0) {
            const updatedIdSet = new Set(updated.map((u) => u.id));
            const settledRows = tRows.filter((r) => updatedIdSet.has(r.id));
            const settledAmount = settledRows.reduce((s, r) => s + Number(r.netEarnings || 0), 0);

            await tx
              .update(creatorProfiles)
              .set({
                totalLifetimeEarnings: sql`${creatorProfiles.totalLifetimeEarnings} + ${settledAmount.toFixed(4)}::numeric`,
                updatedAt: now,
              })
              .where(eq(creatorProfiles.id, tCreatorId));

            const [batch] = await tx
              .insert(payoutBatches)
              .values({
                revenuePeriod: tPeriod,
                payoutReference: resolvedTransferId,
                settledBy: options?.actorId || null,
                totalAmountUsd: settledAmount.toFixed(4),
                itemCount: settledRows.length,
              })
              .returning({ id: payoutBatches.id });

            if (batch) {
              await tx
                .insert(payoutItems)
                .values(
                  settledRows.map((r) => ({
                    batchId: batch.id,
                    earningId: r.id,
                    creatorId: tCreatorId,
                    amountUsd: Number(r.netEarnings || 0).toFixed(4),
                    methodType: 'stripe_connect',
                    destinationSnapshot: maskedDestSnapshot,
                  }))
                )
                .onConflictDoNothing();
            }

            await tx.insert(auditLog).values({
              actorId: options?.actorId || null,
              actorRole: options?.actorId ? 'superadmin' : 'system',
              action: 'creator.payout_reconciled',
              entityType: 'creator_earnings',
              entityId: settledRows[0].id,
              metadata: {
                creatorId: tCreatorId,
                earningIds: settledRows.map((r) => r.id),
                revenuePeriod: tPeriod,
                amountUsd: settledAmount,
                transferId: resolvedTransferId,
              },
            });
          }
        });
      } catch (recErr) {
        Sentry.captureException(recErr);
        console.error('[Payouts] Failed to reconcile stranded Stripe transfer:', resolvedTransferId, recErr);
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

    // Enforce tax documentation & sanctions compliance before releasing funds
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

    if (isSanctionedCountry(creatorRows[0]?.taxCountry)) {
      skippedCount += creatorRows.length;
      for (const r of creatorRows) {
        items.push({
          earningId: r.earningId,
          creatorId,
          revenuePeriod: r.revenuePeriod,
          amountUsd: Number(r.netEarnings || 0),
          methodType: 'none',
          status: 'skipped',
          reason: 'Payout blocked pending sanctions/jurisdiction compliance review',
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
        isVerified: creatorPayoutMethods.isVerified,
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

    // Require verified payout method (Stripe Connect OAuth/KYC or admin-verified payout destination)
    if (defaultMethod && !defaultMethod.isVerified && methodType !== 'stripe_connect') {
      skippedCount += creatorRows.length;
      for (const r of creatorRows) {
        items.push({
          earningId: r.earningId,
          creatorId,
          revenuePeriod: r.revenuePeriod,
          amountUsd: Number(r.netEarnings || 0),
          methodType,
          status: 'skipped',
          reason: 'Payout method requires compliance verification before disbursement',
        });
      }
      continue;
    }

    const rawIdentifierForMask = defaultMethod?.accountIdentifier || creatorRows[0]?.stripeAccountId || '';
    const maskedForClaim = maskIdentifier(rawIdentifierForMask);
    // Store ONLY masked destination details in creator_earnings / payout_items snapshots (VLM-3-05)
    const claimSnapshot = {
      methodType,
      payoutMethodId: defaultMethod?.id ?? null,
      accountIdentifier: maskedForClaim,
      currency: defaultMethod?.currency || 'USD',
    };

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

      const payoutsEnabled = await verifyStripeConnectPayoutsEnabled(destination);
      if (!payoutsEnabled) {
        for (const r of creatorRows) {
          await db
            .update(creatorEarnings)
            .set({
              status: r.status,
              notes: 'Stripe Connect account KYC / payouts_enabled verification incomplete',
              updatedAt: new Date(),
            })
            .where(eq(creatorEarnings.id, r.earningId));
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
            reason: 'Stripe Connect account payouts_enabled is false (KYC required)',
          });
        }
        continue;
      }

      let transferCreatedId: string | null = null;
      let activeIdempotencyKey: string | null = null;
      try {
        // Collision-free SHA-256 idempotency key covering the entire sorted earning ID list
        const idHash = crypto
          .createHash('sha256')
          .update([...earningIds].sort().join(','))
          .digest('hex')
          .slice(0, 32);
        const idempotencyKey = `veralm_payout_${idHash}`;
        activeIdempotencyKey = idempotencyKey;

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
                destinationSnapshot: {
                  methodType,
                  accountIdentifier: maskedForClaim || maskIdentifier(destination),
                  currency: defaultMethod?.currency || 'USD',
                },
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
        const isDefinitiveRejection =
          transferErr instanceof StripeTransferError && transferErr.isDefinitiveClientRejection;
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
          } else if (isDefinitiveRejection) {
            // Definitive 4xx Stripe rejection guarantees no transfer occurred; safe to restore prior status
            for (const r of creatorRows) {
              await db
                .update(creatorEarnings)
                .set({
                  status: r.status,
                  payoutReference: null,
                  notes: `Transfer rejected by Stripe: ${msg.slice(0, 200)}`,
                  updatedAt: new Date(),
                })
                .where(eq(creatorEarnings.id, r.earningId));
            }
          } else {
            // Ambiguous network timeout or 5xx error: KEEP LOCKED in pending_payout with idempotencyKey
            // so the next run reconciles against Stripe instead of ever issuing a duplicate transfer (VLM-3-01).
            await db
              .update(creatorEarnings)
              .set({
                status: 'pending_payout',
                payoutReference: activeIdempotencyKey,
                notes: `Ambiguous transfer outcome (${activeIdempotencyKey}); locked for Stripe reconciliation: ${msg.slice(0, 160)}`,
                updatedAt: new Date(),
              })
              .where(inArray(creatorEarnings.id, earningIds));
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
        payoutMethodSnapshot: {
          methodType,
          payoutMethodId: defaultMethod?.id ?? null,
          accountIdentifier: masked,
          currency: defaultMethod?.currency || 'USD',
        },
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
