import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, asc, eq } from 'drizzle-orm';
import { bearerToken, isValidUuid, parseJsonObject } from '@/lib/auth/request';
import { createServerClient } from '@/lib/supabase';
import { db, executeRawSQL } from '@/db/client';
import {
  articleUsageEvents,
  articles,
  categories,
  creatorProfiles,
  searchQueries,
} from '@/db/schema';
import { extractClientIp, isRateLimited } from '@/lib/rate-limit';
import type { SearchArticleUsed, SearchCitation } from '@/types';

export async function POST(request: NextRequest) {
  const ip = extractClientIp(request);
  if (await isRateLimited(`share:ip:${ip}`, 20)) {
    return NextResponse.json({ error: 'Too many share requests. Please wait.' }, { status: 429 });
  }

  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;
  const body = parsed.data;

  const queryId = typeof body.query_id === 'string' ? body.query_id.trim() : '';
  const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';

  if (!isValidUuid(queryId)) {
    return NextResponse.json(
      { error: 'A valid verified query_id is required to create a share link.' },
      { status: 400 }
    );
  }

  let userId: string | null = null;
  const token = bearerToken(request);
  if (token) {
    try {
      const supabase = createServerClient();
      const { data } = await supabase.auth.getUser(token);
      if (data.user?.id) userId = data.user.id;
    } catch {
      // Allow anonymous share when session_id matches the stored query
    }
  }

  try {
    const [storedQuery] = await db
      .select({
        id: searchQueries.id,
        sessionId: searchQueries.sessionId,
        userId: searchQueries.userId,
        queryText: searchQueries.queryText,
        responseText: searchQueries.responseText,
      })
      .from(searchQueries)
      .where(eq(searchQueries.id, queryId))
      .limit(1);

    if (!storedQuery || !storedQuery.responseText?.trim()) {
      return NextResponse.json({ error: 'Verified search answer not found.' }, { status: 404 });
    }

    // Bind share creation to either the query owner or matching session ID
    const ownerMatches = Boolean(userId && storedQuery.userId && storedQuery.userId === userId);
    const sessionMatches = Boolean(sessionId && storedQuery.sessionId === sessionId);
    if (!ownerMatches && !sessionMatches) {
      return NextResponse.json({ error: 'Forbidden: session does not own this answer.' }, { status: 403 });
    }

    const citedRows = await db
      .select({
        articleId: articles.id,
        title: articles.title,
        slug: articles.slug,
        excerpt: articles.excerpt,
        approvedAt: articles.approvedAt,
        freshnessStatus: articles.freshnessStatus,
        authorName: creatorProfiles.displayName,
        authorSlug: creatorProfiles.slug,
      })
      .from(articleUsageEvents)
      .innerJoin(articles, eq(articleUsageEvents.articleId, articles.id))
      .innerJoin(creatorProfiles, eq(articles.creatorId, creatorProfiles.id))
      .where(
        and(
          eq(articleUsageEvents.queryId, storedQuery.id),
          eq(articleUsageEvents.wasCited, true),
          eq(articles.status, 'approved'),
          eq(articles.licensingStatus, 'active')
        )
      )
      .orderBy(asc(articleUsageEvents.retrievalRank))
      .limit(12);

    const citations: SearchCitation[] = citedRows.map((row, index) => ({
      index: index + 1,
      article_id: row.articleId,
      article_title: row.title,
      slug: row.slug,
      author_name: row.authorName,
      approved_at: row.approvedAt ? row.approvedAt.toISOString() : '',
      freshness_status: row.freshnessStatus,
      excerpt: row.excerpt || '',
      url: `/articles/${row.slug}`,
      citation_token: '',
    }));

    const articlesUsed: SearchArticleUsed[] = citedRows.map((row) => ({
      article_id: row.articleId,
      slug: row.slug,
      title: row.title,
      author_name: row.authorName,
      author_slug: row.authorSlug,
      approved_at: row.approvedAt ? row.approvedAt.toISOString() : '',
      freshness_status: row.freshnessStatus,
      excerpt: row.excerpt || '',
      url: `/articles/${row.slug}`,
      citation_token: '',
    }));

    const slug = `ans-${crypto.randomBytes(5).toString('hex')}`;
    await executeRawSQL(
      `INSERT INTO shared_answers (slug, source_query_id, query_text, answer_text, citations_json, articles_json, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
      [
        slug,
        storedQuery.id,
        storedQuery.queryText.slice(0, 2000),
        storedQuery.responseText.slice(0, 30000),
        JSON.stringify(citations),
        JSON.stringify(articlesUsed),
        userId,
      ]
    );

    return NextResponse.json({ slug, url: `/share/${slug}` }, { status: 201 });
  } catch (err) {
    console.error('[Share POST] Error:', err);
    return NextResponse.json({ error: 'Could not create share link.' }, { status: 500 });
  }
}
