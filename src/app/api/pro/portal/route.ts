import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { requireUser } from '@/lib/auth/request';
import { db } from '@/db/client';
import { users } from '@/db/schema';
import { getSiteUrl } from '@/lib/utils';
import { isRateLimited } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`pro-portal:post:${auth.user.id}`, 10, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 });
  }

  try {
    const [account] = await db
      .select({
        billingProvider: users.billingProvider,
        stripeCustomerId: users.stripeCustomerId,
        subscriptionTier: users.subscriptionTier,
      })
      .from(users)
      .where(eq(users.id, auth.user.id))
      .limit(1);

    if (!account || account.subscriptionTier !== 'pro') {
      return NextResponse.json(
        { error: 'No active Pro subscription found for this account.' },
        { status: 404 }
      );
    }

    const siteUrl = getSiteUrl();

    if (account.billingProvider === 'stripe' && account.stripeCustomerId && process.env.STRIPE_SECRET_KEY) {
      const params = new URLSearchParams({
        customer: account.stripeCustomerId,
        return_url: `${siteUrl}/pro`,
      });
      const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
        signal: AbortSignal.timeout(10_000),
      });
      const portal = (await res.json()) as { url?: string; error?: { message?: string } };
      if (!res.ok || !portal.url) {
        console.error('[Pro Portal Stripe] Upstream error:', portal.error?.message);
        return NextResponse.json(
          { error: 'Could not open billing portal.' },
          { status: 502 }
        );
      }
      return NextResponse.json({ url: portal.url });
    }

    if (account.billingProvider === 'polar' || process.env.POLAR_ACCESS_TOKEN) {
      const portalUrl =
        process.env.POLAR_SERVER === 'sandbox'
          ? 'https://sandbox.polar.sh/purchases/subscriptions'
          : 'https://polar.sh/purchases/subscriptions';
      return NextResponse.json({ url: portalUrl });
    }

    return NextResponse.json(
      { error: 'Billing portal is unavailable. Contact support@veralm.com for subscription changes.' },
      { status: 503 }
    );
  } catch (err) {
    console.error('[Pro Portal POST] Error:', err);
    return NextResponse.json({ error: 'Unable to open subscription portal.' }, { status: 500 });
  }
}
