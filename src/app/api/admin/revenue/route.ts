import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  auditLog,
  creatorEarnings,
  creatorPayoutMethods,
  creatorProfiles,
  payoutBatches,
  payoutItems,
  platformRevenue,
} from '@/db/schema';
import { requireFinanceAdmin } from '@/lib/admin/auth';
import { isValidUuid, parseJsonObject } from '@/lib/auth/request';
import { executeCreatorPayouts } from '@/lib/revenue/payouts';

export async function GET(request: NextRequest) {
  try {
    const auth = await requireFinanceAdmin(request);
    if (auth.error) return auth.error;

    const rows = await db
      .select()
      .from(platformRevenue)
      .orderBy(desc(platformRevenue.revenuePeriod))
      .limit(36);

    let pendingPayouts: Array<{
      earningId: string;
      creatorId: string;
      displayName: string;
      revenuePeriod: string;
      netEarnings: string;
      methodType: string;
      accountReference: string | null;
      currency: string;
    }> = [];

    if (request.nextUrl.searchParams.get('pending_batch') === '1') {
      const queuedRows = await db
        .select({
          earningId: creatorEarnings.id,
          creatorId: creatorEarnings.creatorId,
          displayName: creatorProfiles.displayName,
          revenuePeriod: creatorEarnings.revenuePeriod,
          netEarnings: creatorEarnings.creatorNetEarnings,
          snapshot: creatorEarnings.payoutMethodSnapshot,
          fallbackMethodType: creatorPayoutMethods.methodType,
          fallbackAccount: creatorPayoutMethods.accountIdentifier,
          fallbackCurrency: creatorPayoutMethods.currency,
        })
        .from(creatorEarnings)
        .innerJoin(creatorProfiles, eq(creatorEarnings.creatorId, creatorProfiles.id))
        .leftJoin(
          creatorPayoutMethods,
          and(
            eq(creatorPayoutMethods.creatorId, creatorProfiles.id),
            eq(creatorPayoutMethods.isDefault, true)
          )
        )
        .where(and(eq(creatorEarnings.status, 'pending_payout'), eq(creatorProfiles.isActive, true)))
        .orderBy(desc(creatorEarnings.revenuePeriod))
        .limit(200);

      pendingPayouts = queuedRows
        .map((r) => {
          const snap = (r.snapshot as { methodType?: string; accountIdentifier?: string; currency?: string } | null) ?? null;
          const methodType = snap?.methodType || r.fallbackMethodType || 'none';
          return {
            earningId: r.earningId,
            creatorId: r.creatorId,
            displayName: r.displayName,
            revenuePeriod: r.revenuePeriod,
            netEarnings: r.netEarnings,
            methodType,
            accountReference: snap?.accountIdentifier || r.fallbackAccount || null,
            currency: snap?.currency || r.fallbackCurrency || 'USD',
          };
        })
        .filter((r) => r.methodType !== 'stripe_connect' && r.methodType !== 'none');
    }

    return NextResponse.json(
      { revenue: rows, pendingPayouts },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Admin Revenue GET] Error:', err);
    return NextResponse.json({ error: 'Could not load revenue history.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireFinanceAdmin(request);
    if (auth.error) return auth.error;

    const parsed = await parseJsonObject(request);
    if ('error' in parsed) return parsed.error;
    const body = parsed.data;

    if (body.action === 'close_period') {
      const periodToClose = typeof body.revenuePeriod === 'string' ? body.revenuePeriod.trim() : '';
      if (!/^\d{4}-\d{2}$/.test(periodToClose)) {
        return NextResponse.json({ error: 'revenuePeriod must be YYYY-MM.' }, { status: 400 });
      }
      const now = new Date();
      const [closedRow] = await db
        .update(platformRevenue)
        .set({ status: 'closed', closedAt: now, updatedAt: now })
        .where(
          and(
            eq(platformRevenue.revenuePeriod, periodToClose),
            sql`${platformRevenue.status} NOT IN ('closed', 'audited')`
          )
        )
        .returning();

      if (!closedRow) {
        return NextResponse.json(
          { error: `Revenue period ${periodToClose} not found or already closed.` },
          { status: 409 }
        );
      }

      await db.insert(auditLog).values({
        actorId: auth.account.id,
        actorRole: auth.account.role,
        action: 'admin.revenue_period_closed',
        entityType: 'platform_revenue',
        entityId: closedRow.id,
        metadata: { revenuePeriod: periodToClose },
      });

      return NextResponse.json({ record: closedRow });
    }

    if (body.action === 'distribute') {
      let period: string | undefined;
      if (body.period !== undefined && body.period !== null && body.period !== '') {
        if (typeof body.period !== 'string' || !/^\d{4}-\d{2}$/.test(body.period.trim())) {
          return NextResponse.json({ error: 'period must be YYYY-MM.' }, { status: 400 });
        }
        period = body.period.trim();
      }
      const summary = await executeCreatorPayouts({
        period,
        actorId: auth.account.id,
      });
      return NextResponse.json({ summary });
    }

    if (body.action === 'mark_batch_settled') {
      const rawIds = Array.isArray(body.earningIds)
        ? body.earningIds.filter((id): id is string => typeof id === 'string' && isValidUuid(id))
        : [];
      const payoutReference =
        typeof body.payoutReference === 'string' ? body.payoutReference.trim().slice(0, 120) : '';
      if (rawIds.length === 0) {
        return NextResponse.json({ error: 'earningIds must contain at least one valid ID.' }, { status: 400 });
      }
      if (payoutReference.length < 3) {
        return NextResponse.json(
          { error: 'payoutReference (transfer/wire batch ID, min 3 chars) is required.' },
          { status: 400 }
        );
      }

      const settled = await db.transaction(async (tx) => {
        const now = new Date();
        const rows = await tx
          .update(creatorEarnings)
          .set({
            status: 'paid',
            paidAt: now,
            payoutReference,
            settledBy: auth.account.id,
            updatedAt: now,
          })
          .where(
            and(
              inArray(creatorEarnings.id, rawIds),
              eq(creatorEarnings.status, 'pending_payout'),
              sql`${creatorEarnings.payoutMethodSnapshot} IS NOT NULL`,
              sql`COALESCE(${creatorEarnings.payoutMethodSnapshot}->>'methodType', '') <> 'stripe_connect'`
            )
          )
          .returning({
            id: creatorEarnings.id,
            creatorId: creatorEarnings.creatorId,
            revenuePeriod: creatorEarnings.revenuePeriod,
            netEarnings: creatorEarnings.creatorNetEarnings,
            snapshot: creatorEarnings.payoutMethodSnapshot,
          });

        if (rows.length === 0) return rows;

        const rowsByPeriod = new Map<string, typeof rows>();
        for (const r of rows) {
          const list = rowsByPeriod.get(r.revenuePeriod) ?? [];
          list.push(r);
          rowsByPeriod.set(r.revenuePeriod, list);
        }

        const createdBatchIds: string[] = [];
        const multiPeriod = rowsByPeriod.size > 1;
        for (const [period, periodRows] of rowsByPeriod.entries()) {
          const periodTotalUsd = periodRows.reduce((s, r) => s + Number(r.netEarnings || 0), 0);
          const batchRef = multiPeriod ? `${payoutReference}:${period}` : payoutReference;
          const [batch] = await tx
            .insert(payoutBatches)
            .values({
              revenuePeriod: period,
              payoutReference: batchRef,
              settledBy: auth.account.id,
              totalAmountUsd: periodTotalUsd.toFixed(4),
              itemCount: periodRows.length,
            })
            .returning({ id: payoutBatches.id });
          if (batch?.id) createdBatchIds.push(batch.id);

          if (batch) {
            await tx.insert(payoutItems).values(
              periodRows.map((r) => {
                const snap = (r.snapshot as { methodType?: string } | null) ?? {};
                return {
                  batchId: batch.id,
                  earningId: r.id,
                  creatorId: r.creatorId,
                  amountUsd: Number(r.netEarnings || 0).toFixed(4),
                  methodType: snap.methodType || 'manual',
                  destinationSnapshot: r.snapshot || { methodType: 'manual' },
                };
              })
            );
          }
        }

        const byCreator = new Map<string, number>();
        for (const r of rows) {
          const val = Number(r.netEarnings || 0);
          if (val > 0) byCreator.set(r.creatorId, (byCreator.get(r.creatorId) ?? 0) + val);
        }

        for (const [creatorId, totalUsd] of byCreator.entries()) {
          await tx
            .update(creatorProfiles)
            .set({
              totalLifetimeEarnings: sql`${creatorProfiles.totalLifetimeEarnings} + ${totalUsd.toFixed(4)}::numeric`,
              updatedAt: now,
            })
            .where(eq(creatorProfiles.id, creatorId));
        }

        await tx.insert(auditLog).values({
          actorId: auth.account.id,
          actorRole: auth.account.role,
          action: 'admin.payout_batch_settled',
          entityType: 'creator_earnings',
          entityId: rows[0].id,
          metadata: {
            batchId: createdBatchIds[0] ?? null,
            batchIds: createdBatchIds,
            count: rows.length,
            payoutReference,
            earningIds: rows.map((s) => s.id),
          },
        });

        return rows;
      });

      return NextResponse.json({ settledCount: settled.length, payoutReference });
    }

    const revenuePeriod = typeof body.revenuePeriod === 'string' ? body.revenuePeriod.trim() : '';
    if (!/^\d{4}-\d{2}$/.test(revenuePeriod)) {
      return NextResponse.json({ error: 'revenuePeriod must be YYYY-MM.' }, { status: 400 });
    }

    const rawSub = Number(body.subscriptionRevenue ?? 0);
    const rawAd = Number(body.adRevenue ?? 0);
    const rawEnterprise = body.enterpriseRevenue !== undefined ? Number(body.enterpriseRevenue) : null;
    const rawInfra = body.infrastructureCost !== undefined ? Number(body.infrastructureCost) : null;
    const rawAiCost = body.aiInferenceCost !== undefined ? Number(body.aiInferenceCost) : null;
    const rawPayCost = body.paymentProcessingCost !== undefined ? Number(body.paymentProcessingCost) : null;
    const rawPlagCost = body.plagiarismApiCost !== undefined ? Number(body.plagiarismApiCost) : null;
    const rawOtherCost = body.otherCosts !== undefined ? Number(body.otherCosts) : null;

    if (
      !Number.isFinite(rawSub) ||
      !Number.isFinite(rawAd) ||
      (rawInfra !== null && !Number.isFinite(rawInfra)) ||
      (rawEnterprise !== null && !Number.isFinite(rawEnterprise)) ||
      (rawAiCost !== null && !Number.isFinite(rawAiCost)) ||
      (rawPayCost !== null && !Number.isFinite(rawPayCost)) ||
      (rawPlagCost !== null && !Number.isFinite(rawPlagCost)) ||
      (rawOtherCost !== null && !Number.isFinite(rawOtherCost))
    ) {
      return NextResponse.json({ error: 'Revenue and cost amounts must be valid numbers.' }, { status: 400 });
    }

    const txResult = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({
          id: platformRevenue.id,
          status: platformRevenue.status,
          enterpriseRevenue: platformRevenue.enterpriseRevenue,
          infrastructureCost: platformRevenue.infrastructureCost,
          aiInferenceCost: platformRevenue.aiInferenceCost,
          paymentProcessingCost: platformRevenue.paymentProcessingCost,
          plagiarismApiCost: platformRevenue.plagiarismApiCost,
          otherCosts: platformRevenue.otherCosts,
        })
        .from(platformRevenue)
        .where(eq(platformRevenue.revenuePeriod, revenuePeriod))
        .limit(1);

      if (existing && (existing.status === 'closed' || existing.status === 'audited')) {
        return { conflictStatus: existing.status as string, saved: null };
      }

      const confirmZeroCosts = body.confirmZeroCosts === true;
      if (
        !existing &&
        !confirmZeroCosts &&
        (rawAiCost === null || rawPayCost === null || rawPlagCost === null || rawOtherCost === null)
      ) {
        return { missingCosts: true as const, saved: null };
      }

      const subscriptionRevenue = Math.max(0, rawSub);
      const adRevenue = Math.max(0, rawAd);
      const enterpriseRevenue = Math.max(
        0,
        rawEnterprise !== null ? rawEnterprise : Number(existing?.enterpriseRevenue ?? 0)
      );
      const infrastructureCost = Math.max(
        0,
        rawInfra !== null ? rawInfra : Number(existing?.infrastructureCost ?? 45)
      );
      const aiInferenceCost = Math.max(
        0,
        rawAiCost !== null ? rawAiCost : Number(existing?.aiInferenceCost ?? 0)
      );
      const paymentProcessingCost = Math.max(
        0,
        rawPayCost !== null ? rawPayCost : Number(existing?.paymentProcessingCost ?? 0)
      );
      const plagiarismApiCost = Math.max(
        0,
        rawPlagCost !== null ? rawPlagCost : Number(existing?.plagiarismApiCost ?? 0)
      );
      const otherCosts = Math.max(
        0,
        rawOtherCost !== null ? rawOtherCost : Number(existing?.otherCosts ?? 0)
      );

      const grossRevenue = subscriptionRevenue + adRevenue + enterpriseRevenue;
      const totalCosts =
        infrastructureCost + aiInferenceCost + paymentProcessingCost + plagiarismApiCost + otherCosts;
      const netDistributable = Math.max(0, grossRevenue - totalCosts);
      const creatorPool = netDistributable * 0.9;
      // Standardize creatorPoolPct as % of net distributable revenue (90.00%) matching calculator.ts (VLM-9-02)
      const creatorPoolPct = 90.0;

      const [saved] = await tx
        .insert(platformRevenue)
        .values({
          revenuePeriod,
          subscriptionRevenue: subscriptionRevenue.toFixed(4),
          adRevenue: adRevenue.toFixed(4),
          enterpriseRevenue: enterpriseRevenue.toFixed(4),
          grossRevenue: grossRevenue.toFixed(4),
          infrastructureCost: infrastructureCost.toFixed(4),
          aiInferenceCost: aiInferenceCost.toFixed(4),
          paymentProcessingCost: paymentProcessingCost.toFixed(4),
          plagiarismApiCost: plagiarismApiCost.toFixed(4),
          otherCosts: otherCosts.toFixed(4),
          creatorPool: creatorPool.toFixed(4),
          creatorPoolPct: creatorPoolPct.toFixed(2),
          status: 'open',
        })
        .onConflictDoUpdate({
          target: platformRevenue.revenuePeriod,
          where: sql`${platformRevenue.status} NOT IN ('closed', 'audited')`,
          set: {
            subscriptionRevenue: subscriptionRevenue.toFixed(4),
            adRevenue: adRevenue.toFixed(4),
            enterpriseRevenue: enterpriseRevenue.toFixed(4),
            grossRevenue: grossRevenue.toFixed(4),
            infrastructureCost: infrastructureCost.toFixed(4),
            aiInferenceCost: aiInferenceCost.toFixed(4),
            paymentProcessingCost: paymentProcessingCost.toFixed(4),
            plagiarismApiCost: plagiarismApiCost.toFixed(4),
            otherCosts: otherCosts.toFixed(4),
            creatorPool: creatorPool.toFixed(4),
            creatorPoolPct: creatorPoolPct.toFixed(2),
            updatedAt: new Date(),
          },
        })
        .returning();

      if (!saved) {
        return { conflictStatus: 'closed', saved: null };
      }

      await tx.insert(auditLog).values({
        actorId: auth.account.id,
        actorRole: auth.account.role,
        action: 'admin.revenue_recorded',
        entityType: 'platform_revenue',
        entityId: saved.id,
        metadata: { revenuePeriod, grossRevenue, creatorPool },
      });

      return { conflictStatus: null, saved };
    });

    if ('missingCosts' in txResult && txResult.missingCosts) {
      return NextResponse.json(
        {
          error:
            'aiInferenceCost, paymentProcessingCost, plagiarismApiCost, and otherCosts are required for a new revenue period unless confirmZeroCosts is true.',
        },
        { status: 400 }
      );
    }

    if (!txResult.saved) {
      return NextResponse.json(
        { error: `Revenue period ${revenuePeriod} is already ${txResult.conflictStatus}.` },
        { status: 409 }
      );
    }

    return NextResponse.json({ record: txResult.saved });
  } catch (err) {
    console.error('[Admin Revenue POST] Error:', err);
    return NextResponse.json({ error: 'Could not save revenue record.' }, { status: 500 });
  }
}
