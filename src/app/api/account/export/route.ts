import { NextRequest, NextResponse } from 'next/server';
import { desc, eq, or, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  apiCreditTransactions,
  apiKeys,
  articleRatings,
  articles,
  contactSubmissions,
  conversationMessages,
  conversations,
  creatorApplications,
  creatorEarnings,
  creatorPayoutMethods,
  creatorProfiles,
  licensingAgreements,
  searchQueries,
  sharedAnswers,
  users,
} from '@/db/schema';
import { requireUser } from '@/lib/auth/request';
import { isRateLimited } from '@/lib/rate-limit';

function maskPayoutId(id: string): string {
  if (!id) return '***';
  if (id.includes('@')) {
    const [local, domain] = id.split('@');
    return `${local.slice(0, 2)}***@${domain}`;
  }
  return id.length <= 4 ? '****' : `•••• ${id.slice(-4)}`;
}

export async function GET(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`account-export:user:${auth.user.id}`, 5, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many export requests. Please wait.' }, { status: 429 });
  }

  const rawLimit = Number(request.nextUrl.searchParams.get('limit') || '500');
  const rawOffset = Number(request.nextUrl.searchParams.get('offset') || '0');
  const pageLimit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), 2000) : 500;
  const pageOffset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;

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
        qualifications: creatorProfiles.qualifications,
        verifiedDomain: creatorProfiles.verifiedDomain,
        verificationBadges: creatorProfiles.verificationBadges,
        socialLinks: creatorProfiles.socialLinks,
        paymentEmail: creatorProfiles.paymentEmail,
        reputationTier: creatorProfiles.reputationTier,
        taxCountry: creatorProfiles.taxCountry,
        taxId: creatorProfiles.taxId,
        createdAt: creatorProfiles.createdAt,
      })
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, auth.user.id))
      .limit(1);

    const userEmail = (account?.email || auth.user.email || '').trim().toLowerCase();

    const [
      userArticles,
      userEarnings,
      userPayoutMethods,
      userAgreements,
      userConversations,
      userConvMessages,
      userSearchQueries,
      userSharedAnswers,
      userApplications,
      userContactSubmissions,
      userApiKeys,
      userWalletTxs,
      userRatings,
    ] = await Promise.all([
      profile
        ? db
            .select({
              id: articles.id,
              title: articles.title,
              slug: articles.slug,
              excerpt: articles.excerpt,
              content: articles.content,
              status: articles.status,
              licensingStatus: articles.licensingStatus,
              createdAt: articles.createdAt,
            })
            .from(articles)
            .where(eq(articles.creatorId, profile.id))
        : Promise.resolve([]),
      profile
        ? db
            .select({
              revenuePeriod: creatorEarnings.revenuePeriod,
              creatorNetEarnings: creatorEarnings.creatorNetEarnings,
              status: creatorEarnings.status,
              paidAt: creatorEarnings.paidAt,
            })
            .from(creatorEarnings)
            .where(eq(creatorEarnings.creatorId, profile.id))
        : Promise.resolve([]),
      profile
        ? db
            .select({
              id: creatorPayoutMethods.id,
              methodType: creatorPayoutMethods.methodType,
              label: creatorPayoutMethods.label,
              accountIdentifier: creatorPayoutMethods.accountIdentifier,
              currency: creatorPayoutMethods.currency,
              isDefault: creatorPayoutMethods.isDefault,
            })
            .from(creatorPayoutMethods)
            .where(eq(creatorPayoutMethods.creatorId, profile.id))
        : Promise.resolve([]),
      profile
        ? db
            .select({
              id: licensingAgreements.id,
              agreementVersion: licensingAgreements.agreementVersion,
              agreedAt: licensingAgreements.agreedAt,
              isCurrent: licensingAgreements.isCurrent,
              revokedAt: licensingAgreements.revokedAt,
            })
            .from(licensingAgreements)
            .where(eq(licensingAgreements.creatorId, profile.id))
        : Promise.resolve([]),
      db
        .select({
          id: conversations.id,
          title: conversations.title,
          createdAt: conversations.createdAt,
        })
        .from(conversations)
        .where(eq(conversations.userId, auth.user.id)),
      db
        .select({
          id: conversationMessages.id,
          conversationId: conversationMessages.conversationId,
          role: conversationMessages.role,
          content: conversationMessages.content,
          feedback: conversationMessages.feedback,
          createdAt: conversationMessages.createdAt,
        })
        .from(conversationMessages)
        .where(eq(conversationMessages.userId, auth.user.id))
        .orderBy(desc(conversationMessages.createdAt))
        .limit(pageLimit + 1)
        .offset(pageOffset),
      db
        .select({
          id: searchQueries.id,
          sessionId: searchQueries.sessionId,
          queryText: searchQueries.queryText,
          responseText: searchQueries.responseText,
          userRating: searchQueries.userRating,
          createdAt: searchQueries.createdAt,
        })
        .from(searchQueries)
        .where(eq(searchQueries.userId, auth.user.id))
        .orderBy(desc(searchQueries.createdAt))
        .limit(pageLimit + 1)
        .offset(pageOffset),
      db
        .select({
          id: sharedAnswers.id,
          slug: sharedAnswers.slug,
          queryText: sharedAnswers.queryText,
          answerText: sharedAnswers.answerText,
          createdAt: sharedAnswers.createdAt,
        })
        .from(sharedAnswers)
        .where(eq(sharedAnswers.createdBy, auth.user.id)),
      userEmail
        ? db
            .select({
              id: creatorApplications.id,
              fullName: creatorApplications.fullName,
              country: creatorApplications.country,
              bio: creatorApplications.bio,
              qualifications: creatorApplications.qualifications,
              status: creatorApplications.status,
              createdAt: creatorApplications.createdAt,
            })
            .from(creatorApplications)
            .where(sql`LOWER(${creatorApplications.email}) = LOWER(${userEmail})`)
        : Promise.resolve([]),
      userEmail
        ? db
            .select({
              id: contactSubmissions.id,
              subject: contactSubmissions.subject,
              message: contactSubmissions.message,
              createdAt: contactSubmissions.createdAt,
            })
            .from(contactSubmissions)
            .where(sql`LOWER(${contactSubmissions.email}) = LOWER(${userEmail})`)
        : Promise.resolve([]),
      db
        .select({
          id: apiKeys.id,
          name: apiKeys.name,
          keyPrefix: apiKeys.keyPrefix,
          tier: apiKeys.tier,
          createdAt: apiKeys.createdAt,
        })
        .from(apiKeys)
        .where(eq(apiKeys.userId, auth.user.id)),
      db
        .select({
          id: apiCreditTransactions.id,
          amountCents: apiCreditTransactions.amountCents,
          balanceAfterCents: apiCreditTransactions.balanceAfterCents,
          txType: apiCreditTransactions.txType,
          description: apiCreditTransactions.description,
          createdAt: apiCreditTransactions.createdAt,
        })
        .from(apiCreditTransactions)
        .where(eq(apiCreditTransactions.userId, auth.user.id))
        .orderBy(desc(apiCreditTransactions.createdAt))
        .limit(pageLimit + 1)
        .offset(pageOffset),
      db
        .select({
          articleId: articleRatings.articleId,
          rating: articleRatings.rating,
          createdAt: articleRatings.createdAt,
        })
        .from(articleRatings)
        .where(
          or(
            eq(articleRatings.userId, auth.user.id),
            eq(articleRatings.raterKey, `user:${auth.user.id}`)
          )
        ),
    ]);

    const safeProfile = profile
      ? {
          id: profile.id,
          displayName: profile.displayName,
          slug: profile.slug,
          bio: profile.bio,
          country: profile.country,
          websiteUrl: profile.websiteUrl,
          primaryCategories: profile.primaryCategories,
          qualifications: profile.qualifications,
          verifiedDomain: profile.verifiedDomain,
          verificationBadges: profile.verificationBadges,
          socialLinks: profile.socialLinks,
          paymentEmail: profile.paymentEmail ? maskPayoutId(profile.paymentEmail) : null,
          reputationTier: profile.reputationTier,
          taxCountry: profile.taxCountry,
          hasTaxIdOnFile: Boolean(profile.taxId),
          createdAt: profile.createdAt,
        }
      : null;

    const hasMoreConvMessages = userConvMessages.length > pageLimit;
    const hasMoreSearchQueries = userSearchQueries.length > pageLimit;
    const hasMoreWalletTxs = userWalletTxs.length > pageLimit;
    const anyHasMore = hasMoreConvMessages || hasMoreSearchQueries || hasMoreWalletTxs;

    return NextResponse.json(
      {
        exportedAt: new Date().toISOString(),
        pagination: {
          offset: pageOffset,
          limit: pageLimit,
          hasMore: {
            conversationMessages: hasMoreConvMessages,
            searchQueries: hasMoreSearchQueries,
            walletTransactions: hasMoreWalletTxs,
          },
          nextOffset: anyHasMore ? pageOffset + pageLimit : null,
        },
        account,
        creatorProfile: safeProfile,
        payoutMethods: userPayoutMethods.map((m) => ({
          ...m,
          accountIdentifier: maskPayoutId(m.accountIdentifier),
        })),
        articles: userArticles,
        earnings: userEarnings,
        licensingAgreements: userAgreements,
        conversations: userConversations,
        conversationMessages: userConvMessages.slice(0, pageLimit),
        searchQueries: userSearchQueries.slice(0, pageLimit),
        sharedAnswers: userSharedAnswers,
        creatorApplications: userApplications,
        contactSubmissions: userContactSubmissions,
        apiKeys: userApiKeys,
        walletTransactions: userWalletTxs.slice(0, pageLimit),
        articleRatings: userRatings,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Account Export GET] Error:', err);
    return NextResponse.json({ error: 'Could not export account data.' }, { status: 500 });
  }
}
