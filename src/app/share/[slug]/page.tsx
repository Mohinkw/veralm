import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { BookOpen, ExternalLink, ShieldCheck, Sparkles } from 'lucide-react';
import { and, eq, inArray, isNull, or, gt, sql } from 'drizzle-orm';
import { db, executeRawSQL } from '@/db/client';
import { articles as articlesTable, creatorProfiles } from '@/db/schema';
import { createCitationToken } from '@/lib/citation-token';
import { Navbar } from '@/components/navbar';
import { MarkdownRenderer } from '@/components/markdown-renderer';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { SearchArticleUsed, SearchCitation } from '@/types';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ slug: string }>;
}

async function getSharedAnswer(slug: string, incrementView = false) {
  const query = incrementView
    ? `UPDATE shared_answers
       SET views_count = views_count + 1
       WHERE slug = $1
       RETURNING slug, query_text, answer_text, citations_json, articles_json, views_count, created_at`
    : `SELECT slug, query_text, answer_text, citations_json, articles_json, views_count, created_at
       FROM shared_answers
       WHERE slug = $1
       LIMIT 1`;
  const res = await executeRawSQL(query, [slug]).catch(() => null);
  return res?.rows?.[0] || null;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const row = await getSharedAnswer(slug, false);
  if (!row) {
    return { title: 'Shared Answer Not Found' };
  }
  return {
    title: String(row.query_text).slice(0, 70),
    description: String(row.answer_text).replace(/[#*_`>$]/g, '').slice(0, 155),
  };
}

export default async function SharedAnswerPage({ params }: Props) {
  const { slug } = await params;
  const row = await getSharedAnswer(slug, true);
  if (!row) {
    notFound();
  }

  const rawCitations: SearchCitation[] = Array.isArray(row.citations_json) ? row.citations_json : [];
  const rawArticles: SearchArticleUsed[] = Array.isArray(row.articles_json) ? row.articles_json : [];

  const referencedIds = Array.from(
    new Set([
      ...rawCitations.map((c) => c.article_id).filter(Boolean),
      ...rawArticles.map((a) => a.article_id).filter(Boolean),
    ])
  );

  // Only mint citation tokens for articles that are still currently approved, active, and not withdrawn/expired
  const activeArticleRows =
    referencedIds.length > 0
      ? await db
          .select({ id: articlesTable.id, slug: articlesTable.slug })
          .from(articlesTable)
          .leftJoin(creatorProfiles, eq(articlesTable.creatorId, creatorProfiles.id))
          .where(
            and(
              inArray(articlesTable.id, referencedIds),
              eq(articlesTable.status, 'approved'),
              eq(articlesTable.licensingStatus, 'active'),
              or(isNull(articlesTable.withdrawalEffectiveAt), gt(articlesTable.withdrawalEffectiveAt, sql`NOW()`)),
              or(isNull(articlesTable.expiresAt), gt(articlesTable.expiresAt, sql`NOW()`)),
              or(isNull(creatorProfiles.isActive), eq(creatorProfiles.isActive, true))
            )
          )
      : [];
  const activeMap = new Map(activeArticleRows.map((a) => [a.id, a.slug]));

  const oldToNewIndex = new Map<number, number>();
  const citations = rawCitations
    .filter((c) => activeMap.has(c.article_id))
    .map((c, idx) => {
      const oldIdx = Number(c.index || idx + 1);
      const newIdx = idx + 1;
      oldToNewIndex.set(oldIdx, newIdx);
      const artSlug = activeMap.get(c.article_id) || c.slug || c.article_id;
      const tok = createCitationToken(artSlug, slug);
      const anchor = typeof c.chunk_index === 'number' ? `#passage-${c.chunk_index}` : '';
      return {
        ...c,
        index: newIdx,
        url: `/articles/${artSlug}?token=${tok}${anchor}`,
      };
    });

  const renderedAnswerText =
    oldToNewIndex.size === rawCitations.length
      ? String(row.answer_text)
      : String(row.answer_text)
          .replace(/\[(\d{1,2})\]/g, (_m, n) => {
            const mapped = oldToNewIndex.get(Number(n));
            return mapped ? `[${mapped}]` : '';
          })
          .replace(/ +([.,;:!?])/g, '$1')
          .replace(/[ \t]{2,}/g, ' ');

  const articles = rawArticles
    .filter((a) => activeMap.has(a.article_id))
    .map((a) => {
      const artSlug = activeMap.get(a.article_id) || a.slug || a.article_id;
      const tok = createCitationToken(artSlug, slug);
      const anchor = typeof a.chunk_index === 'number' ? `#passage-${a.chunk_index}` : '';
      return {
        ...a,
        url: `/articles/${artSlug}?token=${tok}${anchor}`,
      };
    });

  const allReferencedWithdrawn = referencedIds.length > 0 && activeArticleRows.length === 0;

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col overflow-x-hidden">
      <Navbar />
      <main className="flex-1 py-10 px-4">
        <div className="container mx-auto max-w-3xl space-y-6">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-primary/10 text-primary text-xs font-semibold">
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>Verified VeraLM Shared Answer</span>
          </div>

          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">
            {row.query_text}
          </h1>

          <div className="p-6 sm:p-8 rounded-2xl border border-border bg-card shadow-sm">
            {allReferencedWithdrawn ? (
              <p className="text-sm text-muted-foreground">
                This shared answer is no longer available because the cited Human Brain source(s) were withdrawn by their creator.
              </p>
            ) : (
              <MarkdownRenderer content={renderedAnswerText} citations={citations} />
            )}
          </div>

          {articles.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-sm font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
                <BookOpen className="h-4 w-4 text-primary" />
                Verified Human Sources ({articles.length})
              </h2>
              <div className="space-y-2.5">
                {articles.map((art, i) => (
                  <div
                    key={art.article_id}
                    className="p-4 rounded-xl border border-border bg-card flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-primary">[{i + 1}]</span>
                        <span className="font-semibold text-sm truncate">{art.title}</span>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        By {art.author_name}
                      </p>
                    </div>
                    <Link
                      href={art.url}
                      className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), 'shrink-0 gap-1.5 text-xs')}
                    >
                      Read Full Article
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="pt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border">
            <p className="text-xs text-muted-foreground">
              Powered by human-verified knowledge with up to 90% net creator royalties.
            </p>
            <Link
              href={`/?q=${encodeURIComponent(row.query_text)}`}
              className={cn(buttonVariants({ size: 'sm' }), 'gap-1.5')}
            >
              <Sparkles className="h-3.5 w-3.5" />
              Ask Follow-up in VeraLM
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
