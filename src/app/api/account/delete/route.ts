import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  apiKeys,
  auditLog,
  conversations,
  creatorPayoutMethods,
  creatorProfiles,
  searchQueries,
  users,
} from '@/db/schema';
import { requireUser } from '@/lib/auth/request';
import { createServerClient } from '@/lib/supabase';
import { isRateLimited } from '@/lib/rate-limit';

/**
 * POST /api/account/delete
 * GDPR/CCPA account deletion: cancels active billing subscriptions, deletes Supabase Auth identity,
 * deletes conversations/API keys/payout methods, and anonymizes personal PII on users/creator_profiles.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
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
        billingProvider: users.billingProvider,
        providerSubscriptionId: users.providerSubscriptionId,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (billingAccount?.providerSubscriptionId) {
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
        if (!stripeRes.ok && stripeRes.status !== 404) {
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
        if (!polarRes.ok && polarRes.status !== 404) {
          console.error('[Account Delete] Polar cancel failed:', polarRes.status);
          return NextResponse.json(
            { error: 'Could not cancel active Polar subscription. Please try again.' },
            { status: 502 }
          );
        }
      }
    }

    // 2. Delete Supabase Auth identity first so failed auth deletion aborts before reporting success
    const { error: authDelError } = await createServerClient().auth.admin.deleteUser(userId);
    if (authDelError && !/not\s*found/i.test(authDelError.message || '')) {
      console.error('[Account Delete] Auth user delete failed:', authDelError.message);
      return NextResponse.json(
        { error: 'Could not complete authentication identity deletion. Please try again.' },
        { status: 502 }
      );
    }

    // 3. Purge personal tables & scrub PII inside a single DB transaction
    await db.transaction(async (tx) => {
      await tx.delete(conversations).where(eq(conversations.userId, userId));
      await tx.delete(apiKeys).where(eq(apiKeys.userId, userId));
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
            updatedAt: new Date(),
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
          updatedAt: new Date(),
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

    const res = NextResponse.json({ deleted: true });
    res.cookies.delete('veralm_reader_uid');
    res.cookies.delete('veralm_pro_uid');
    return res;
  } catch (err) {
    console.error('[Account Delete POST] Error:', err);
    return NextResponse.json({ error: 'Could not delete account.' }, { status: 500 });
  }
}
