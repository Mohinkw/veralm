import { NextRequest, NextResponse } from 'next/server';
import { and, count, desc, eq, ilike, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import { articles, categories } from '@/db/schema';
import { requireCreator } from '@/lib/auth/request';

const VALID_STATUSES = [
  'all',
  'draft',
  'pending_review',
  'under_ai_review',
  'requires_revision',
  'approved',
  'rejected',
  'suspended',
  'archived',
  'withdrawn',
] as const;

export async function GET(request: NextRequest) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;
  const { creatorId } = auth;

  const pageText = request.nextUrl.searchParams.get('page') ?? '0';
  if (!/^\d{1,5}$/.test(pageText)) {
    return NextResponse.json({ error: 'Invalid page.' }, { status: 400 });
  }
  const page = Number(pageText);

  const status = request.nextUrl.searchParams.get('status') ?? 'all';
  if (!VALID_STATUSES.includes(status as (typeof VALID_STATUSES)[number])) {
    return NextResponse.json({ error: 'Invalid status.' }, { status: 400 });
  }

  const search = (request.nextUrl.searchParams.get('search') ?? '').trim();
  if (search.length > 100) {
    return NextResponse.json({ error: 'Search is too long.' }, { status: 400 });
  }

  try {
    const conditions: SQL[] = [eq(articles.creatorId, creatorId)];
    if (status !== 'all') {
      conditions.push(eq(articles.status, status as typeof articles.status.enumValues[number]));
    }
    if (search) {
      const escaped = search.replace(/[\\%_]/g, '\\$&');
      conditions.push(ilike(articles.title, `%${escaped}%`));
    }
    const whereClause = and(...conditions);

    const [rows, totalRow] = await Promise.all([
      db
        .select({
          id: articles.id,
          title: articles.title,
          status: articles.status,
          word_count: articles.wordCount,
          submitted_at: articles.submittedAt,
          created_at: articles.createdAt,
          composite_quality_score: articles.compositeQualityScore,
          originality_score: articles.originalityScore,
          ai_probability_score: articles.aiProbabilityScore,
          total_query_contributions: articles.totalQueryContributions,
          total_earnings_attributed: articles.totalEarningsAttributed,
          categoryName: categories.name,
        })
        .from(articles)
        .leftJoin(categories, eq(articles.categoryId, categories.id))
        .where(whereClause)
        .orderBy(desc(articles.createdAt), desc(articles.id))
        .limit(20)
        .offset(page * 20),
      db
        .select({ total: count() })
        .from(articles)
        .where(whereClause),
    ]);

    const formatted = rows.map(({ categoryName, ...rest }) => ({
      ...rest,
      composite_quality_score:
        rest.composite_quality_score != null ? Number(rest.composite_quality_score) : null,
      originality_score: rest.originality_score != null ? Number(rest.originality_score) : null,
      ai_probability_score:
        rest.ai_probability_score != null ? Number(rest.ai_probability_score) : null,
      total_earnings_attributed:
        rest.total_earnings_attributed != null ? Number(rest.total_earnings_attributed) : 0,
      categories: categoryName ? { name: categoryName } : null,
    }));

    return NextResponse.json(
      { articles: formatted, count: Number(totalRow[0]?.total ?? 0) },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    console.error('[Creator Articles GET] Error:', err);
    return NextResponse.json({ error: 'Could not load articles.' }, { status: 500 });
  }
}
