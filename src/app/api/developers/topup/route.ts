import { NextRequest, NextResponse } from 'next/server';
import { parseJsonObject, requireUser } from '@/lib/auth/request';
import { isRateLimited } from '@/lib/rate-limit';
import { getSiteUrl } from '@/lib/utils';

export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`topup:user:${auth.user.id}`, 10, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many checkout attempts. Please wait a minute.' }, { status: 429 });
  }

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;

  const rawAmount = Number(parsed.data.amountUsd);
  if (!Number.isFinite(rawAmount) || rawAmount < 5 || rawAmount > 100000) {
    return NextResponse.json(
      { error: 'Top-up amount must be between $5.00 and $100,000.00 USD per transaction.' },
      { status: 400 }
    );
  }

  const amountCents = Math.round(rawAmount * 100);
  const siteUrl = getSiteUrl();

  // Primary path: Polar.sh (Merchant of Record — no Stripe account required)
  const polarToken = process.env.POLAR_ACCESS_TOKEN;
  const polarCreditProductId = process.env.POLAR_API_CREDIT_PRODUCT_ID;
  if (polarToken && polarCreditProductId) {
    try {
      const polarBase =
        process.env.POLAR_SERVER === 'sandbox'
          ? 'https://sandbox-api.polar.sh/v1'
          : 'https://api.polar.sh/v1';

      const polarPayload: Record<string, unknown> = {
        products: [polarCreditProductId],
        amount: amountCents,
        success_url: `${siteUrl}/developers?topup=success`,
        allow_discount_codes: false,
        external_customer_id: auth.user.id,
        metadata: {
          type: 'api_credit_topup',
          userId: auth.user.id,
          amountCents: String(amountCents),
        },
      };
      if (auth.user.email) {
        polarPayload.customer_email = auth.user.email;
      }

      let polarRes = await fetch(`${polarBase}/checkouts/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${polarToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(polarPayload),
        signal: AbortSignal.timeout(10_000),
      });

      let checkout = await polarRes.json();
      // Retry without customer_email if Polar rejects the email domain's MX record
      if (!polarRes.ok && polarPayload.customer_email && polarRes.status === 422) {
        delete polarPayload.customer_email;
        polarRes = await fetch(`${polarBase}/checkouts/`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${polarToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(polarPayload),
          signal: AbortSignal.timeout(10_000),
        });
        checkout = await polarRes.json();
      }

      if (!polarRes.ok || !checkout.url) {
        console.error('[Developer Topup Polar] Upstream error:', checkout.detail || checkout.error);
        return NextResponse.json({ error: 'Unable to start Polar top-up checkout. Please try again.' }, { status: 502 });
      }

      return NextResponse.json({ url: checkout.url, amountCents, provider: 'polar' });
    } catch (err) {
      console.error('[Developer Topup Polar] Error:', err);
      return NextResponse.json({ error: 'Polar checkout failed.' }, { status: 500 });
    }
  }

  // Fallback path: Stripe Checkout
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) {
    return NextResponse.json(
      {
        error:
          'Configure POLAR_API_CREDIT_PRODUCT_ID in your environment (with a Pay-What-You-Want Polar product) to enable wallet top-ups.',
      },
      { status: 503 }
    );
  }

  try {
    const params = new URLSearchParams({
      mode: 'payment',
      customer_creation: 'always',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': String(amountCents),
      'line_items[0][price_data][product_data][name]': 'VeraLM API Pay-As-You-Go Credits',
      'line_items[0][price_data][product_data][description]': `$${(amountCents / 100).toFixed(2)} non-expiring API wallet credit ($0.01/request)`,
      'line_items[0][quantity]': '1',
      success_url: `${siteUrl}/developers?topup=success`,
      cancel_url: `${siteUrl}/developers?topup=canceled`,
      client_reference_id: auth.user.id,
      'metadata[type]': 'api_credit_topup',
      'metadata[userId]': auth.user.id,
      'metadata[amountCents]': String(amountCents),
    });

    if (auth.user.email) {
      params.set('customer_email', auth.user.email);
    }

    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
      signal: AbortSignal.timeout(10_000),
    });

    const session = await res.json();
    if (!res.ok || !session.url) {
      console.error('[Developer Topup Stripe] Upstream error:', session.error?.message);
      return NextResponse.json(
        { error: 'Could not create top-up checkout session. Please try again.' },
        { status: 502 }
      );
    }

    return NextResponse.json({ url: session.url, amountCents, provider: 'stripe' });
  } catch (err) {
    console.error('[Developer Topup POST] Error:', err);
    return NextResponse.json({ error: 'Top-up initialization failed.' }, { status: 500 });
  }
}
