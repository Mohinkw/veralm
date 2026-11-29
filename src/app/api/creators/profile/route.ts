import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { parseJsonObject, requireCreator } from '@/lib/auth/request';
import { db } from '@/db/client';
import { creatorProfiles, users } from '@/db/schema';
import { isRateLimited } from '@/lib/rate-limit';
import { parseWithSchema, updateCreatorProfileSchema } from '@/lib/validation/schemas';

export async function GET(request: NextRequest) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;

  try {
    const [profile] = await db
      .select({
        id: creatorProfiles.id,
        displayName: creatorProfiles.displayName,
        slug: creatorProfiles.slug,
        bio: creatorProfiles.bio,
        websiteUrl: creatorProfiles.websiteUrl,
        primaryCategories: creatorProfiles.primaryCategories,
        verifiedDomain: creatorProfiles.verifiedDomain,
        verificationBadges: creatorProfiles.verificationBadges,
        reputationScore: creatorProfiles.reputationScore,
        reputationTier: creatorProfiles.reputationTier,
        totalArticlesApproved: creatorProfiles.totalArticlesApproved,
        totalQueryContributions: creatorProfiles.totalQueryContributions,
        email: users.email,
      })
      .from(creatorProfiles)
      .innerJoin(users, eq(creatorProfiles.userId, users.id))
      .where(eq(creatorProfiles.id, auth.creatorId))
      .limit(1);

    if (!profile) {
      return NextResponse.json({ error: 'Profile not found.' }, { status: 404 });
    }

    return NextResponse.json(
      { profile },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Creator Profile GET] Error:', err);
    return NextResponse.json({ error: 'Could not load profile.' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`profile:creator:${auth.creatorId}`, 20)) {
    return NextResponse.json({ error: 'Too many profile updates. Please wait a minute.' }, { status: 429 });
  }

  const parsedJson = await parseJsonObject(request);
  if ('error' in parsedJson) return parsedJson.error;

  const validated = parseWithSchema(updateCreatorProfileSchema, parsedJson.data);
  if ('error' in validated) return validated.error;
  const input = validated.data;

  try {
    const { displayName, bio, primaryNiche, safeWebsite, verifiedDomain } = input;
    const rawBadges = Array.isArray(input.verificationBadges)
      ? input.verificationBadges
      : typeof input.verificationBadges === 'string'
        ? input.verificationBadges.split(',')
        : [];
    const badgesList = rawBadges
      .map((b) => b.trim())
      .filter((b) => b.length > 0 && b.length <= 40)
      .slice(0, 6);
    const verificationBadges: Record<string, string | boolean> = badgesList.length > 0
      ? { credentials: badgesList.join(', ') }
      : {};

    const categoriesArr = primaryNiche
      ? primaryNiche
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean)
          .slice(0, 6)
      : ['Technology'];

    const [updated] = await db
      .update(creatorProfiles)
      .set({
        displayName,
        bio: bio || null,
        websiteUrl: safeWebsite,
        primaryCategories: categoriesArr,
        verifiedDomain,
        verificationBadges,
        updatedAt: new Date(),
      })
      .where(eq(creatorProfiles.id, auth.creatorId))
      .returning({
        id: creatorProfiles.id,
        displayName: creatorProfiles.displayName,
        slug: creatorProfiles.slug,
        bio: creatorProfiles.bio,
        websiteUrl: creatorProfiles.websiteUrl,
        primaryCategories: creatorProfiles.primaryCategories,
      });

    return NextResponse.json({ profile: updated });
  } catch (err) {
    console.error('[Creator Profile PATCH] Error:', err);
    return NextResponse.json({ error: 'Could not update profile.' }, { status: 500 });
  }
}
