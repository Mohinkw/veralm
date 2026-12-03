import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  apiKeys,
  articles,
  conversations,
  creatorEarnings,
  creatorProfiles,
  users,
} from '@/db/schema';
import { requireUser } from '@/lib/auth/request';
import { isRateLimited } from '@/lib/rate-limit';

export async function GET(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`account-export:user:${auth.user.id}`, 5)) {
    return NextResponse.json({ error: 'Too many export requests. Please wait.' }, { status: 429 });
  }

  try {
    const [account] = await db
      .select({
        id: users.id,
        email: users.email,
        role: users.role,
        subscriptionTier: users.subscriptionTier,
        proExpiresAt: users.proExpiresAt,
        apiCreditBalanceCents: users.apiCreditBalanceCents,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, auth.user.id))
      .limit(1);

    const [profile] = await db
      .select({
        id: creatorProfiles.id,
        displayName: creatorProfiles.displayName,
        slug: creatorProfiles.slug,
        bio: creatorProfiles.bio,
        country: creatorProfiles.country,
        websiteUrl: creatorProfiles.websiteUrl,
        primaryCategories: creatorProfiles.primaryCategories,
        reputationTier: creatorProfiles.reputationTier,
        createdAt: creatorProfiles.createdAt,
      })
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, auth.user.id))
      .limit(1);

    const userArticles = profile
      ? await db
          .select({
            id: articles.id,
            title: articles.title,
            slug: articles.slug,
            status: articles.status,
            createdAt: articles.createdAt,
          })
          .from(articles)
          .where(eq(articles.creatorId, profile.id))
      : [];

    const userEarnings = profile
      ? await db
          .select({
            revenuePeriod: creatorEarnings.revenuePeriod,
            creatorNetEarnings: creatorEarnings.creatorNetEarnings,
            status: creatorEarnings.status,
          })
          .from(creatorEarnings)
          .where(eq(creatorEarnings.creatorId, profile.id))
      : [];

    const userConversations = await db
      .select({
        id: conversations.id,
        title: conversations.title,
        createdAt: conversations.createdAt,
      })
      .from(conversations)
      .where(eq(conversations.userId, auth.user.id));

    const userApiKeys = await db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        keyPrefix: apiKeys.keyPrefix,
        tier: apiKeys.tier,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.userId, auth.user.id));

    return NextResponse.json(
      {
        exportedAt: new Date().toISOString(),
        account,
        creatorProfile: profile ?? null,
        articles: userArticles,
        earnings: userEarnings,
        conversations: userConversations,
        apiKeys: userApiKeys,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Account Export GET] Error:', err);
    return NextResponse.json({ error: 'Could not export account data.' }, { status: 500 });
  }
}
