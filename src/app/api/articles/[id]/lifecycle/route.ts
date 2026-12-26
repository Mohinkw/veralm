import { NextRequest, NextResponse } from 'next/server';
import { currentAgreementId, isValidUuid, parseJsonObject, requireCreator } from '@/lib/auth/request';
import { deleteArticleEmbeddings, invalidateQueryCacheForArticle } from '@/lib/ai';
import { auditArticleSubmission } from '@/lib/ai-detector';
import { executeRawSQL } from '@/db/client';
import { inngest } from '@/inngest/client';
import { dispatchArticleEmbedding } from '@/inngest/dispatch';
import { isRateLimited } from '@/lib/rate-limit';
import { articleLifecycleSchema, parseWithSchema } from '@/lib/validation/schemas';

type Context = { params: Promise<{ id: string }> };

async function handle(request: NextRequest, { params }: Context) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;
  const { db, user, creatorId } = auth;
  const { id } = await params;

  const notFound = () => NextResponse.json({ error: 'Article not found.' }, { status: 404 });
  const failure = () => NextResponse.json({ error: 'Could not access article lifecycle.' }, { status: 500 });
  if (!isValidUuid(id)) return notFound();

  if (request.method !== 'GET' && (await isRateLimited(`article-lifecycle:creator:${creatorId}`, 30))) {
    return NextResponse.json(
      { error: 'Too many article updates. Please wait a minute and try again.' },
      { status: 429 }
    );
  }

  const { data: article, error } = await db
    .from('articles')
    .select(
      'id, creator_id, title, content, status, licensing_status, approved_at, withdrawal_effective_at, freshness_status, freshness_checked_at, freshness_notes, total_earnings_attributed, total_query_contributions, word_count, submitted_at, revision_instructions, rejection_reason, composite_quality_score, originality_score, ai_probability_score, version_number'
    )
    .eq('id', id)
    .eq('creator_id', creatorId)
    .maybeSingle();

  if (error) return failure();
  if (!article) return notFound();

  if (request.method === 'DELETE') {
    if (article.status !== 'draft' && article.status !== 'rejected' && article.status !== 'requires_revision') {
      return NextResponse.json(
        { error: 'Approved or published articles must use the withdrawal workflow.' },
        { status: 409 }
      );
    }
    let usageHasRows = false;
    try {
      const usageCheck = await executeRawSQL(
        `SELECT 1 FROM article_usage_events WHERE article_id = $1 LIMIT 1`,
        [id]
      );
      usageHasRows = (usageCheck?.rows?.length ?? 0) > 0;
    } catch {
      return failure();
    }
    if (
      article.approved_at ||
      Number(article.version_number ?? 1) > 1 ||
      Number(article.total_query_contributions ?? 0) > 0 ||
      usageHasRows
    ) {
      return NextResponse.json(
        { error: 'Articles with prior approval or attribution history cannot be hard-deleted; use withdrawal instead.' },
        { status: 409 }
      );
    }
    await deleteArticleEmbeddings(id).catch(() => null);
    const { error: delErr } = await db
      .from('articles')
      .delete()
      .eq('id', id)
      .eq('creator_id', creatorId);
    if (delErr) return failure();
    return NextResponse.json({ deleted: true });
  }

  if (request.method === 'POST') {
    const parsedJson = await parseJsonObject(request);
    if ('error' in parsedJson) return parsedJson.error;

    const validated = parseWithSchema(articleLifecycleSchema, parsedJson.data);
    if ('error' in validated) return validated.error;
    const input = validated.data;
    const action = input.action;

    // 1. Update Draft / Publish Draft
    if (input.action === 'update_draft' || input.action === 'publish_draft') {
      if (article.status !== 'draft') {
        return NextResponse.json({ error: 'Only draft articles can be updated with this action.' }, { status: 409 });
      }
      const nextTitle = input.title;
      const nextContent = input.content;

      const wordCount = nextContent.split(/\s+/).filter(Boolean).length;
      const excerpt = nextContent.replace(/[#*`>\[\]]+/g, '').replace(/\s+/g, ' ').slice(0, 180).trim();

      if (action === 'update_draft') {
        const { error: updErr } = await db
          .from('articles')
          .update({
            title: nextTitle,
            content: nextContent,
            excerpt,
            word_count: wordCount,
            updated_at: new Date().toISOString(),
          })
          .eq('id', id)
          .eq('creator_id', creatorId)
          .eq('status', 'draft');
        if (updErr) return failure();
        return NextResponse.json({ ok: true, status: 'draft' });
      }

      // publish_draft — enforce canonical signed licensing agreement version + hash before publication
      const agreementId = await currentAgreementId(db, creatorId);
      if (!agreementId) {
        return NextResponse.json(
          { error: 'Please accept the Creator Licensing Agreement before publishing articles.' },
          { status: 403 }
        );
      }

      // Require verified/established creator status for zero-touch auto-approval; new creators go to editorial review (VLM-4-03)
      const { data: trustRow } = await db
        .from('creator_profiles')
        .select('reputation_tier, identity_verified')
        .eq('id', creatorId)
        .maybeSingle();
      const isTrustedCreator =
        trustRow?.identity_verified === true ||
        trustRow?.reputation_tier === 'established' ||
        trustRow?.reputation_tier === 'expert';

      const audit = await auditArticleSubmission(nextTitle, nextContent);
      const nextStatus =
        audit.verdict === 'approved' && isTrustedCreator
          ? 'approved'
          : audit.verdict === 'revision_requested'
            ? 'requires_revision'
            : 'pending_review';

      // Select authoritative version_number after DB trigger fires so embeddings stay in sync (VLM-4-02)
      const { data: pubUpdated, error: pubErr } = await db
        .from('articles')
        .update({
          title: nextTitle,
          content: nextContent,
          excerpt,
          word_count: wordCount,
          status: nextStatus,
          licensing_status: nextStatus === 'approved' ? 'active' : 'pending',
          licensing_agreement_id: agreementId,
          approved_at: nextStatus === 'approved' ? new Date().toISOString() : null,
          submitted_at: new Date().toISOString(),
          composite_quality_score: audit.compositeQualityScore.toFixed(2),
          originality_score: audit.originalityScore.toFixed(2),
          ai_probability_score: audit.aiProbabilityScore.toFixed(2),
          revision_instructions: nextStatus === 'requires_revision' ? audit.flaggedSignals.join(' ') : null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .eq('creator_id', creatorId)
        .eq('status', 'draft')
        .select('id, version_number')
        .maybeSingle();

      if (pubErr) return failure();
      if (!pubUpdated) {
        return NextResponse.json({ error: 'Draft is no longer in draft state.' }, { status: 409 });
      }

      if (nextStatus === 'approved') {
        await executeRawSQL(
          `UPDATE creator_profiles SET total_articles_approved = total_articles_approved + 1 WHERE id = $1`,
          [creatorId]
        ).catch(() => null);
        await dispatchArticleEmbedding(id, nextContent, {
          title: nextTitle,
          articleVersion: Number(pubUpdated.version_number || 1),
        }).catch((err) => {
          console.warn('[Lifecycle Publish] Embedding dispatch warning:', err);
        });
      }
      return NextResponse.json({ ok: true, status: nextStatus, audit });
    }

    // 2. Revise & Resubmit (from requires_revision) or Update Approved Article (creating version snapshot)
    if (input.action === 'resubmit' || input.action === 'update_published') {
      const nextTitle = input.title;
      const nextContent = input.content;

      // Enforce current canonical Creator Licensing Agreement before resubmitting or updating live content (VLM-4-02)
      const agreementId = await currentAgreementId(db, creatorId);
      if (!agreementId) {
        return NextResponse.json(
          { error: 'Please accept the current Creator Licensing Agreement before submitting or updating articles.' },
          { status: 403 }
        );
      }

      if (action === 'resubmit') {
        if (article.status !== 'requires_revision') {
          return NextResponse.json({ error: 'Article is no longer awaiting revision.' }, { status: 409 });
        }
        await deleteArticleEmbeddings(id).catch(() => null);
        const { data, error: rpcErr } = await db.rpc('resubmit_article', {
          p_article_id: id,
          p_creator_id: creatorId,
          p_title: nextTitle,
          p_content: nextContent,
        });
        if (rpcErr) return failure();
        if (!data) return NextResponse.json({ error: 'Article is no longer awaiting revision.' }, { status: 409 });
        await executeRawSQL(
          `UPDATE articles SET licensing_agreement_id = $1 WHERE id = $2 AND creator_id = $3`,
          [agreementId, id, creatorId]
        ).catch(() => null);
        await inngest
          .send({
            name: 'article/submitted',
            data: { articleId: id, creatorId, title: nextTitle },
          })
          .catch(() => null);
        return NextResponse.json({ ok: true, status: 'pending_review' });
      }

      // update_published: save previous version snapshot, run audit, re-index embeddings
      if (article.status !== 'approved') {
        return NextResponse.json({ error: 'Only approved articles can be updated inline.' }, { status: 409 });
      }

      const prevVersion = Number(article.version_number || 1);
      await executeRawSQL(
        `INSERT INTO article_versions (article_id, version_number, title, content, change_summary, changed_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (article_id, version_number) DO NOTHING`,
        [id, prevVersion, article.title, article.content, 'Creator content update', user.id]
      );

      const { data: trustRow } = await db
        .from('creator_profiles')
        .select('reputation_tier, identity_verified')
        .eq('id', creatorId)
        .maybeSingle();
      const isTrustedCreator =
        trustRow?.identity_verified === true ||
        trustRow?.reputation_tier === 'established' ||
        trustRow?.reputation_tier === 'expert';

      const audit = await auditArticleSubmission(nextTitle, nextContent);
      const nextStatus =
        audit.verdict === 'revision_requested'
          ? 'requires_revision'
          : audit.verdict === 'review_required' || !isTrustedCreator
            ? 'pending_review'
            : 'approved';

      const wordCount = nextContent.split(/\s+/).filter(Boolean).length;
      const excerpt = nextContent.replace(/[#*`>\[\]]+/g, '').replace(/\s+/g, ' ').slice(0, 180).trim();

      const updRes = await executeRawSQL(
        `UPDATE articles
         SET title = $1, content = $2, excerpt = $3, word_count = $4,
             version_number = $5, status = $6,
             licensing_status = $7, licensing_agreement_id = $8,
             composite_quality_score = $9, originality_score = $10, ai_probability_score = $11,
             freshness_status = 'current', freshness_checked_at = NOW(), updated_at = NOW()
         WHERE id = $12 AND creator_id = $13 AND status = 'approved' AND version_number = $14
         RETURNING id, version_number`,
        [
          nextTitle,
          nextContent,
          excerpt,
          wordCount,
          prevVersion + 1,
          nextStatus,
          nextStatus === 'approved' ? 'active' : 'pending',
          agreementId,
          audit.compositeQualityScore.toFixed(2),
          audit.originalityScore.toFixed(2),
          audit.aiProbabilityScore.toFixed(2),
          id,
          creatorId,
          prevVersion,
        ]
      );
      if (!updRes?.rows?.length) {
        return NextResponse.json(
          { error: 'Article was updated concurrently. Refresh and try again.' },
          { status: 409 }
        );
      }

      const authoritativeVersion = Number(updRes.rows[0].version_number ?? prevVersion + 1);

      if (nextStatus === 'approved') {
        await dispatchArticleEmbedding(id, nextContent, {
          title: nextTitle,
          articleVersion: authoritativeVersion,
        }).catch((err) => {
          console.warn('[Lifecycle Update] Embedding dispatch warning:', err);
        });
        await invalidateQueryCacheForArticle(id).catch(() => null);
      } else {
        await executeRawSQL(
          `UPDATE creator_profiles SET total_articles_approved = GREATEST(0, total_articles_approved - 1) WHERE id = $1`,
          [creatorId]
        ).catch(() => null);
        await deleteArticleEmbeddings(id).catch(() => null);
        await invalidateQueryCacheForArticle(id).catch(() => null);
      }

      return NextResponse.json({ ok: true, status: nextStatus });
    }

    // 3. Withdraw approved article (48-hour SLA: immediately de-index from search/cache and mark withdrawn)
    if (action !== 'withdraw') {
      return NextResponse.json({ error: 'Invalid action.' }, { status: 400 });
    }
    if (article.withdrawal_effective_at) {
      return NextResponse.json({ effectiveAt: article.withdrawal_effective_at });
    }
    const effectiveAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    const { data, error: withdrawErr } = await db
      .from('articles')
      .update({
        withdrawal_effective_at: effectiveAt,
        licensing_status: 'withdrawn',
      })
      .eq('id', id)
      .eq('creator_id', creatorId)
      .eq('status', 'approved')
      .eq('licensing_status', 'active')
      .is('withdrawal_effective_at', null)
      .select('withdrawal_effective_at')
      .maybeSingle();
    if (withdrawErr) return failure();
    if (!data) {
      return NextResponse.json(
        { error: 'Article is no longer eligible or withdrawal was already requested. Refresh to check.' },
        { status: 409 }
      );
    }
    await executeRawSQL(
      `UPDATE creator_profiles SET total_articles_approved = GREATEST(0, total_articles_approved - 1) WHERE id = $1`,
      [creatorId]
    ).catch(() => null);
    await deleteArticleEmbeddings(id).catch(() => null);
    await invalidateQueryCacheForArticle(id).catch(() => null);
    return NextResponse.json({ effectiveAt: data.withdrawal_effective_at });
  }

  const { data: versions, error: versionError } = await db
    .from('article_versions')
    .select('version_number, title, content, change_summary, created_at')
    .eq('article_id', id)
    .order('version_number', { ascending: false });
  if (versionError) return failure();
  return NextResponse.json({ article, versions }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export { handle as GET, handle as POST, handle as DELETE };
