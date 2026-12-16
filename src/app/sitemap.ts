import { MetadataRoute } from 'next';
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { articles, categories, creatorProfiles } from '@/db/schema';
import { BLOG_POSTS } from '@/lib/blog-posts';
import { getSiteUrl } from '@/lib/utils';

export const revalidate = 3600;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getSiteUrl();
  const now = new Date();

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: baseUrl, lastModified: now, changeFrequency: 'daily', priority: 1.0 },
    { url: `${baseUrl}/about`, lastModified: now, changeFrequency: 'weekly', priority: 0.9 },
    { url: `${baseUrl}/blog`, lastModified: now, changeFrequency: 'weekly', priority: 0.9 },
    { url: `${baseUrl}/categories`, lastModified: now, changeFrequency: 'weekly', priority: 0.8 },
    { url: `${baseUrl}/creators`, lastModified: now, changeFrequency: 'weekly', priority: 0.9 },
    { url: `${baseUrl}/leaderboard`, lastModified: now, changeFrequency: 'daily', priority: 0.85 },
    { url: `${baseUrl}/pro`, lastModified: now, changeFrequency: 'monthly', priority: 0.8 },
    { url: `${baseUrl}/creators/apply`, lastModified: now, changeFrequency: 'monthly', priority: 0.8 },
    { url: `${baseUrl}/licensing`, lastModified: now, changeFrequency: 'monthly', priority: 0.7 },
    { url: `${baseUrl}/contact`, lastModified: now, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${baseUrl}/privacy`, lastModified: now, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${baseUrl}/terms`, lastModified: now, changeFrequency: 'yearly', priority: 0.3 },
  ];

  const blogEntries: MetadataRoute.Sitemap = BLOG_POSTS.map((p) => ({
    url: `${baseUrl}/blog/${p.slug}`,
    lastModified: now,
    changeFrequency: 'monthly',
    priority: 0.85,
  }));

  try {
    const [activeCategories, activeCreators, approvedArticles] = await Promise.all([
      db
        .select({ slug: categories.slug })
        .from(categories)
        .where(eq(categories.isActive, true)),
      db
        .select({ slug: creatorProfiles.slug, updatedAt: creatorProfiles.updatedAt })
        .from(creatorProfiles)
        .where(eq(creatorProfiles.isActive, true))
        .limit(2000),
      db
        .select({
          slug: articles.slug,
          updatedAt: articles.updatedAt,
          approvedAt: articles.approvedAt,
        })
        .from(articles)
        .leftJoin(creatorProfiles, eq(articles.creatorId, creatorProfiles.id))
        .where(
          and(
            eq(articles.status, 'approved'),
            eq(articles.licensingStatus, 'active'),
            or(isNull(articles.withdrawalEffectiveAt), gt(articles.withdrawalEffectiveAt, sql`NOW()`)),
            or(isNull(articles.expiresAt), gt(articles.expiresAt, sql`NOW()`)),
            or(isNull(creatorProfiles.isActive), eq(creatorProfiles.isActive, true))
          )
        )
        .orderBy(desc(articles.approvedAt))
        .limit(45000),
    ]);

    const categoryEntries: MetadataRoute.Sitemap = activeCategories.map((c) => ({
      url: `${baseUrl}/categories/${c.slug}`,
      lastModified: now,
      changeFrequency: 'daily',
      priority: 0.8,
    }));

    const creatorEntries: MetadataRoute.Sitemap = activeCreators
      .filter((c) => Boolean(c.slug))
      .map((c) => ({
        url: `${baseUrl}/creators/${c.slug}`,
        lastModified: c.updatedAt ?? now,
        changeFrequency: 'weekly',
        priority: 0.7,
      }));

    const articleEntries: MetadataRoute.Sitemap = approvedArticles
      .filter((a) => Boolean(a.slug))
      .map((a) => ({
        url: `${baseUrl}/articles/${a.slug}`,
        lastModified: a.updatedAt ?? a.approvedAt ?? now,
        changeFrequency: 'monthly',
        priority: 0.75,
      }));

    return [...staticRoutes, ...blogEntries, ...categoryEntries, ...creatorEntries, ...articleEntries];
  } catch {
    return [...staticRoutes, ...blogEntries];
  }
}
