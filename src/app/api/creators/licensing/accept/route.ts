import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creatorProfiles, licensingAgreements, users } from '@/db/schema';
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

  if (await isRateLimited(`licensing:user:${auth.user.id}`, 10, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many requests. Please wait a minute.' }, { status: 429 });
  }

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;

  if (parsed.data.agreedToLicensing !== true) {
    return NextResponse.json(
      { error: 'You must explicitly agree to the Creator Licensing Agreement.' },
      { status: 400 }
    );
  }

  try {
    const now = new Date();
    const ip = extractClientIp(request);
    const cleanIp = toValidInet(ip);
    const userAgent = (request.headers.get('user-agent') || 'unknown').slice(0, 500);

    const txOutcome = await db.transaction(async (tx) => {
      await tx
        .insert(users)
        .values({
          id: auth.user.id,
          email: auth.user.email || `${auth.user.id}@veralm.user`,
          role: 'creator',
          isActive: true,
        })
        .onConflictDoNothing();

      let [profile] = await tx
        .select({ id: creatorProfiles.id, isActive: creatorProfiles.isActive })
        .from(creatorProfiles)
        .where(eq(creatorProfiles.userId, auth.user.id))
        .for('update')
        .limit(1);

      if (profile && !profile.isActive) {
        return { suspended: true as const };
      }

      if (!profile) {
        const displayName =
          auth.user.fullName ||
          (auth.user.email ? auth.user.email.split('@')[0] : 'Creator');
        const slug = `${generateSlug(displayName) || 'creator'}-${auth.user.id.slice(0, 8)}`;

        const [createdProfile] = await tx
          .insert(creatorProfiles)
          .values({
            userId: auth.user.id,
            displayName,
            slug,
            agreedToTermsAt: now,
            onboardingCompleted: true,
          })
          .returning({ id: creatorProfiles.id, isActive: creatorProfiles.isActive });

        profile = createdProfile;
      } else {
        await tx
          .update(creatorProfiles)
          .set({ agreedToTermsAt: now, onboardingCompleted: true, updatedAt: now })
          .where(eq(creatorProfiles.id, profile.id));
      }

      await tx
        .update(licensingAgreements)
        .set({ isCurrent: false })
        .where(
          and(
            eq(licensingAgreements.creatorId, profile.id),
            eq(licensingAgreements.isCurrent, true)
          )
        );

      await tx.insert(licensingAgreements).values({
        creatorId: profile.id,
        agreementVersion: CREATOR_LICENSING_AGREEMENT_VERSION,
        agreementTextHash: getCanonicalAgreementSha256(),
        ipAddress: cleanIp,
        userAgent,
        isCurrent: true,
      });

      return { suspended: false as const };
    });

    if (txOutcome.suspended) {
      return NextResponse.json({ error: 'Creator account is suspended.' }, { status: 403 });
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
