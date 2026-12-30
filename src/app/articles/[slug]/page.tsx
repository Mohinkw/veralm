import { cache } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { Navbar } from '@/components/navbar';
import {
  Sparkles,
  ShieldCheck,
  Lock,
  Unlock,
  Award,
  BookOpen,
  MessageSquare,
  Calendar,
  Clock,
  Tag,
  Star,
  CheckCircle2,
  DollarSign,
  ChevronRight,
  UserPlus,
} from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import {
  isExternalSearchEngineReferer,
  verifyBrowserSessionCookie,
  verifyCitationToken,
  verifySignedSessionCookie,
} from '@/lib/citation-token';
import { executeRawSQL } from '@/db/client';
import { createServerClient } from '@/lib/supabase';
import { isValidUuid } from '@/lib/auth/request';
import { cn, getSiteUrl, sanitizeHttpUrl } from '@/lib/utils';
import { MarkdownRenderer } from '@/components/markdown-renderer';
import { ArticleRating } from '@/components/article-rating';
import { BackToChatLink } from '@/components/back-to-chat-link';

interface Props {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ token?: string; citation_token?: string; pass?: string }>;
}

const DEMO_ARTICLES: Record<
  string,
  { title: string; author: string; excerpt: string; content: string; date: string }
> = {
  'demo-1': {
    title: 'Optimising PostgreSQL for Vector Search at Scale',
    author: 'Alex Rivers',
    excerpt:
      'Use pgvector with HNSW indexes for sub-millisecond approximate nearest neighbour search. Tune ef_construction to 128 and m to 16 for a good speed/recall balance. Partition large embedding tables by category to reduce index scan size.',
    content: `## Executive Overview
PostgreSQL combined with the \`pgvector\` extension has transformed how enterprise systems handle dense embedding vectors alongside relational records.

### Recommended HNSW Configuration
For sub-millisecond approximate nearest neighbor (ANN) lookups across multi-million row vectors, HNSW is significantly superior to IVFFlat:
- **m (max connections per layer)**: Set between 16 and 32. 16 provides an optimal balance between index footprint and recall.
- **ef_construction**: Tune to 128 or 256 during build time to ensure high recall quality.
- **ef_search**: Set dynamically to 64 for low-latency querying.

### Partitioning Strategies
When vector tables exceed 5 million embeddings, table partitioning based on domain categories or time intervals drastically reduces working set cache misses.`,
    date: 'Oct 2026',
  },
  'optimising-postgresql-for-vector-search-at-scale': {
    title: 'Optimising PostgreSQL for Vector Search at Scale',
    author: 'Alex Rivers',
    excerpt:
      'Use pgvector with HNSW indexes for sub-millisecond approximate nearest neighbour search. Tune ef_construction to 128 and m to 16 for a good speed/recall balance. Partition large embedding tables by category to reduce index scan size.',
    content: `## Executive Overview
PostgreSQL combined with the \`pgvector\` extension has transformed how enterprise systems handle dense embedding vectors alongside relational records.

### Recommended HNSW Configuration
For sub-millisecond approximate nearest neighbor (ANN) lookups across multi-million row vectors, HNSW is significantly superior to IVFFlat:
- **m (max connections per layer)**: Set between 16 and 32. 16 provides an optimal balance between index footprint and recall.
- **ef_construction**: Tune to 128 or 256 during build time to ensure high recall quality.
- **ef_search**: Set dynamically to 64 for low-latency querying.

### Partitioning Strategies
When vector tables exceed 5 million embeddings, table partitioning based on domain categories or time intervals drastically reduces working set cache misses.`,
    date: 'Oct 2026',
  },
  'demo-2': {
    title: 'RAG Pipeline Best Practices',
    author: 'Priya Sharma',
    excerpt:
      'Retrieval-Augmented Generation (RAG) works best with hybrid search: combine dense vector similarity with BM25 sparse retrieval, then rerank using a cross-encoder. Keep chunks to 300–500 tokens to maximise context precision.',
    content: `## Modern RAG Architecture
Standard dense-only vector retrieval frequently fails on specific keyword queries, product SKUs, and numerical ranges.

### Hybrid Retrieval Formulation
By pairing dense semantic embeddings (cosine similarity) with sparse inverted index scores (BM25 or PostgreSQL tsvector), precision increases by over 34%:
1. Retrieve Top 50 candidates via dense search.
2. Retrieve Top 50 candidates via BM25 keyword matching.
3. Apply Reciprocal Rank Fusion (RRF) with constant k=60.
4. Pass top 10 merged results through a cross-encoder reranker.`,
    date: 'Sep 2026',
  },
  'rag-pipeline-best-practices': {
    title: 'RAG Pipeline Best Practices',
    author: 'Priya Sharma',
    excerpt:
      'Retrieval-Augmented Generation (RAG) works best with hybrid search: combine dense vector similarity with BM25 sparse retrieval, then rerank using a cross-encoder. Keep chunks to 300–500 tokens to maximise context precision.',
    content: `## Modern RAG Architecture
Standard dense-only vector retrieval frequently fails on specific keyword queries, product SKUs, and numerical ranges.

### Hybrid Retrieval Formulation
By pairing dense semantic embeddings (cosine similarity) with sparse inverted index scores (BM25 or PostgreSQL tsvector), precision increases by over 34%:
1. Retrieve Top 50 candidates via dense search.
2. Retrieve Top 50 candidates via BM25 keyword matching.
3. Apply Reciprocal Rank Fusion (RRF) with constant k=60.
4. Pass top 10 merged results through a cross-encoder reranker.`,
    date: 'Sep 2026',
  },
};

// Allow search engines and AI citation bots to index the article title, excerpt, and 50% public preview
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const article = await fetchArticle(slug);
  if (!article) {
    return {
      title: 'Verified Human Brain Source',
      description: 'Grounding Human Brain for the VeraLM AI model.',
    };
  }

  const description =
    article.excerpt ||
    (article.content ? article.content.replace(/[#*_`>\[\]]/g, '').slice(0, 155).trim() + '...' : 'Verified human-authored article on VeraLM.');

  const siteUrl = getSiteUrl();
  const canonicalSlug = article.slug || slug;
  return {
    title: article.title,
    description,
    alternates: {
      canonical: `${siteUrl}/articles/${canonicalSlug}`,
    },
    robots: {
      index: true,
      follow: true,
      googleBot: {
        index: true,
        follow: true,
        'max-snippet': -1,
        'max-image-preview': 'large',
      },
    },
  };
}

const fetchArticle = cache(async (slugOrId: string) => {
  const lowerSlug = slugOrId.toLowerCase();
  const byUuid = isValidUuid(slugOrId);

  // 1. Indexed Direct PostgreSQL lookup (exact PK or B-tree slug index — avoids full table scans)
  let dbQueryFailed = false;
  try {
    const buildSelect = (matchClause: string) => `
      SELECT 
        a.id,
        a.title,
        a.slug,
        a.content,
        a.excerpt,
        a.tags,
        a.images_json,
        a.word_count,
        a.status,
        a.approved_at,
        a.created_at,
        a.composite_quality_score,
        a.provenance_role,
        a.original_publisher,
        a.original_url,
        a.license_type,
        a.references_json,
        a.source_links,
        cp.id as author_id,
        cp.user_id as author_user_id,
        COALESCE(cp.display_name, 'Verified Contributor') as author_name,
        cp.bio as author_bio,
        cp.profile_image_url as author_avatar,
        cp.reputation_tier as author_tier,
        cp.reputation_score as author_reputation
      FROM articles a
      LEFT JOIN creator_profiles cp ON a.creator_id = cp.id
      WHERE ${matchClause}
        AND a.status = 'approved'
        AND (a.licensing_status IS NULL OR a.licensing_status = 'active')
        AND (a.withdrawal_effective_at IS NULL OR a.withdrawal_effective_at > NOW())
        AND (a.expires_at IS NULL OR a.expires_at > NOW())
        AND (cp.id IS NULL OR cp.is_active = true)
      LIMIT 1;
    `;

    const primaryRes = byUuid
      ? await executeRawSQL(buildSelect('a.id = $1::uuid'), [slugOrId])
      : await executeRawSQL(buildSelect('a.slug = $1'), [slugOrId]);

    if (primaryRes && primaryRes.rows && primaryRes.rows.length > 0) {
      return primaryRes.rows[0];
    }

    // Case-normalized retry still hits the exact B-tree slug index when URL had uppercase letters
    if (!byUuid && slugOrId !== lowerSlug) {
      const lowerRes = await executeRawSQL(buildSelect('a.slug = $1'), [lowerSlug]);
      if (lowerRes && lowerRes.rows && lowerRes.rows.length > 0) {
        return lowerRes.rows[0];
      }
    }
  } catch (err) {
    dbQueryFailed = true;
    console.warn('[Article Page] Direct DB fetch error:', err);
  }

  // 2. Supabase REST API fallback (only when direct Postgres failed, avoiding double DB hits on 404s)
  if (dbQueryFailed) {
    try {
      const client = createServerClient();
      const lookupCol = byUuid ? 'id' : 'slug';
      const lookupVal = byUuid ? slugOrId : lowerSlug;
      const { data } = await client
        .from('articles')
        .select(
          'id, title, slug, content, excerpt, tags, images_json, word_count, status, approved_at, created_at, expires_at, composite_quality_score, licensing_status, withdrawal_effective_at, provenance_role, original_publisher, original_url, license_type, references_json, source_links, creator_profiles(id, user_id, display_name, bio, profile_image_url, reputation_tier, reputation_score, is_active)'
        )
        .eq(lookupCol, lookupVal)
        .eq('status', 'approved')
        .limit(1)
        .maybeSingle();

      if (data) {
        const record = data as any;
        const withdrawn =
          record.licensing_status && record.licensing_status !== 'active';
        const pastWithdrawal =
          record.withdrawal_effective_at &&
          new Date(record.withdrawal_effective_at).getTime() <= Date.now();
        const expired =
          record.expires_at && new Date(record.expires_at).getTime() <= Date.now();
        const creator = record.creator_profiles;
        if (!withdrawn && !pastWithdrawal && !expired && (!creator || creator.is_active !== false)) {
          return {
            ...record,
            author_user_id: creator?.user_id,
            author_name: creator?.display_name || 'Verified Contributor',
            author_bio: creator?.bio,
            author_avatar: creator?.profile_image_url,
            author_tier: creator?.reputation_tier || 'contributor',
            author_reputation: creator?.reputation_score,
          };
        }
      }
    } catch (err) {
      console.warn('[Article Page] Supabase REST fetch error:', err);
    }
  }

  // 3. Demo articles fallback (non-production only)
  if (process.env.NODE_ENV !== 'production') {
    const matched = DEMO_ARTICLES[slugOrId.toLowerCase()];
    if (matched) {
      return {
        id: slugOrId,
        title: matched.title,
        slug: slugOrId,
        author_name: matched.author,
        excerpt: matched.excerpt,
        content: matched.content,
        approved_at: matched.date,
        composite_quality_score: '96.00',
        author_tier: 'expert',
        author_bio: 'Recognized industry practitioner and verified contributor to VeraLM AI Model.',
      };
    }
  }

  return null;
});

async function getViewerAccess(): Promise<{ viewerId: string | null; isPro: boolean }> {
  try {
    const cookieStore = await cookies();
    const rawProUid = cookieStore.get('veralm_pro_uid')?.value;
    const rawReaderUid = cookieStore.get('veralm_reader_uid')?.value;
    const uid =
      verifySignedSessionCookie(rawProUid) ||
      verifySignedSessionCookie(rawReaderUid);
    if (!uid || !isValidUuid(uid)) return { viewerId: null, isPro: false };

    const res = await executeRawSQL(
      `SELECT id, subscription_tier, pro_expires_at, is_active, role FROM users WHERE id = $1 LIMIT 1`,
      [uid]
    );
    const row = res?.rows?.[0];
    if (!row || row.is_active === false) return { viewerId: null, isPro: false };

    const isAdmin = ['admin', 'superadmin'].includes(row.role);
    const isPro =
      isAdmin ||
      (row.subscription_tier === 'pro' &&
        (!row.pro_expires_at || new Date(row.pro_expires_at).getTime() > Date.now()));

    return { viewerId: uid, isPro };
  } catch {
    return { viewerId: null, isPro: false };
  }
}

export default async function ArticlePreviewPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { token, citation_token } = await searchParams;
  const headerStore = await headers();
  const cookieStore = await cookies();
  const referer = headerStore.get('referer');

  // Block external search-engine click-throughs and bind interactive Citation Pass tokens to browser session cookie (VLM-4-01)
  const fromExternalSearch = isExternalSearchEngineReferer(referer);
  const rawToken = token || citation_token;
  const browserChatSessionId = verifyBrowserSessionCookie(cookieStore.get('veralm_cid')?.value);
  const hasValidCitation =
    !fromExternalSearch &&
    verifyCitationToken(rawToken, slug, browserChatSessionId ?? undefined, {
      requireSessionMatch: true,
    });

  const { viewerId, isPro } = await getViewerAccess();

  const article = await fetchArticle(slug);
  if (!article) {
    notFound();
  }

  const isAuthor = Boolean(viewerId && article.author_user_id && viewerId === article.author_user_id);
  const isAuthorized = hasValidCitation || isPro || isAuthor;

  const displayTitle = article.title;

  const authorName = article.author_name || 'Verified Creator';
  const authorBio =
    article.author_bio ||
    'Verified domain contributor and intellectual property licensor to the VeraLM AI Model.';
  const authorAvatar = sanitizeHttpUrl(article.author_avatar);
  const authorTier = article.author_tier || 'Verified Creator';

  const excerpt =
    article.excerpt ||
    'This verified article is part of the VeraLM knowledge database, licensed directly from expert creators to ground AI answers with verifiable truth.';

  const fullContent = article.content || excerpt;
  const buildPublicPreview = (markdown: string): string => {
    const blocks = markdown
      .split(/\n{2,}/)
      .map((b) => b.trim())
      .filter(Boolean);
    if (blocks.length <= 2) return blocks.slice(0, 1).join('\n\n') || excerpt;

    const totalWords = markdown.split(/\s+/).filter(Boolean).length;
    const targetWords = Math.min(700, Math.max(250, Math.floor(totalWords * 0.45)));
    const maxBlocks = Math.max(2, Math.floor(blocks.length * 0.5));

    const picked: string[] = [];
    let wordsSoFar = 0;
    for (const block of blocks) {
      if (picked.length >= maxBlocks) break;
      const w = block.split(/\s+/).filter(Boolean).length;
      if (picked.length >= 2 && wordsSoFar + w > targetWords) break;
      picked.push(block);
      wordsSoFar += w;
    }
    // Drop a trailing dangling heading with no body paragraph after it
    while (picked.length > 1 && /^#{1,6}\s/.test(picked[picked.length - 1])) {
      picked.pop();
    }
    return picked.join('\n\n') || excerpt;
  };
  const publicPreviewContent = isAuthorized ? '' : buildPublicPreview(fullContent);
  const qualityScore = article.composite_quality_score
    ? Math.round(Number(article.composite_quality_score))
    : 95;

  const parseJsonArray = (raw: unknown): unknown[] => {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  };

  const tags: string[] = parseJsonArray(article.tags).filter(
    (t): t is string => typeof t === 'string' && t.trim().length > 0
  );

  const images: { url: string; caption: string }[] = parseJsonArray(article.images_json)
    .map((item, idx) => {
      const rawUrl =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object' && 'source_url' in item
          ? String((item as { source_url?: unknown }).source_url ?? '')
          : '';
      const safeUrl = sanitizeHttpUrl(rawUrl);
      if (!safeUrl) return null;
      const caption =
        item && typeof item === 'object' && 'caption' in item && typeof (item as { caption?: unknown }).caption === 'string'
          ? (item as { caption: string }).caption
          : `Figure ${idx + 1}`;
      return { url: safeUrl, caption };
    })
    .filter((item): item is { url: string; caption: string } => item !== null);

  const wordCount =
    article?.word_count ||
    fullContent.split(/\s+/).filter(Boolean).length;
  const readingTime = Math.max(1, Math.ceil(wordCount / 220));

  const publicationDate = article?.approved_at || article?.created_at
    ? new Date(article.approved_at || article.created_at).toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    : 'Verified Knowledge';

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      {/* Shared Navbar — preserves logged-in user session */}
      <Navbar />

      {/* Main Container */}
      <main className="flex-1 py-10 px-4">
        <div className="container mx-auto max-w-4xl">
          {/* Top Bar Navigation */}
          <div className="flex items-center justify-between gap-4 mb-6">
            <BackToChatLink />

            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Clock className="h-3.5 w-3.5" />
                {readingTime} min read
              </span>
              <span className="text-muted-foreground">•</span>
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Calendar className="h-3.5 w-3.5" />
                {publicationDate}
              </span>
            </div>
          </div>

          {/* Access Badges */}
          <div className="flex flex-wrap items-center gap-2.5 mb-5">
            {isAuthorized ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-xs font-semibold border border-emerald-500/20">
                <ShieldCheck className="h-3.5 w-3.5" />
                Cited in Your AI Answer
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 text-xs font-semibold border border-amber-500/20">
                <Lock className="h-3.5 w-3.5" />
                VeraLM Pro / Citation Restricted
              </span>
            )}

            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 text-xs font-semibold border border-blue-500/20">
              <DollarSign className="h-3.5 w-3.5" />
              Creator Royalties Protected
            </span>

            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-purple-500/10 text-purple-600 dark:text-purple-400 text-xs font-semibold border border-purple-500/20">
              <Star className="h-3.5 w-3.5 fill-current" />
              Platform Rating: {(qualityScore / 10).toFixed(1)}/10
            </span>
          </div>

          {/* Title */}
          <h1 className="text-3xl sm:text-4xl md:text-5xl font-extrabold tracking-tight mb-6 leading-tight text-foreground">
            {displayTitle}
          </h1>

          {/* Real Author Card */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 p-5 rounded-2xl border border-border bg-card shadow-sm mb-8">
            <div className="flex items-center gap-4">
              {authorAvatar ? (
                <img
                  src={authorAvatar}
                  alt={authorName}
                  className="w-14 h-14 rounded-full object-cover border border-primary/20 shadow-sm"
                />
              ) : (
                <div className="w-14 h-14 rounded-full bg-gradient-to-br from-primary/20 to-primary/5 text-primary border border-primary/20 flex items-center justify-center font-bold text-xl shadow-sm">
                  {authorName.charAt(0).toUpperCase()}
                </div>
              )}
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-bold text-base text-foreground">{authorName}</span>
                  <Award className="h-4 w-4 text-primary" />
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-primary/10 text-primary capitalize">
                    {authorTier}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1 max-w-md">
                  {authorBio}
                </p>
                <div className="flex items-center gap-3 text-[11px] text-muted-foreground mt-1">
                  <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                    <CheckCircle2 className="h-3 w-3" />
                    {article.provenance_role === 'licensed_curator'
                      ? `Licensed Curator${article.original_publisher ? ` · Source: ${article.original_publisher}` : ''}`
                      : 'Verified Original Creator'}
                  </span>
                  {sanitizeHttpUrl(article.original_url) && (
                    <a
                      href={sanitizeHttpUrl(article.original_url)!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary hover:underline"
                    >
                      Original Source
                    </a>
                  )}
                </div>
              </div>
            </div>

            <div className="text-right sm:border-l sm:border-border sm:pl-5 w-full sm:w-auto flex sm:flex-col justify-between items-center sm:items-end">
              <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Model Grounding
              </span>
              <span className="text-xs font-medium text-foreground mt-0.5">
                Licensed Knowledge
              </span>
              <span className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold mt-0.5">
                Quality: {qualityScore}/100
              </span>
            </div>
          </div>

          {/* Verified Citation Box */}
          <div className="mb-8 p-6 rounded-2xl bg-gradient-to-r from-primary/5 via-card to-card border border-primary/20 shadow-sm relative overflow-hidden">
            <div className="absolute top-0 right-0 w-32 h-32 bg-primary/5 rounded-full blur-2xl -mr-10 -mt-10 pointer-events-none" />
            <div className="relative">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-xs font-bold uppercase tracking-wider text-primary flex items-center gap-2">
                  <BookOpen className="h-4 w-4" />
                  Verified Citation Excerpt
                </h2>
                <span className="text-[11px] text-muted-foreground font-mono">
                  Grounding Synthesizer ID: #{article?.id?.slice(0, 8) || 'verified'}
                </span>
              </div>
              <p className="text-sm sm:text-base text-foreground/90 leading-relaxed italic border-l-2 border-primary pl-4 py-1">
                &ldquo;{excerpt}&rdquo;
              </p>
            </div>
          </div>

          {/* Full Article Content */}
          {isAuthorized ? (
            <div className="space-y-8">
              {/* Full Article Markdown Viewer */}
              <div className="p-8 sm:p-10 rounded-2xl bg-card border border-border shadow-sm">
                <div className="flex items-center justify-between pb-6 mb-6 border-b border-border">
                  <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    <Unlock className="h-4 w-4 text-emerald-500" />
                    Complete Verified Article
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {wordCount} words
                  </span>
                </div>

                {/* Markdown Content */}
                <article className="prose dark:prose-invert max-w-none scroll-mt-24">
                  <MarkdownRenderer content={fullContent} passageAnchors />
                </article>

                {/* Attached Images Gallery if present */}
                {images.length > 0 && (
                  <div className="mt-8 pt-8 border-t border-border">
                    <h3 className="text-sm font-semibold mb-4 text-foreground">
                      Attached Article Media ({images.length})
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {images.map((img, idx) => (
                        <div
                          key={idx}
                          className="rounded-xl overflow-hidden border border-border bg-muted/30 aspect-video relative group"
                        >
                          <img
                            src={img.url}
                            alt={img.caption}
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Article Tags */}
                {tags.length > 0 && (
                  <div className="mt-8 pt-6 border-t border-border flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground flex items-center gap-1 mr-1">
                      <Tag className="h-3 w-3" />
                      Keywords:
                    </span>
                    {tags.map((tag, i) => (
                      <span
                        key={i}
                        className="text-xs px-2.5 py-1 rounded-lg bg-muted text-foreground/80 border border-border/50"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}

                {/* Referenced Sources (compact small-font attribution) */}
                {(() => {
                  const refsArr: unknown[] = Array.isArray((article as any)?.references_json)
                    ? (article as any).references_json
                    : [];
                  const linksArr: unknown[] = Array.isArray((article as any)?.source_links)
                    ? (article as any).source_links
                    : [];
                  const rawRefs: unknown[] = refsArr.length > 0 ? refsArr : linksArr;
                  const validRefs = rawRefs
                    .map((item) => {
                      if (typeof item === 'string') {
                        const safe = sanitizeHttpUrl(item);
                        return safe ? { url: safe, label: safe } : null;
                      }
                      if (item && typeof item === 'object') {
                        const obj = item as { url?: string; title?: string; publisher?: string };
                        const safe = sanitizeHttpUrl(obj.url);
                        if (!safe) return null;
                        const label = obj.publisher || obj.title || safe;
                        return { url: safe, label };
                      }
                      return null;
                    })
                    .filter((x): x is { url: string; label: string } => Boolean(x));

                  if (validRefs.length === 0) return null;
                  return (
                    <div className="mt-6 pt-4 border-t border-border/60 text-[11px] leading-relaxed text-muted-foreground">
                      <span className="font-medium text-foreground/70 mr-1.5">Sources:</span>
                      <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
                        {validRefs.map((ref, idx) => (
                          <a
                            key={idx}
                            href={ref.url}
                            target="_blank"
                            rel="noopener noreferrer nofollow"
                            className="hover:text-foreground underline underline-offset-2 decoration-border transition-colors"
                          >
                            [{idx + 1}] {ref.label}
                          </a>
                        ))}
                      </span>
                    </div>
                  );
                })()}
              </div>

              {/* Rate This Article (1 - 10) */}
              {article?.id && (
                <ArticleRating
                  articleId={article.id}
                  platformRatingOutOf10={Number((qualityScore / 10).toFixed(1))}
                />
              )}

              {/* Creator Royalty & Pro Option Card */}
              <div className="p-6 rounded-2xl bg-muted/40 border border-border flex flex-col sm:flex-row items-center justify-between gap-6">
                <div className="flex items-center gap-4">
                  <div className="w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center shrink-0 border border-primary/20">
                    <DollarSign className="h-6 w-6" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-foreground">
                      Creator Royalty Contribution Protected
                    </h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Your query citations directly compensate <span className="font-semibold text-foreground">{authorName}</span> for high-quality human knowledge.
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-3 w-full sm:w-auto">
                  <Link
                    href="/creators"
                    className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full sm:w-auto text-xs')}
                  >
                    Licensing Details
                  </Link>
                  <Link
                    href={`/?q=${encodeURIComponent(displayTitle)}`}
                    className={cn(buttonVariants({ size: 'sm' }), 'w-full sm:w-auto gap-1.5 text-xs')}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    Ask VeraLM
                  </Link>
                </div>
              </div>
            </div>
          ) : (
            /* Public ~45% Preview + Pro/Citation Gate for direct unauthenticated visitors */
            <div className="space-y-6">
              {publicPreviewContent && (
                <div className="relative p-8 sm:p-10 rounded-2xl bg-card border border-border shadow-sm overflow-hidden">
                  <div className="flex items-center justify-between pb-5 mb-6 border-b border-border">
                    <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                      <BookOpen className="h-4 w-4 text-primary" />
                      Public Article Preview
                    </div>
                    <span className="text-xs text-muted-foreground">
                      ~45% preview · {wordCount} words total
                    </span>
                  </div>
                  <article className="prose dark:prose-invert max-w-none">
                    <MarkdownRenderer content={publicPreviewContent} />
                  </article>
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-t from-card via-card/85 to-transparent"
                  />
                </div>
              )}

              <div className="p-8 rounded-2xl border border-primary/30 bg-gradient-to-b from-card via-card to-primary/5 text-center shadow-lg relative overflow-hidden">
                <div className="w-16 h-16 rounded-3xl bg-primary/10 text-primary flex items-center justify-center mx-auto mb-4 border border-primary/20 shadow-inner">
                  <Lock className="h-8 w-8" />
                </div>

                <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-primary/10 text-primary text-xs font-semibold mb-3">
                  <Sparkles className="h-3 w-3" />
                  VeraLM Pro / Citation Gate
                </span>

                <h2 className="text-2xl font-bold tracking-tight mb-2">
                  Unlock Complete Verified Article
                </h2>

                <p className="text-sm text-muted-foreground max-w-lg mx-auto mb-6 leading-relaxed">
                  This in-depth investigative article by <span className="font-semibold text-foreground">{authorName}</span> is part of the verified VeraLM Human Brain.
                  Access is granted automatically when cited in response to your AI queries, or with a VeraLM Pro Pass.
                </p>

                <div className="flex flex-col sm:flex-row items-center justify-center gap-3 flex-wrap">
                  <Link
                    href={`/?q=${encodeURIComponent(displayTitle)}`}
                    className={cn(buttonVariants(), 'w-full sm:w-auto gap-2')}
                  >
                    <Sparkles className="h-4 w-4" />
                    Prompt VeraLM Model on this Topic
                  </Link>
                  <Link
                    href="/pro"
                    className={cn(
                      buttonVariants({ variant: 'outline' }),
                      'w-full sm:w-auto gap-2 border-primary/30 text-primary hover:bg-primary/10'
                    )}
                  >
                    <Unlock className="h-4 w-4" />
                    Unlock Ad-Free with VeraLM Pro
                  </Link>
                </div>

                <div className="mt-8 pt-6 border-t border-border grid grid-cols-1 sm:grid-cols-3 gap-4 text-left text-xs text-muted-foreground">
                  <div className="flex items-start gap-2">
                    <CheckCircle2 className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                    <span>100% human-verified and peer-reviewed domain data.</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <CheckCircle2 className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                    <span>Royalties paid directly to verified author upon access.</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <CheckCircle2 className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                    <span>Cryptographically signed retrieval citations.</span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Bottom Prompter */}
          <div className="mt-10 p-6 rounded-2xl bg-card border border-border text-center">
            <h3 className="text-base font-semibold mb-1">
              Have questions about this article?
            </h3>
            <p className="text-xs text-muted-foreground max-w-md mx-auto mb-5">
              Ask follow-up questions to VeraLM. The model synthesizes answers directly from this author&apos;s verified research.
            </p>
            <div className="flex justify-center gap-3">
              <Link
                href={`/?q=${encodeURIComponent(displayTitle)}`}
                className={cn(buttonVariants(), 'gap-2 text-xs')}
              >
                <MessageSquare className="h-3.5 w-3.5" />
                Prompt VeraLM on This Topic
              </Link>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
