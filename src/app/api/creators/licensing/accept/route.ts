import { NextRequest, NextResponse } from 'next/server';
import { parseJsonObject, requireUser } from '@/lib/auth/request';
import { extractClientIp, isRateLimited, toValidInet } from '@/lib/rate-limit';
import { generateSlug } from '@/lib/utils';
import {
  CREATOR_LICENSING_AGREEMENT_TEXT,
  CREATOR_LICENSING_AGREEMENT_VERSION,
  getCanonicalAgreementSha256,
} from '@/lib/legal/agreement';

export async function GET(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  try {
    const { data: profile } = await auth.db
      .from('creator_profiles')
      .select('id')
      .eq('user_id', auth.user.id)
      .maybeSingle();

    let accepted = false;
    if (profile?.id) {
      const { data: agreement } = await auth.db
        .from('licensing_agreements')
        .select('id')
        .eq('creator_id', profile.id)
        .eq('is_current', true)
        .is('revoked_at', null)
        .eq('agreement_version', CREATOR_LICENSING_AGREEMENT_VERSION)
        .eq('agreement_text_hash', getCanonicalAgreementSha256())
        .maybeSingle();
      accepted = Boolean(agreement?.id);
    }

    return NextResponse.json(
      {
        accepted,
        version: CREATOR_LICENSING_AGREEMENT_VERSION,
        agreementText: CREATOR_LICENSING_AGREEMENT_TEXT,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Licensing GET] Error:', err);
    return NextResponse.json({ error: 'Failed to check licensing status.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;

  if (parsed.data.agreedToLicensing !== true) {
    return NextResponse.json(
      { error: 'You must explicitly agree to the Creator Licensing Agreement.' },
      { status: 400 }
    );
  }

  try {
    const now = new Date().toISOString();
    const ip = extractClientIp(request);
    const cleanIp = toValidInet(ip);
    const userAgent = (request.headers.get('user-agent') || 'unknown').slice(0, 500);

    await auth.db.from('users').upsert(
      {
        id: auth.user.id,
        email: auth.user.email || `${auth.user.id}@veralm.user`,
        role: 'creator',
        is_active: true,
      },
      { onConflict: 'id', ignoreDuplicates: true }
    );

    let { data: profile } = await auth.db
      .from('creator_profiles')
      .select('id')
      .eq('user_id', auth.user.id)
      .maybeSingle();

    if (!profile) {
      const displayName =
        auth.user.fullName ||
        (auth.user.email ? auth.user.email.split('@')[0] : 'Creator');
      const slug = `${generateSlug(displayName) || 'creator'}-${auth.user.id.slice(0, 8)}`;

      const { data: createdProfile, error: profileErr } = await auth.db
        .from('creator_profiles')
        .insert({
          user_id: auth.user.id,
          display_name: displayName,
          slug,
          agreed_to_terms_at: now,
          onboarding_completed: true,
        })
        .select('id')
        .single();

      if (profileErr || !createdProfile) {
        console.error('[Licensing POST] Profile creation error:', profileErr);
        return NextResponse.json({ error: 'Unable to initialize creator profile.' }, { status: 500 });
      }
      profile = createdProfile;
    } else {
      await auth.db
        .from('creator_profiles')
        .update({ agreed_to_terms_at: now, onboarding_completed: true })
        .eq('id', profile.id);
    }

    await auth.db
      .from('licensing_agreements')
      .update({ is_current: false })
      .eq('creator_id', profile.id)
      .eq('is_current', true);

    const { error: insertErr } = await auth.db.from('licensing_agreements').insert({
      creator_id: profile.id,
      agreement_version: CREATOR_LICENSING_AGREEMENT_VERSION,
      agreement_text_hash: getCanonicalAgreementSha256(),
      ip_address: cleanIp,
      user_agent: userAgent,
      is_current: true,
    });

    if (insertErr) {
      console.error('[Licensing POST] Insert error:', insertErr);
      return NextResponse.json({ error: 'Failed to record licensing agreement.' }, { status: 500 });
    }

    return NextResponse.json({
      accepted: true,
      version: CREATOR_LICENSING_AGREEMENT_VERSION,
    });
  } catch (err) {
    console.error('[Licensing POST] Error:', err);
    return NextResponse.json({ error: 'Failed to record licensing agreement.' }, { status: 500 });
  }
}
