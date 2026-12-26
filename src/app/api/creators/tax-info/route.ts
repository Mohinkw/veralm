import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { parseJsonObject, requireCreator } from '@/lib/auth/request';
import { db } from '@/db/client';
import { auditLog, creatorProfiles } from '@/db/schema';
import { isRateLimited } from '@/lib/rate-limit';

function getTaxEncryptionKey(): Buffer {
  const configured = process.env.TAX_ENCRYPTION_KEY?.trim();
  if (configured) {
    return crypto.createHash('sha256').update(configured).digest();
  }
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (serviceKey) {
    if (process.env.NODE_ENV === 'production') {
      console.warn(
        '[TaxInfo] TAX_ENCRYPTION_KEY is unset; using SUPABASE_SERVICE_ROLE_KEY fallback. Configure a dedicated TAX_ENCRYPTION_KEY for safe rotation.'
      );
    }
    return crypto
      .createHmac('sha256', serviceKey)
      .update('veralm-tax-encryption-v1')
      .digest();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('[TaxInfo] TAX_ENCRYPTION_KEY must be configured in production.');
  }
  return crypto.createHash('sha256').update('dev-tax-fallback-key').digest();
}

const SANCTIONED_COUNTRIES = new Set([
  'KP', 'IR', 'SY', 'CU', 'RU', 'BY',
  'NORTH KOREA', 'DPRK', 'IRAN', 'SYRIA', 'CUBA', 'RUSSIA', 'BELARUS',
]);

function encryptTaxValue(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getTaxEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

function decryptTaxValue(stored: string): string {
  if (!stored.startsWith('enc:v1:')) return stored;
  try {
    const [, , ivB64, tagB64, dataB64] = stored.split(':');
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getTaxEncryptionKey(),
      Buffer.from(ivB64, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return '****';
  }
}

function parseStoredTaxId(raw: string | null): { taxFormType: 'w9' | 'w8ben' | null; taxIdMasked: string | null } {
  if (!raw) return { taxFormType: null, taxIdMasked: null };
  const decrypted = decryptTaxValue(raw);
  const sepIdx = decrypted.indexOf(':');
  const prefix = sepIdx >= 0 ? decrypted.slice(0, sepIdx) : '';
  const value = sepIdx >= 0 ? decrypted.slice(sepIdx + 1) : decrypted;
  const formType = prefix.toLowerCase() === 'w9' ? 'w9' : prefix.toLowerCase() === 'w8ben' ? 'w8ben' : null;
  const clean = value || decrypted;
  const masked = clean.length <= 4 ? '****' : `****${clean.slice(-4)}`;
  return { taxFormType: formType, taxIdMasked: masked };
}

export async function GET(request: NextRequest) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`tax-info-get:creator:${auth.creatorId}`, 30, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many requests. Please wait a minute.' }, { status: 429 });
  }

  try {
    const [profile] = await db
      .select({
        taxCountry: creatorProfiles.taxCountry,
        taxId: creatorProfiles.taxId,
      })
      .from(creatorProfiles)
      .where(eq(creatorProfiles.id, auth.creatorId))
      .limit(1);

    const parsed = parseStoredTaxId(profile?.taxId || null);
    return NextResponse.json(
      {
        hasTaxInfo: Boolean(profile?.taxCountry && profile?.taxId),
        taxCountry: profile?.taxCountry || '',
        taxFormType: parsed.taxFormType,
        taxIdMasked: parsed.taxIdMasked,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[TaxInfo GET] Error:', err);
    return NextResponse.json({ error: 'Could not load tax information.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`tax-info:creator:${auth.creatorId}`, 10, { failClosedOnRedisError: true })) {
    return NextResponse.json({ error: 'Too many requests. Please wait a minute.' }, { status: 429 });
  }

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;

  try {
    const body = parsed.data;
    const taxFormType = body.taxFormType === 'w9' ? 'w9' : body.taxFormType === 'w8ben' ? 'w8ben' : null;
    const taxCountry = typeof body.taxCountry === 'string' ? body.taxCountry.trim() : '';
    const taxId = typeof body.taxId === 'string' ? body.taxId.trim() : '';

    if (!taxFormType) {
      return NextResponse.json({ error: 'Select W-9 or W-8BEN.' }, { status: 400 });
    }
    if (!taxCountry || taxCountry.length < 2 || taxCountry.length > 80) {
      return NextResponse.json({ error: 'Valid tax country is required.' }, { status: 400 });
    }
    if (SANCTIONED_COUNTRIES.has(taxCountry.toUpperCase())) {
      return NextResponse.json(
        { error: 'Creator payouts are not supported for this jurisdiction due to sanctions compliance.' },
        { status: 400 }
      );
    }
    if (!taxId || taxId.length < 4 || taxId.length > 40) {
      return NextResponse.json({ error: 'Valid TIN / SSN / Foreign Tax ID is required.' }, { status: 400 });
    }
    if (taxFormType === 'w9' && !/^(?:\d{3}-?\d{2}-?\d{4}|\d{2}-?\d{7})$/.test(taxId)) {
      return NextResponse.json(
        { error: 'W-9 requires a valid 9-digit US SSN (XXX-XX-XXXX) or EIN (XX-XXXXXXX).' },
        { status: 400 }
      );
    }

    const [updated] = await db
      .update(creatorProfiles)
      .set({
        taxCountry,
        taxId: encryptTaxValue(`${taxFormType.toUpperCase()}:${taxId}`),
        updatedAt: new Date(),
      })
      .where(eq(creatorProfiles.id, auth.creatorId))
      .returning({ id: creatorProfiles.id });

    if (!updated) {
      return NextResponse.json({ error: 'Creator profile not found.' }, { status: 404 });
    }

    await db.insert(auditLog).values({
      actorId: auth.user.id,
      actorRole: 'creator',
      action: 'creator.tax_info_updated',
      entityType: 'creator_profiles',
      entityId: updated.id,
      metadata: { taxFormType, taxCountry },
    });

    return NextResponse.json(
      {
        saved: true,
        taxFormType,
        taxCountry,
        taxIdMasked: `****${taxId.slice(-4)}`,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[TaxInfo POST] Error:', err);
    return NextResponse.json({ error: 'Could not save tax information.' }, { status: 500 });
  }
}
