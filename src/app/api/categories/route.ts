import { NextResponse } from 'next/server';
import { asc, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { articles, categories } from '@/db/schema';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const rows = await db
      .select({
        id: categories.id,
        name: categories.name,
        slug: categories.slug,
        description: categories.description,
        sortOrder: categories.sortOrder,
        articleCount: sql<number>`COUNT(${articles.id}) FILTER (
          WHERE ${articles.status} = 'approved'
            AND ${articles.licensingStatus} = 'active'
            AND (${articles.withdrawalEffectiveAt} IS NULL OR ${articles.withdrawalEffectiveAt} > NOW())
            AND (${articles.expiresAt} IS NULL OR ${articles.expiresAt} > NOW())
        )::int`,
      })
      .from(categories)
      .leftJoin(articles, eq(articles.categoryId, categories.id))
      .where(eq(categories.isActive, true))
      .groupBy(categories.id, categories.name, categories.slug, categories.description, categories.sortOrder)
      .orderBy(asc(categories.sortOrder), asc(categories.name));

    return NextResponse.json(
      { categories: rows },
      { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' } }
    );
  } catch (err) {
    console.error('[Categories GET] Error:', err);
    return NextResponse.json({ error: 'Could not load categories.' }, { status: 500 });
  }
}
