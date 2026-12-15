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

/**
 * GET /api/creators/apply?token=...
 * Verifies email ownership, invites the creator via Supabase inviteUserByEmail, and provisions profile.
 */
export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token')?.trim() || '';
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    return NextResponse.json({ error: 'Invalid or expired verification token.' }, { status: 400 });
  }

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = new Date();
  const siteUrl = getSiteUrl();

  let claimedAppId: string | null = null;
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
        await db
          .update(creatorApplications)
          .set({ status: 'pending_verification' })
          .where(eq(creatorApplications.id, app.id));
        return NextResponse.json({ error: 'Account is suspended.' }, { status: 403 });
      }

      const { data: currentProfile } = await supabase
        .from('creator_profiles')
        .select('slug')
        .eq('user_id', existingUser.id)
        .maybeSingle();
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
        return NextResponse.json({ error: 'Unable to record creator licensing agreement.' }, { status: 500 });
      }

      await db
        .update(creatorApplications)
        .set({ status: 'completed', verifiedAt: now })
        .where(eq(creatorApplications.id, app.id));
      return NextResponse.redirect(`${siteUrl}/login?verified=1`);
    }

    const { data: invited, error: inviteErr } = await supabase.auth.admin.inviteUserByEmail(app.email, {
      redirectTo: `${siteUrl}/auth/callback?next=/creators/dashboard`,
      data: { full_name: app.fullName, role: 'creator' },
    });

    if (inviteErr || !invited.user) {
      console.error('[Creator Apply Verify] Invite error:', inviteErr);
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
      return NextResponse.json({ error: 'Unable to record creator licensing agreement.' }, { status: 500 });
    }

    await db
      .update(creatorApplications)
      .set({ status: 'completed', verifiedAt: now })
      .where(eq(creatorApplications.id, app.id));

    return NextResponse.redirect(`${siteUrl}/login?invited=1`);
  } catch (err) {
    console.error('[Creator Apply GET] Error:', err);
    return NextResponse.json({ error: 'Verification failed.' }, { status: 500 });
  }
}
