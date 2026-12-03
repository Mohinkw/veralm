import { NextRequest, NextResponse } from 'next/server';
import { desc, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { auditLog, creatorProfiles, users } from '@/db/schema';
import { requireAdmin } from '@/lib/admin/auth';
import { parseJsonObject } from '@/lib/auth/request';
import { adminToggleCreatorSchema, parseWithSchema } from '@/lib/validation/schemas';

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const pageParam = Number.parseInt(request.nextUrl.searchParams.get('page') || '1', 10);
    const limitParam = Number.parseInt(request.nextUrl.searchParams.get('limit') || '100', 10);
    const page = Number.isFinite(pageParam) && pageParam > 0 ? pageParam : 1;
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 200) : 100;
    const offset = (page - 1) * limit;

    const rows = await db
      .select({
        id: creatorProfiles.id,
        userId: creatorProfiles.userId,
        displayName: creatorProfiles.displayName,
        slug: creatorProfiles.slug,
        email: users.email,
        primaryCategories: creatorProfiles.primaryCategories,
        reputationTier: creatorProfiles.reputationTier,
        totalArticlesApproved: creatorProfiles.totalArticlesApproved,
        totalQueryContributions: creatorProfiles.totalQueryContributions,
        totalLifetimeEarnings: creatorProfiles.totalLifetimeEarnings,
        stripeAccountId: creatorProfiles.stripeAccountId,
        isActive: creatorProfiles.isActive,
        createdAt: creatorProfiles.createdAt,
        payoutMethodsCount: sql<number>`(
          SELECT count(*)::int FROM creator_payout_methods cpm WHERE cpm.creator_id = ${creatorProfiles.id}
        )`,
      })
      .from(creatorProfiles)
      .innerJoin(users, eq(creatorProfiles.userId, users.id))
      .orderBy(desc(creatorProfiles.createdAt))
      .limit(limit)
      .offset(offset);

    return NextResponse.json(
      { creators: rows, page, limit },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Admin Creators GET] Error:', err);
    return NextResponse.json({ error: 'Could not load creators.' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;

    const parsed = await parseJsonObject(request);
    if ('error' in parsed) return parsed.error;

    const validated = parseWithSchema(adminToggleCreatorSchema, parsed.data);
    if ('error' in validated) return validated.error;
    const { creatorId, isActive } = validated.data;

    const updated = await db.transaction(async (tx) => {
      const [target] = await tx
        .select({
          id: creatorProfiles.id,
          userId: creatorProfiles.userId,
          targetRole: users.role,
        })
        .from(creatorProfiles)
        .innerJoin(users, eq(creatorProfiles.userId, users.id))
        .where(eq(creatorProfiles.id, creatorId))
        .limit(1);

      if (!target) return { notFound: true as const };

      if (
        (target.targetRole === 'admin' || target.targetRole === 'superadmin') &&
        auth.account.role !== 'superadmin'
      ) {
        return { forbidden: true as const };
      }

      const [row] = await tx
        .update(creatorProfiles)
        .set({
          isActive,
          suspendedAt: isActive ? null : new Date(),
          updatedAt: new Date(),
        })
        .where(eq(creatorProfiles.id, creatorId))
        .returning({
          id: creatorProfiles.id,
          userId: creatorProfiles.userId,
          isActive: creatorProfiles.isActive,
        });

      await tx
        .update(users)
        .set({ isActive, updatedAt: new Date() })
        .where(eq(users.id, row.userId));

      await tx.insert(auditLog).values({
        actorId: auth.account.id,
        actorRole: auth.account.role,
        action: isActive ? 'admin.creator_activated' : 'admin.creator_suspended',
        entityType: 'creator_profiles',
        entityId: creatorId,
        metadata: { isActive, targetRole: target.targetRole },
      });

      return { creator: row };
    });

    if ('notFound' in updated) {
      return NextResponse.json({ error: 'Creator not found.' }, { status: 404 });
    }
    if ('forbidden' in updated) {
      return NextResponse.json(
        { error: 'Only superadmin can suspend or modify admin/superadmin accounts.' },
        { status: 403 }
      );
    }

    return NextResponse.json({ creator: updated.creator });
  } catch (err) {
    console.error('[Admin Creators PATCH] Error:', err);
    return NextResponse.json({ error: 'Could not update creator status.' }, { status: 500 });
  }
}
