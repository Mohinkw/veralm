import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, avg, count, eq, gt, isNull, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { articleRatings, articles, users } from '@/db/schema';
import { createServerClient } from '@/lib/supabase';
import { isValidUuid, parseJsonObject, requireUser } from '@/lib/auth/request';
import { verifySignedSessionCookie } from '@/lib/citation-token';
import { extractClientIp, isRateLimited } from '@/lib/rate-limit';

async function resolveOptionalUser(request: NextRequest): Promise<{ raterKey: string | null; userId: string | null }> {
  const authHeader = request.headers.get('authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (token) {
    try {
      const supabase = createServerClient();
      const { data } = await supabase.auth.getUser(token);
      if (data.user?.id) {
        return { raterKey: `user:${data.user.id}`, userId: data.user.id };
      }
    } catch {
      // fall through
    }
  }

  const signedReader = request.cookies.get('veralm_reader_uid')?.value;
  const verifiedUid = verifySignedSessionCookie(signedReader);
  if (verifiedUid) {
    return { raterKey: `user:${verifiedUid}`, userId: verifiedUid };
  }

  return { raterKey: null, userId: null };
}

async function getStats(articleId: string, raterKey: string | null) {
  const [agg] = await db
    .select({
      avgRating: avg(articleRatings.rating),
      totalRatings: count(),
    })
    .from(articleRatings)
    .where(eq(articleRatings.articleId, articleId));

  const own = raterKey
    ? (
        await db
          .select({ rating: articleRatings.rating })
          .from(articleRatings)
          .where(and(eq(articleRatings.articleId, articleId), eq(articleRatings.raterKey, raterKey)))
          .limit(1)
      )[0]
    : undefined;

  const totalRatings = Number(agg?.totalRatings || 0);
  const averageRating =
    totalRatings > 0 && agg?.avgRating !== null ? Number(Number(agg.avgRating).toFixed(1)) : null;

  return {
    averageRating,
    totalRatings,
    userRating: own?.rating ?? null,
  };
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Invalid article ID.' }, { status: 400 });
  }

  try {
    const [art] = await db
      .select({ id: articles.id })
      .from(articles)
      .where(
        and(
          eq(articles.id, id),
          eq(articles.status, 'approved'),
          eq(articles.licensingStatus, 'active'),
          or(isNull(articles.withdrawalEffectiveAt), gt(articles.withdrawalEffectiveAt, new Date())),
          or(isNull(articles.expiresAt), gt(articles.expiresAt, new Date()))
        )
      )
      .limit(1);

    if (!art) {
      return NextResponse.json({ error: 'Article not found.' }, { status: 404 });
    }

    const { raterKey } = await resolveOptionalUser(request);
    const stats = await getStats(id, raterKey);
    return NextResponse.json(stats, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    console.error('[Article Rating GET] Error:', err);
    return NextResponse.json({ error: 'Could not load ratings.' }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireUser(request);
  if ('error' in auth) return auth.error;
  const userId = auth.user.id;
  const raterKey = `user:${userId}`;

  if (await isRateLimited(`rating:user:${userId}`, 30)) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 });
  }

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Invalid article ID.' }, { status: 400 });
  }

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;

  try {
    const rating = Number(parsed.data.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 10) {
      return NextResponse.json({ error: 'Rating must be an integer from 1 to 10.' }, { status: 400 });
    }

    const [exists] = await db
      .select({ id: articles.id })
      .from(articles)
      .where(
        and(
          eq(articles.id, id),
          eq(articles.status, 'approved'),
          eq(articles.licensingStatus, 'active'),
          or(isNull(articles.withdrawalEffectiveAt), gt(articles.withdrawalEffectiveAt, new Date())),
          or(isNull(articles.expiresAt), gt(articles.expiresAt, new Date()))
        )
      )
      .limit(1);

    if (!exists) {
      return NextResponse.json({ error: 'Article not found.' }, { status: 404 });
    }

    const [uRow] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const safeUserId = uRow ? userId : null;

    const inserted = await db
      .insert(articleRatings)
      .values({
        articleId: id,
        raterKey,
        userId: safeUserId,
        rating,
      })
      .onConflictDoNothing({
        target: [articleRatings.articleId, articleRatings.raterKey],
      })
      .returning({ id: articleRatings.id });

    if (inserted.length === 0) {
      return NextResponse.json(
        { error: 'You have already rated this article.' },
        { status: 409 }
      );
    }

    const stats = await getStats(id, raterKey);
    return NextResponse.json(stats);
  } catch (err) {
    console.error('[Article Rating POST] Error:', err);
    return NextResponse.json({ error: 'Could not save rating.' }, { status: 500 });
  }
}
