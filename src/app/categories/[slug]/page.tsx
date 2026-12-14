import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import {
  ArrowLeft,
  Award,
  BookOpen,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import { and, desc, eq, gt, isNull, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { articles, categories, creatorProfiles } from '@/db/schema';
import { buttonVariants } from '@/components/ui/button';
import { Navbar } from '@/components/navbar';
import { cn, getSiteUrl, safeJsonLd } from '@/lib/utils';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ slug: string }>;
}

async function getCategoryHub(slug: string) {
  const [category] = await db
    .select({
      id: categories.id,
      name: categories.name,
      slug: categories.slug,
      description: categories.description,
    })
    .from(categories)
    .where(and(eq(categories.slug, slug), eq(categories.isActive, true)))
    .limit(1);

  if (!category) return null;

  const hubArticles = await db
    .select({
      id: articles.id,
      title: articles.title,
      slug: articles.slug,
      excerpt: articles.excerpt,
      wordCount: articles.wordCount,
      approvedAt: articles.approvedAt,
      totalQueryContributions: articles.totalQueryContributions,
      authorName: creatorProfiles.displayName,
      authorSlug: creatorProfiles.slug,
    })
    .from(articles)
    .innerJoin(creatorProfiles, eq(articles.creatorId, creatorProfiles.id))
    .where(
      and(
        eq(articles.categoryId, category.id),
        eq(articles.status, 'approved'),
        eq(articles.licensingStatus, 'active'),
        or(isNull(articles.withdrawalEffectiveAt), gt(articles.withdrawalEffectiveAt, new Date()))
      )
    )
    .orderBy(desc(articles.totalQueryContributions), desc(articles.approvedAt))
    .limit(30);

  // Deduplicate top contributors in this category
  const expertMap = new Map<
    string,
    { name: string; slug: string; count: number; citations: number }
  >();
  for (const a of hubArticles) {
    const cur = expertMap.get(a.authorSlug) || {
      name: a.authorName,
      slug: a.authorSlug,
      count: 0,
      citations: 0,
    };
    cur.count += 1;
    cur.citations += a.totalQueryContributions || 0;
    expertMap.set(a.authorSlug, cur);
  }

  const experts = Array.from(expertMap.values())
    .sort((a, b) => b.citations - a.citations || b.count - a.count)
    .slice(0, 8);

  return { category, articles: hubArticles, experts };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const data = await getCategoryHub(slug);
  if (!data) return { title: 'Category Not Found' };

  const siteUrl = getSiteUrl();
  const description =
    data.category.description ||
    `Verified expert publications and AI-grounded research in ${data.category.name} on VeraLM.`;

  return {
    title: `${data.category.name} — Verified Knowledge Hub`,
    description,
    alternates: { canonical: `${siteUrl}/categories/${data.category.slug}` },
    openGraph: {
      title: `${data.category.name} — Knowledge Hub`,
      description,
      url: `${siteUrl}/categories/${data.category.slug}`,
    },
  };
}

export default async function CategoryHubPage({ params }: Props) {
  const { slug } = await params;
  const data = await getCategoryHub(slug);
  if (!data) notFound();

  const { category, articles: hubArticles, experts } = data;
  const siteUrl = getSiteUrl();

  const collectionJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: `${category.name} — VeraLM Knowledge Hub`,
    description: category.description || undefined,
    url: `${siteUrl}/categories/${category.slug}`,
    numberOfItems: hubArticles.length,
    publisher: {
      '@type': 'Organization',
      name: 'VeraLM',
      url: siteUrl,
    },
  };

  return (
    <div className="min-h-screen bg-background">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(collectionJsonLd) }}
      />

      <Navbar />

      <main className="py-10 px-4">
        <div className="container mx-auto max-w-5xl space-y-8">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Link
                href="/categories"
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground py-1"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Back to Categories
              </Link>
              <Link
                href={`/?category=${encodeURIComponent(category.slug)}&q=${encodeURIComponent(category.name)}`}
                className={cn(buttonVariants({ size: 'sm' }), 'gap-1.5 text-xs')}
              >
                <Sparkles className="h-3.5 w-3.5" />
                Ask AI about {category.name}
              </Link>
            </div>
            <h1 className="text-3xl sm:text-4xl font-bold tracking-tight">{category.name}</h1>
            <p className="text-muted-foreground max-w-2xl">
              {category.description ||
                `Explore verified, citation-backed knowledge in ${category.name} powering VeraLM's AI answers.`}
            </p>
          </div>

          {/* Protected Knowledge Vault Notice (No Bulk Article Directory) */}
          <section className="bg-card border border-border rounded-2xl p-6 sm:p-8 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-xl font-bold flex items-center gap-2">
                <BookOpen className="h-5 w-5 text-primary" />
                {hubArticles.length} Verified Expert Publications in {category.name}
              </h2>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 px-3 py-1 rounded-full">
                <ShieldCheck className="h-3.5 w-3.5" />
                Protected by VeraLM Knowledge Vault
              </span>
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Articles in {category.name} are not listed in bulk public directories to prevent unauthorized AI scraping. Ask VeraLM any question in {category.name} to receive a grounded, human-written answer with clickable source citations.
            </p>
            <div>
              <Link
                href={`/?category=${encodeURIComponent(category.slug)}&q=${encodeURIComponent(category.name)}`}
                className={cn(buttonVariants({ size: 'sm' }), 'gap-1.5 text-xs')}
              >
                Ask VeraLM about {category.name}
              </Link>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
