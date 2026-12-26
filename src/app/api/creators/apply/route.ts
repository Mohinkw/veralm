import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '@/db/client';
import { creatorApplications } from '@/db/schema';
import { createServerClient } from '@/lib/supabase';
import { parseJsonObject } from '@/lib/auth/request';
import { extractClientIp, isRateLimited, toValidInet } from '@/lib/rate-limit';
import { generateSlug, getSiteUrl, sanitizeHttpUrl } from '@/lib/utils';
import {
  CREATOR_LICENSING_AGREEMENT_VERSION,
  getCanonicalAgreementSha256,
} from '@/lib/legal/agreement';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/creators/apply
 * Stores pre-verification creator application in creator_applications and sends an
 * email verification link (avoiding unauthenticated auth.users squatting and email enumeration).
 */
export async function POST(request: NextRequest) {
  // Handle confirmation form POST from GET verification landing page (VLM-10-01)
  const contentType = request.headers.get('content-type') || '';
  if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
    const form = await request.formData();
    const token = String(form.get('token') || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      return NextResponse.json({ error: 'Invalid or expired verification token.' }, { status: 400 });
    }
    return executeCreatorVerification(token, request);
  }

  const ip = extractClientIp(request);
  if (await isRateLimited(`apply:ip:${ip}`, 5, { failClosedOnRedisError: true })) {
    return NextResponse.json(
      { error: 'Too many applications from this IP. Please try again later.' },
      { status: 429 }
    );
  }

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;

  try {
    const body = parsed.data;
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const country = typeof body.country === 'string' ? body.country.trim() : '';
    const websiteRaw = typeof body.website === 'string' ? body.website.trim() : '';
    const bio = typeof body.bio === 'string' ? body.bio.trim() : '';
    const primaryCategory = typeof body.primaryCategory === 'string' ? body.primaryCategory.trim() : '';
    const secondaryCategories = Array.isArray(body.secondaryCategories)
      ? body.secondaryCategories.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];
    const qualifications = typeof body.qualifications === 'string' ? body.qualifications.trim() : '';
    const yearsExperience = body.yearsExperience;
    const agreedToTerms = body.agreedToTerms === true;
    const agreedToLicensing = body.agreedToLicensing === true;

    if (!fullName || !EMAIL_RE.test(email) || !country || !bio || !primaryCategory || !qualifications) {
      return NextResponse.json({ error: 'All required fields must be filled out validly.' }, { status: 400 });
    }

    // Per-email cooldown prevents rotating-IP Resend inbox bombing (VLM-10-01)
    const emailHash = crypto.createHash('sha256').update(email).digest('hex').slice(0, 24);
    if (await isRateLimited(`apply:email:${emailHash}`, 2, { failClosedOnRedisError: true })) {
      return NextResponse.json(
        {
          success: true,
          message: 'Application received. Check your email to verify your address and complete onboarding.',
        },
        { status: 201 }
      );
    }
    if (!agreedToTerms || !agreedToLicensing) {
      return NextResponse.json({ error: 'Must agree to Terms of Service and Licensing Agreement.' }, { status: 400 });
    }

    let safeWebsite: string | null = null;
    if (websiteRaw) {
      safeWebsite = sanitizeHttpUrl(websiteRaw);
      if (!safeWebsite) {
        return NextResponse.json({ error: 'Website must be a valid http:// or https:// URL.' }, { status: 400 });
      }
    }

    const parsedYears =
      yearsExperience !== undefined && yearsExperience !== null && String(yearsExperience).trim() !== ''
        ? Number.parseInt(String(yearsExperience), 10)
        : null;
    const categories = Array.from(new Set([primaryCategory, ...secondaryCategories])).slice(0, 8);
    const cleanIp = toValidInet(ip);
    const userAgent = (request.headers.get('user-agent') || 'unknown').slice(0, 500);

    const resendKey = process.env.RESEND_API_KEY?.trim();
    if (!resendKey || resendKey.includes('placeholder')) {
      return NextResponse.json(
        { error: 'Email delivery service is temporarily unavailable. Please try again later.' },
        { status: 503 }
      );
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    await db.insert(creatorApplications).values({
      email,
      fullName: fullName.slice(0, 100),
      country: country.slice(0, 80),
      websiteUrl: safeWebsite,
      bio: bio.slice(0, 2000),
      primaryCategories: categories,
      qualifications: qualifications.slice(0, 500),
      yearsOfExperience: parsedYears !== null && Number.isFinite(parsedYears) ? parsedYears : null,
      agreementVersion: CREATOR_LICENSING_AGREEMENT_VERSION,
      agreementTextHash: getCanonicalAgreementSha256(),
      tokenHash,
      ipAddress: cleanIp,
      userAgent,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const siteUrl = getSiteUrl();
    const verifyUrl = `${siteUrl}/api/creators/apply?token=${rawToken}`;

    let emailDelivered = false;
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: process.env.EMAIL_FROM || 'support@veralm.com',
          to: email,
          subject: 'Verify your VeraLM Creator Application',
          text: `Hi ${fullName},\n\nClick the link below within 24 hours to verify your email and complete your VeraLM creator onboarding:\n\n${verifyUrl}\n`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      emailDelivered = res.ok;
      if (!res.ok) {
        console.error('[Creator Apply] Resend API returned non-OK status:', res.status);
      }
    } catch (err) {
      console.error('[Creator Apply] Email send error:', err);
    }

    if (!emailDelivered) {
      await db.delete(creatorApplications).where(eq(creatorApplications.tokenHash, tokenHash));
      return NextResponse.json(
        { error: 'Failed to send verification email. Please try again later.' },
        { status: 503 }
      );
    }

    // Uniform response prevents email enumeration
    return NextResponse.json(
      {
        success: true,
        message: 'Application received. Check your email to verify your address and complete onboarding.',
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('[Creator Apply] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

async function executeCreatorVerification(token: string, request: NextRequest) {
  const ip = extractClientIp(request);
  if (await isRateLimited(`apply-verify:ip:${ip}`, 20, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many verification attempts. Please wait a minute.' }, { status: 429 });
  }

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = new Date();
  const siteUrl = getSiteUrl();

  let claimedAppId: string | null = null;
  const rollbackClaim = async () => {
    if (!claimedAppId) return;
    try {
      await db
        .update(creatorApplications)
        .set({ status: 'pending_verification' })
        .where(
          and(
            eq(creatorApplications.id, claimedAppId),
            eq(creatorApplications.status, 'processing')
          )
        );
    } catch (rbErr) {
      console.error('[Creator Apply Verify] Rollback error:', rbErr);
    }
  };

  try {
    const [app] = await db
      .update(creatorApplications)
      .set({ status: 'processing' })
      .where(
        and(
          eq(creatorApplications.tokenHash, tokenHash),
          eq(creatorApplications.status, 'pending_verification'),
          gt(creatorApplications.expiresAt, now)
        )
      )
      .returning();

    if (!app) {
      return NextResponse.json({ error: 'Verification link is invalid or has expired.' }, { status: 404 });
    }
    claimedAppId = app.id;

    const supabase = createServerClient();
    const { data: existingUser } = await supabase
      .from('users')
      .select('id, is_active')
      .eq('email', app.email)
      .maybeSingle();

    if (existingUser) {
      if (existingUser.is_active === false) {
        await rollbackClaim();
        return NextResponse.json({ error: 'Account is suspended.' }, { status: 403 });
      }

      const { data: currentProfile } = await supabase
        .from('creator_profiles')
        .select('slug, is_active')
        .eq('user_id', existingUser.id)
        .maybeSingle();

      if (currentProfile && currentProfile.is_active === false) {
        await rollbackClaim();
        return NextResponse.json({ error: 'Creator account is suspended.' }, { status: 403 });
      }

      const slugBase = generateSlug(app.fullName) || 'creator';
      const slug = currentProfile?.slug || `${slugBase}-${existingUser.id.slice(0, 8)}`;

      const { data: existingProfile, error: profileErr } = await supabase
        .from('creator_profiles')
        .upsert(
          {
            user_id: existingUser.id,
            display_name: app.fullName,
            slug,
            bio: app.bio,
            country: app.country,
            website_url: app.websiteUrl,
            primary_categories: app.primaryCategories,
            qualifications: app.qualifications,
            years_of_experience: app.yearsOfExperience,
            onboarding_completed: true,
            agreed_to_terms_at: now.toISOString(),
          },
          { onConflict: 'user_id' }
        )
        .select('id')
        .single();

      if (profileErr || !existingProfile) {
        console.error('[Creator Apply Verify] Profile upsert error:', profileErr);
        await rollbackClaim();
        return NextResponse.json({ error: 'Unable to provision creator profile.' }, { status: 500 });
      }

      await supabase
        .from('licensing_agreements')
        .update({ is_current: false })
        .eq('creator_id', existingProfile.id)
        .eq('is_current', true);

      const { error: agreeErr } = await supabase.from('licensing_agreements').insert({
        creator_id: existingProfile.id,
        agreement_version: app.agreementVersion,
        agreement_text_hash: app.agreementTextHash,
        ip_address: app.ipAddress,
        user_agent: app.userAgent,
        is_current: true,
      });

      if (agreeErr) {
        console.error('[Creator Apply Verify] Agreement insert error:', agreeErr);
        await rollbackClaim();
        return NextResponse.json({ error: 'Unable to record creator licensing agreement.' }, { status: 500 });
      }

      await db
        .update(creatorApplications)
        .set({ status: 'completed', verifiedAt: now })
        .where(eq(creatorApplications.id, app.id));
      return NextResponse.redirect(`${siteUrl}/login?verified=1`, 303);
    }

    const { data: invited, error: inviteErr } = await supabase.auth.admin.inviteUserByEmail(app.email, {
      redirectTo: `${siteUrl}/auth/callback?next=/creators/dashboard`,
      data: { full_name: app.fullName, role: 'creator' },
    });

    if (inviteErr || !invited.user) {
      console.error('[Creator Apply Verify] Invite error:', inviteErr);
      await rollbackClaim();
      return NextResponse.json({ error: 'Unable to complete creator invitation.' }, { status: 500 });
    }

    const userId = invited.user.id;
    const slugBase = generateSlug(app.fullName) || 'creator';
    const slug = `${slugBase}-${userId.slice(0, 8)}`;

    const { error: userErr } = await supabase.from('users').upsert(
      { id: userId, email: app.email, role: 'creator', is_active: true },
      { onConflict: 'id', ignoreDuplicates: true }
    );
    if (userErr) {
      console.error('[Creator Apply Verify] User upsert error:', userErr);
      await rollbackClaim();
      return NextResponse.json({ error: 'Unable to provision creator user.' }, { status: 500 });
    }

    const { data: profile, error: newProfileErr } = await supabase
      .from('creator_profiles')
      .upsert(
        {
          user_id: userId,
          display_name: app.fullName,
          slug,
          bio: app.bio,
          country: app.country,
          website_url: app.websiteUrl,
          primary_categories: app.primaryCategories,
          qualifications: app.qualifications,
          years_of_experience: app.yearsOfExperience,
          identity_verified: false,
          onboarding_completed: true,
          agreed_to_terms_at: now.toISOString(),
        },
        { onConflict: 'user_id' }
      )
      .select('id')
      .single();

    if (newProfileErr || !profile) {
      console.error('[Creator Apply Verify] New profile upsert error:', newProfileErr);
      await rollbackClaim();
      return NextResponse.json({ error: 'Unable to provision creator profile.' }, { status: 500 });
    }

    const { error: newAgreeErr } = await supabase.from('licensing_agreements').insert({
      creator_id: profile.id,
      agreement_version: app.agreementVersion,
      agreement_text_hash: app.agreementTextHash,
      ip_address: app.ipAddress,
      user_agent: app.userAgent,
      is_current: true,
    });
    if (newAgreeErr) {
      console.error('[Creator Apply Verify] New agreement insert error:', newAgreeErr);
      await rollbackClaim();
      return NextResponse.json({ error: 'Unable to record creator licensing agreement.' }, { status: 500 });
    }

    await db
      .update(creatorApplications)
      .set({ status: 'completed', verifiedAt: now })
      .where(eq(creatorApplications.id, app.id));

    return NextResponse.redirect(`${siteUrl}/login?invited=1`, 303);
  } catch (err) {
    console.error('[Creator Apply Verify] Error:', err);
    await rollbackClaim();
    return NextResponse.json({ error: 'Verification failed.' }, { status: 500 });
  }
}

/**
 * GET /api/creators/apply?token=...
 * Renders a safe confirmation button (POST) so email link prefetchers (SafeLinks, Mimecast)
 * cannot consume the single-use verification token automatically (VLM-10-01).
 */
export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token')?.trim() || '';
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    return NextResponse.json({ error: 'Invalid or expired verification token.' }, { status: 400 });
  }

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Confirm VeraLM Creator Application</title></head>
<body style="font-family:system-ui,sans-serif;background:#0a0a0b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <main style="max-width:420px;width:100%;background:#18181b;border:1px solid #27272a;border-radius:16px;padding:32px;text-align:center;">
    <h1 style="font-size:20px;margin:0 0 12px;">Confirm Your Creator Email</h1>
    <p style="font-size:14px;color:#a1a1aa;line-height:1.5;margin:0 0 24px;">Click below to verify your email address and activate your VeraLM Creator account.</p>
    <form method="POST" action="/api/creators/apply">
      <input type="hidden" name="token" value="${token}" />
      <button type="submit" style="background:#10b981;color:#052e16;font-weight:600;border:none;border-radius:10px;padding:12px 24px;font-size:14px;cursor:pointer;width:100%;">Complete Verification</button>
    </form>
  </main>
</body>
</html>`;
  return new NextResponse(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  });
}
