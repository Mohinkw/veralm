import { NextRequest, NextResponse } from 'next/server';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  apiKeys,
  articleEmbeddings,
  articleRatings,
  articles,
  auditLog,
  contactSubmissions,
  conversations,
  creatorApplications,
  creatorPayoutMethods,
  creatorProfiles,
  searchQueries,
  sharedAnswers,
  users,
} from '@/db/schema';
import { requireUser } from '@/lib/auth/request';
import { createServerClient } from '@/lib/supabase';
import { isRateLimited } from '@/lib/rate-limit';
import { invalidateQueryCacheForArticle } from '@/lib/ai';

/**
 * POST /api/account/delete
 * GDPR/CCPA account deletion: cancels active billing subscriptions, deletes Supabase Auth identity,
 * deletes conversations/API keys/payout methods, and anonymizes personal PII on users/creator_profiles.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUser(request, { allowPendingDeletion: true });
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`account-delete:user:${auth.user.id}`, 3, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many deletion requests. Please wait.' }, { status: 429 });
  }

  try {
    const userId = auth.user.id;
    const anonymizedEmail = `deleted-${userId.slice(0, 8)}@deleted.veralm.local`;

    // 1. Cancel any active Stripe/Polar Pro subscription synchronously and fail if provider rejects
    const [billingAccount] = await db
      .select({
        email: users.email,
        billingProvider: users.billingProvider,
        providerSubscriptionId: users.providerSubscriptionId,
        subscriptionStatus: users.subscriptionStatus,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    const alreadyScrubbed = billingAccount?.email === anonymizedEmail;
    const isTerminalSub = ['canceled', 'revoked', 'refunded', 'inactive', 'incomplete_expired'].includes(
      billingAccount?.subscriptionStatus || ''
    );

    if (!alreadyScrubbed && billingAccount?.providerSubscriptionId && !isTerminalSub) {
      if (billingAccount.billingProvider === 'stripe') {
        if (!process.env.STRIPE_SECRET_KEY) {
          return NextResponse.json(
            { error: 'Unable to cancel active Stripe subscription right now.' },
            { status: 502 }
          );
        }
        const stripeRes = await fetch(
          `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(billingAccount.providerSubscriptionId)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
            signal: AbortSignal.timeout(10_000),
          }
        );
        if (!stripeRes.ok && stripeRes.status !== 404 && stripeRes.status !== 400) {
          console.error('[Account Delete] Stripe cancel failed:', stripeRes.status);
          return NextResponse.json(
            { error: 'Could not cancel active Stripe subscription. Please try again.' },
            { status: 502 }
          );
        }
      } else if (billingAccount.billingProvider === 'polar') {
        if (!process.env.POLAR_ACCESS_TOKEN) {
          return NextResponse.json(
            { error: 'Unable to cancel active Polar subscription right now.' },
            { status: 502 }
          );
        }
        const polarBase =
          process.env.POLAR_SERVER === 'sandbox' ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh';
        const polarRes = await fetch(
          `${polarBase}/v1/subscriptions/${encodeURIComponent(billingAccount.providerSubscriptionId)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${process.env.POLAR_ACCESS_TOKEN}` },
            signal: AbortSignal.timeout(10_000),
          }
        );
        if (!polarRes.ok && ![403, 404, 410, 422].includes(polarRes.status)) {
          console.error('[Account Delete] Polar cancel failed:', polarRes.status);
          return NextResponse.json(
            { error: 'Could not cancel active Polar subscription. Please try again.' },
            { status: 502 }
          );
        }
      }
    }

    const userEmail = auth.user.email?.trim().toLowerCase() ?? null;
    const withdrawnArticleIds: string[] = [];

    // 2. Purge personal tables, withdraw articles/embeddings, & scrub PII inside a single DB transaction FIRST
    //    (skip if a prior attempt already scrubbed DB and is now retrying Auth deletion).
    if (!alreadyScrubbed) {
      await db.transaction(async (tx) => {
      const now = new Date();
      await tx.delete(conversations).where(eq(conversations.userId, userId));
      await tx.delete(apiKeys).where(eq(apiKeys.userId, userId));
      await tx.delete(articleRatings).where(eq(articleRatings.userId, userId));
      await tx.delete(sharedAnswers).where(eq(sharedAnswers.createdBy, userId));
      if (userEmail) {
        await tx.delete(creatorApplications).where(eq(creatorApplications.email, userEmail));
        await tx.delete(contactSubmissions).where(eq(contactSubmissions.email, userEmail));
      }
      await tx
        .update(searchQueries)
        .set({ queryText: '[deleted]', responseText: null, userId: null })
        .where(eq(searchQueries.userId, userId));

      const [profile] = await tx
        .select({ id: creatorProfiles.id })
        .from(creatorProfiles)
        .where(eq(creatorProfiles.userId, userId))
        .limit(1);

      if (profile) {
        const creatorArticles = await tx
          .select({ id: articles.id })
          .from(articles)
          .where(eq(articles.creatorId, profile.id));

        if (creatorArticles.length > 0) {
          const articleIds = creatorArticles.map((a) => a.id);
          withdrawnArticleIds.push(...articleIds);
          await tx
            .update(articles)
            .set({
              licensingStatus: 'withdrawn',
              withdrawalEffectiveAt: now,
              updatedAt: now,
            })
            .where(inArray(articles.id, articleIds));
          await tx.delete(articleEmbeddings).where(inArray(articleEmbeddings.articleId, articleIds));
        }

        await tx.delete(creatorPayoutMethods).where(eq(creatorPayoutMethods.creatorId, profile.id));
        await tx
          .update(creatorProfiles)
          .set({
            displayName: 'Deleted User',
            bio: null,
            country: null,
            websiteUrl: null,
            profileImageUrl: null,
            socialLinks: {},
            qualifications: null,
            verifiedDomain: null,
            verificationMethod: null,
            verificationBadges: {},
            stripeAccountId: null,
            paymentEmail: null,
            taxCountry: null,
            taxId: null,
            isActive: false,
            updatedAt: now,
          })
          .where(eq(creatorProfiles.id, profile.id));
      }

      await tx
        .update(users)
        .set({
          email: anonymizedEmail,
          isActive: false,
          subscriptionTier: 'free',
          subscriptionStatus: 'canceled',
          billingProvider: null,
          stripeCustomerId: null,
          providerSubscriptionId: null,
          proExpiresAt: null,
          updatedAt: now,
        })
        .where(eq(users.id, userId));

      await tx.insert(auditLog).values({
        actorId: userId,
        actorRole: 'creator',
        action: 'account.deleted_gdpr',
        entityType: 'users',
        entityId: userId,
      });
    });
    }

    if (withdrawnArticleIds.length > 0) {
      await Promise.allSettled(
        withdrawnArticleIds.map((articleId) => invalidateQueryCacheForArticle(articleId))
      );
    }

    // 3. Delete Supabase Auth identity after DB scrub succeeds
    const { error: authDelError } = await createServerClient().auth.admin.deleteUser(userId);
    if (authDelError && !/not\s*found/i.test(authDelError.message || '')) {
      console.error('[Account Delete] Auth user delete failed:', authDelError.message);
      return NextResponse.json(
        { error: 'Account data was scrubbed, but authentication identity deletion failed. Please retry or contact support.' },
        { status: 502 }
      );
    }

    const res = NextResponse.json({ deleted: true });
    res.cookies.delete('veralm_reader_uid');
    res.cookies.delete('veralm_pro_uid');
    return res;
  } catch (err) {
    console.error('[Account Delete POST] Error:', err);
    return NextResponse.json({ error: 'Could not delete account.' }, { status: 500 });
  }
}
