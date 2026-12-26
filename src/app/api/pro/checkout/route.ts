import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { parseJsonObject, requireUser } from '@/lib/auth/request';
import { db } from '@/db/client';
import { users } from '@/db/schema';
import { signSessionCookie } from '@/lib/citation-token';
import { isRateLimited } from '@/lib/rate-limit';
import { getSiteUrl } from '@/lib/utils';

export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`pro-checkout:user:${auth.user.id}`, 10, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many checkout attempts. Please wait a minute.' }, { status: 429 });
  }

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;

  try {
    const [existingAccount] = await db
      .select({
        subscriptionTier: users.subscriptionTier,
        proExpiresAt: users.proExpiresAt,
        subscriptionStatus: users.subscriptionStatus,
      })
      .from(users)
      .where(eq(users.id, auth.user.id))
      .limit(1);

    const hasActivePro =
      existingAccount?.subscriptionTier === 'pro' &&
      (existingAccount?.subscriptionStatus === 'active' || existingAccount?.subscriptionStatus === 'trialing') &&
      (!existingAccount.proExpiresAt || existingAccount.proExpiresAt.getTime() > Date.now());

    if (hasActivePro) {
      return NextResponse.json(
        {
          error: 'You already have an active VeraLM Pro subscription.',
          portalAvailable: true,
        },
        { status: 409 }
      );
    }

    const body = parsed.data;
    const billingCycle = body.billingCycle === 'annual' ? 'annual' : 'monthly';
    const siteUrl = getSiteUrl();

    const polarToken = process.env.POLAR_ACCESS_TOKEN;
    const polarProductId =
      billingCycle === 'annual'
        ? process.env.POLAR_PRO_ANNUAL_PRODUCT_ID
        : process.env.POLAR_PRO_MONTHLY_PRODUCT_ID;

    // Primary path: Polar.sh Checkout Session (Merchant of Record)
    if (polarToken && polarProductId) {
      const polarBase =
        process.env.POLAR_SERVER === 'sandbox'
          ? 'https://sandbox-api.polar.sh/v1'
          : 'https://api.polar.sh/v1';

      const polarRes = await fetch(`${polarBase}/checkouts/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${polarToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          products: [polarProductId],
          success_url: `${siteUrl}/pro?upgraded=1`,
          allow_discount_codes: false,
          customer_email: auth.user.email || undefined,
          external_customer_id: auth.user.id,
          metadata: {
            userId: auth.user.id,
            billingCycle,
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });

      const checkout = await polarRes.json();
      if (!polarRes.ok || !checkout.url) {
        console.error('[Pro Checkout Polar] Upstream error:', checkout.detail || checkout.error);
        return NextResponse.json(
          { error: 'Unable to start Polar checkout session. Please try again.' },
          { status: 502 }
        );
      }

      return NextResponse.json({ url: checkout.url });
    }

    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const priceId =
      billingCycle === 'annual'
        ? process.env.STRIPE_PRO_ANNUAL_PRICE_ID
        : process.env.STRIPE_PRO_MONTHLY_PRICE_ID;

    // Production path: Stripe Checkout Session via REST API (no extra SDK dependency)
    if (stripeKey && priceId) {
      const params = new URLSearchParams({
        mode: 'subscription',
        'line_items[0][price]': priceId,
        'line_items[0][quantity]': '1',
        success_url: `${siteUrl}/pro?upgraded=1`,
        cancel_url: `${siteUrl}/pro?canceled=1`,
        client_reference_id: auth.user.id,
        'metadata[userId]': auth.user.id,
        'metadata[billingCycle]': billingCycle,
        'subscription_data[metadata][userId]': auth.user.id,
        'subscription_data[metadata][billingCycle]': billingCycle,
      });
      if (auth.user.email) {
        params.set('customer_email', auth.user.email);
      }

      const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${stripeKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
        signal: AbortSignal.timeout(10_000),
      });

      const session = await stripeRes.json();
      if (!stripeRes.ok || !session.url) {
        console.error('[Pro Checkout Stripe] Upstream error:', session.error?.message);
        return NextResponse.json(
          { error: 'Unable to start Stripe checkout session. Please try again.' },
          { status: 502 }
        );
      }

      return NextResponse.json({ url: session.url });
    }

    // Dev / pre-Stripe test activation when explicitly enabled
    if (process.env.NODE_ENV !== 'production' && process.env.ENABLE_DEV_PRO_UPGRADE === 'true') {
      const days = billingCycle === 'annual' ? 365 : 30;
      const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

      await db
        .insert(users)
        .values({
          id: auth.user.id,
          email: auth.user.email || `${auth.user.id}@veralm.user`,
          role: 'creator',
          subscriptionTier: 'pro',
          proExpiresAt: expiresAt,
          isActive: true,
        })
        .onConflictDoUpdate({
          target: users.id,
          set: {
            subscriptionTier: 'pro',
            proExpiresAt: expiresAt,
            updatedAt: new Date(),
          },
        });

      const res = NextResponse.json({
        upgraded: true,
        subscriptionTier: 'pro',
        proExpiresAt: expiresAt.toISOString(),
      });
      res.cookies.set('veralm_pro_uid', signSessionCookie(auth.user.id, days * 24 * 60 * 60), {
        httpOnly: true,
        sameSite: 'lax',
        secure: false,
        path: '/',
        maxAge: days * 24 * 60 * 60,
      });
      return res;
    }

    return NextResponse.json(
      {
        requiresStripeConfig: true,
        error:
          'Stripe Pro checkout is not configured yet. Set STRIPE_SECRET_KEY and STRIPE_PRO_MONTHLY_PRICE_ID in environment variables.',
      },
      { status: 503 }
    );
  } catch (err) {
    console.error('[Pro Checkout] Error:', err);
    return NextResponse.json({ error: 'Could not start Pro checkout.' }, { status: 500 });
  }
}
