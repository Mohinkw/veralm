import { NextRequest, NextResponse } from 'next/server';
import { eq, inArray, or, sql } from 'drizzle-orm';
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
  licensingAgreements,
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
        let stripeAlreadyCanceled = stripeRes.status === 404;
        if (!stripeRes.ok && !stripeAlreadyCanceled && stripeRes.status === 400) {
          const errJson = (await stripeRes.json().catch(() => ({}))) as {
            error?: { code?: string; message?: string };
          };
          const errMsg = errJson?.error?.message || '';
          if (errJson?.error?.code === 'resource_missing' || /already\s*cancel/i.test(errMsg)) {
            stripeAlreadyCanceled = true;
          } else {
            // Confirm subscription state via GET before accepting a 400 (VLM-6-01)
            const checkRes = await fetch(
              `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(billingAccount.providerSubscriptionId)}`,
              {
                headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
                signal: AbortSignal.timeout(10_000),
              }
            ).catch(() => null);
            if (checkRes?.ok) {
              const subJson = (await checkRes.json().catch(() => ({}))) as { status?: string };
              stripeAlreadyCanceled = subJson.status === 'canceled' || subJson.status === 'incomplete_expired';
            }
          }
        }
        if (!stripeRes.ok && !stripeAlreadyCanceled) {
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
        // Never swallow HTTP 403 (insufficient scope/auth error); verify state on 422 before proceeding (VLM-6-01)
        let polarAlreadyCanceled = polarRes.status === 404 || polarRes.status === 410;
        if (!polarRes.ok && !polarAlreadyCanceled && polarRes.status === 422) {
          const checkRes = await fetch(
            `${polarBase}/v1/subscriptions/${encodeURIComponent(billingAccount.providerSubscriptionId)}`,
            {
              headers: { Authorization: `Bearer ${process.env.POLAR_ACCESS_TOKEN}` },
              signal: AbortSignal.timeout(10_000),
            }
          ).catch(() => null);
          if (checkRes?.ok) {
            const subJson = (await checkRes.json().catch(() => ({}))) as { status?: string };
            polarAlreadyCanceled = subJson.status === 'canceled' || subJson.status === 'revoked';
          }
        }
        if (!polarRes.ok && !polarAlreadyCanceled) {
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
      await tx
        .delete(articleRatings)
        .where(or(eq(articleRatings.userId, userId), eq(articleRatings.raterKey, `user:${userId}`)));
      await tx.delete(sharedAnswers).where(eq(sharedAnswers.createdBy, userId));
      if (userEmail) {
        await tx
          .delete(creatorApplications)
          .where(sql`LOWER(${creatorApplications.email}) = LOWER(${userEmail})`);
        await tx
          .delete(contactSubmissions)
          .where(sql`LOWER(${contactSubmissions.email}) = LOWER(${userEmail})`);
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
              status: 'withdrawn',
              licensingStatus: 'withdrawn',
              withdrawalEffectiveAt: now,
              updatedAt: now,
            })
            .where(inArray(articles.id, articleIds));
          await tx.delete(articleEmbeddings).where(inArray(articleEmbeddings.articleId, articleIds));
        }

        await tx
          .update(licensingAgreements)
          .set({ isCurrent: false, revokedAt: now, ipAddress: null, userAgent: null })
          .where(eq(licensingAgreements.creatorId, profile.id));

        await tx.delete(creatorPayoutMethods).where(eq(creatorPayoutMethods.creatorId, profile.id));
        await tx
          .update(creatorProfiles)
          .set({
            displayName: 'Deleted User',
            slug: `deleted-${userId.slice(0, 8)}`,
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
    res.cookies.delete('veralm_cid');
    return res;
  } catch (err) {
    console.error('[Account Delete POST] Error:', err);
    return NextResponse.json({ error: 'Could not delete account.' }, { status: 500 });
  }
}
