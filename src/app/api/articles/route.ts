import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { dispatchArticleEmbedding } from '@/inngest/dispatch';
import { currentAgreementId, isValidUuid, parseJsonObject, requireCreator } from '@/lib/auth/request';
import { generateSlug } from '@/lib/utils';
import { executeRawSQL } from '@/db/client';
import { auditArticleSubmission } from '@/lib/ai-detector';
import { getRateLimitKey, isRateLimited } from '@/lib/rate-limit';
import { createArticleSchema, parseWithSchema } from '@/lib/validation/schemas';

async function ensureUniqueSlug(baseSlug: string): Promise<string> {
  const safeBase = baseSlug || `post-${crypto.randomBytes(4).toString('hex')}`;
  const existing = await executeRawSQL(
    `SELECT slug FROM articles WHERE slug = $1 OR slug LIKE $2 LIMIT 20`,
    [safeBase, `${safeBase}-%`]
  );
  const taken = new Set((existing?.rows || []).map((r: { slug: string }) => r.slug));
  if (!taken.has(safeBase)) return safeBase;
  for (let i = 2; i < 100; i++) {
    const candidate = `${safeBase}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${safeBase}-${crypto.randomBytes(3).toString('hex')}`;
}

export async function POST(request: NextRequest) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`article-create:creator:${auth.creatorId}`, 15, { failClosedOnRedisError: true })) {
    return NextResponse.json(
      { error: 'Too many article submissions. Please wait a minute and try again.' },
      { status: 429 }
    );
  }

  const parsedJson = await parseJsonObject(request);
  if ('error' in parsedJson) return parsedJson.error;

  const validated = parseWithSchema(createArticleSchema, parsedJson.data);
  if ('error' in validated) return validated.error;
  const input = validated.data;

  try {
    const rawTitle = input.title;
    const rawContent = input.content;
    const rawCategoryId = input.category_id;
    const statusArg = input.status;
    const contentFormat = input.content_format;

    // Resolve category UUID cleanly
    let validCategoryId: string | null = null;
    if (isValidUuid(rawCategoryId)) {
      const catCheck = await executeRawSQL(
        `SELECT id FROM categories WHERE id = $1 AND is_active = true LIMIT 1`,
        [rawCategoryId]
      );
      if (catCheck?.rows?.length) {
        validCategoryId = catCheck.rows[0].id;
      }
    }
    if (!validCategoryId) {
      return NextResponse.json(
        { error: 'Please select a valid active category.' },
        { status: 400 }
      );
    }

    const cleanTags = input.tags;
    const cleanImages = input.images.map((img) => ({
      source_url: img.source_url,
      caption: img.caption || rawTitle,
      rights_cleared: img.rights_cleared,
    }));

    const rawExcerpt = input.excerpt || '';
    const cleanExcerpt =
      rawExcerpt ||
      rawContent
        .replace(/[#*`>\[\]]+/g, '')
        .replace(/\s+/g, ' ')
        .slice(0, 180)
        .trim();

    const slug = await ensureUniqueSlug(generateSlug(rawTitle));
    const wordCount = rawContent.split(/\s+/).filter(Boolean).length;
    const agreementId = await currentAgreementId(auth.db, auth.creatorId);
    if (!agreementId && statusArg !== 'draft') {
      return NextResponse.json(
        { error: 'Please accept the Creator Licensing Agreement before submitting articles for publication.' },
        { status: 403 }
      );
    }

    let finalStatus: 'draft' | 'approved' | 'pending_review' | 'requires_revision' = 'draft';
    let auditSummary: string | null = null;
    let auditSignals: string[] = [];
    let qualityScoreStr: string | null = null;
    let originalityScoreStr: string | null = null;
    let aiProbScoreStr: string | null = null;
    let verdictStr: string = 'draft';

    if (statusArg !== 'draft') {
      const trustRes = await executeRawSQL(
        `SELECT reputation_tier, identity_verified FROM creator_profiles WHERE id = $1 LIMIT 1`,
        [auth.creatorId]
      );
      const trustRow = trustRes?.rows?.[0] as
        | { reputation_tier?: string; identity_verified?: boolean }
        | undefined;
      // Require verified/established creator status for zero-touch auto-approval; new creators undergo editorial review (VLM-4-03)
      const isTrustedCreator =
        trustRow?.identity_verified === true ||
        trustRow?.reputation_tier === 'established' ||
        trustRow?.reputation_tier === 'expert';

      const audit = await auditArticleSubmission(rawTitle, rawContent);
      qualityScoreStr = audit.compositeQualityScore.toFixed(2);
      originalityScoreStr = audit.originalityScore.toFixed(2);
      aiProbScoreStr = audit.aiProbabilityScore.toFixed(2);
      auditSummary = audit.summary;
      auditSignals = audit.flaggedSignals;
      verdictStr = audit.verdict;

      if (audit.verdict === 'approved' && isTrustedCreator) {
        finalStatus = 'approved';
      } else if (audit.verdict === 'revision_requested') {
        finalStatus = 'requires_revision';
      } else {
        finalStatus = 'pending_review';
      }
    }

    const approvedAt = finalStatus === 'approved' ? new Date().toISOString() : null;
    const licensingStatus = finalStatus === 'approved' ? 'active' : 'pending';
    const revisionInstructions =
      finalStatus === 'requires_revision' && auditSignals.length > 0
        ? auditSignals.join(' ')
        : null;

    const insertSql = `
      INSERT INTO articles (
        creator_id, category_id, title, slug, content, content_format, excerpt,
        word_count, tags, author_notes, target_audience, references_json, images_json,
        source_links, provenance_role, original_publisher, original_url,
        status, licensing_status, licensing_agreement_id, revision_instructions,
        submitted_at, approved_at, composite_quality_score, originality_score, ai_probability_score, freshness_status
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, 'current'
      ) RETURNING id, slug, status
    `;

    const articleRes = await executeRawSQL(insertSql, [
      auth.creatorId,
      validCategoryId,
      rawTitle,
      slug,
      rawContent,
      contentFormat,
      cleanExcerpt,
      wordCount,
      cleanTags,
      input.author_notes || null,
      input.target_audience || null,
      JSON.stringify(input.references),
      JSON.stringify(cleanImages),
      JSON.stringify(input.source_links),
      input.provenance_role,
      input.original_publisher || null,
      input.original_url || null,
      finalStatus,
      licensingStatus,
      agreementId,
      revisionInstructions,
      new Date().toISOString(),
      approvedAt,
      qualityScoreStr,
      originalityScoreStr,
      aiProbScoreStr,
    ]);

    const createdArticle = articleRes?.rows?.[0] as { id: string; slug: string; status: string } | undefined;
    if (!createdArticle) {
      throw new Error('Could not persist article to database.');
    }

    if (finalStatus === 'approved') {
      await executeRawSQL(
        `UPDATE creator_profiles SET total_articles_approved = total_articles_approved + 1 WHERE id = $1`,
        [auth.creatorId]
      ).catch(() => null);

      await dispatchArticleEmbedding(createdArticle.id, rawContent, {
        title: rawTitle,
        articleVersion: 1,
      }).catch((err) => {
        console.warn('[Auto-Approve] Embedding dispatch warning:', err);
      });
    }

    return NextResponse.json(
      {
        success: true,
        article_id: createdArticle.id,
        slug: createdArticle.slug,
        status: createdArticle.status,
        audit:
          statusArg === 'draft'
            ? null
            : {
                composite_quality_score: Number(qualityScoreStr),
                originality_score: Number(originalityScoreStr),
                ai_probability_score: Number(aiProbScoreStr),
                verdict: verdictStr,
                summary: auditSummary,
                signals: auditSignals,
              },
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('[Articles POST] Error:', error);
    return NextResponse.json({ error: 'Unable to save article.' }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  if (await isRateLimited(`articles-list:${getRateLimitKey(request)}`, 60)) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment and try again.' },
      { status: 429 }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const category = searchParams.get('category');
    const rawLimit = Number.parseInt(searchParams.get('limit') || '10', 10);
    const rawOffset = Number.parseInt(searchParams.get('offset') || '0', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 50) : 10;
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;

    let query = `
      SELECT 
        a.id, a.title, a.slug, a.excerpt, a.word_count, a.tags,
        a.status, a.approved_at, a.composite_quality_score,
        c.name as category_name,
        cp.display_name as author_name, cp.slug as author_slug
      FROM articles a
      LEFT JOIN categories c ON a.category_id = c.id
      LEFT JOIN creator_profiles cp ON a.creator_id = cp.id
      WHERE a.status = 'approved'
        AND a.licensing_status = 'active'
        AND (a.withdrawal_effective_at IS NULL OR a.withdrawal_effective_at > NOW())
        AND (a.expires_at IS NULL OR a.expires_at > NOW())
        AND (cp.is_active IS NULL OR cp.is_active = true)
    `;

    const params: unknown[] = [];
    if (category) {
      params.push(category);
      query += ` AND c.slug = $${params.length}`;
    }

    params.push(limit);
    query += ` ORDER BY a.approved_at DESC LIMIT $${params.length}`;

    params.push(offset);
    query += ` OFFSET $${params.length}`;

    const res = await executeRawSQL(query, params);

    return NextResponse.json({
      articles: res?.rows || [],
      pagination: { limit, offset, count: res?.rows?.length || 0 },
    });
  } catch (error) {
    console.error('[Articles GET] Error:', error);
    return NextResponse.json({ error: 'Failed to fetch articles.' }, { status: 500 });
  }
}
