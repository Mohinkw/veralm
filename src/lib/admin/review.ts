import { NextRequest, NextResponse } from 'next/server';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { articles, auditLog, categories, creatorProfiles, licensingAgreements } from '@/db/schema';
import { requireAdmin } from './auth';
import { isValidUuid } from '@/lib/auth/request';
import { deleteArticleEmbeddings } from '@/lib/ai';
import { dispatchArticleEmbedding } from '@/inngest/dispatch';
import {
  CREATOR_LICENSING_AGREEMENT_VERSION,
  getCanonicalAgreementSha256,
} from '@/lib/legal/agreement';

export async function reviewArticle(
  request: NextRequest,
  articleId: unknown,
  action: unknown,
  notes: unknown,
  version: unknown
) {
  try {
    const auth = await requireAdmin(request);
    if (auth.error) return auth.error;
    if (!isValidUuid(articleId)) {
      return NextResponse.json({ error: 'Invalid article ID.' }, { status: 400 });
    }
    if (!Number.isSafeInteger(version) || (version as number) < 1) {
      return NextResponse.json({ error: 'Article version is required.' }, { status: 400 });
    }
    if (action !== 'approve' && action !== 'reject' && action !== 'request_revision') {
      return NextResponse.json({ error: 'Invalid action.' }, { status: 400 });
    }
    if (action !== 'approve' && (typeof notes !== 'string' || !notes.trim() || notes.length > 5000)) {
      return NextResponse.json(
        { error: 'Feedback is required (maximum 5000 characters).' },
        { status: 400 }
      );
    }

    const status =
      action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'requires_revision';

    const updated = await db.transaction(async (tx) => {
      const [prior] = await tx
        .select({
          status: articles.status,
          approvedAt: articles.approvedAt,
          creatorId: articles.creatorId,
        })
        .from(articles)
        .where(
          and(
            eq(articles.id, articleId),
            inArray(articles.status, ['pending_review', 'under_ai_review']),
            eq(articles.versionNumber, version as number)
          )
        )
        .limit(1);

      if (!prior) return { status: 'not_found' as const };

      // Enforce active canonical Creator Licensing Agreement before approving article into RAG (VLM-4-02)
      let activeAgreementId: string | null = null;
      if (action === 'approve') {
        const [agreement] = await tx
          .select({ id: licensingAgreements.id })
          .from(licensingAgreements)
          .where(
            and(
              eq(licensingAgreements.creatorId, prior.creatorId),
              eq(licensingAgreements.isCurrent, true),
              isNull(licensingAgreements.revokedAt),
              eq(licensingAgreements.agreementVersion, CREATOR_LICENSING_AGREEMENT_VERSION),
              eq(licensingAgreements.agreementTextHash, getCanonicalAgreementSha256())
            )
          )
          .limit(1);

        if (!agreement) {
          return { status: 'missing_agreement' as const };
        }
        activeAgreementId = agreement.id;
      }

      const [article] = await tx
        .update(articles)
        .set({
          status,
          reviewedBy: auth.account!.id,
          lastReviewedAt: new Date(),
          approvedAt: action === 'approve' ? (prior.approvedAt ?? new Date()) : null,
          licensingStatus: action === 'approve' ? 'active' : 'pending',
          ...(activeAgreementId ? { licensingAgreementId: activeAgreementId } : {}),
          rejectionReason: action === 'reject' ? (notes as string).trim() : null,
          revisionInstructions: action === 'request_revision' ? (notes as string).trim() : null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(articles.id, articleId),
            inArray(articles.status, ['pending_review', 'under_ai_review']),
            eq(articles.versionNumber, version as number)
          )
        )
        .returning({
          id: articles.id,
          creatorId: articles.creatorId,
          categoryId: articles.categoryId,
          title: articles.title,
          content: articles.content,
          versionNumber: articles.versionNumber,
        });

      if (!article) return { status: 'not_found' as const };

      if (action === 'approve' && prior.status !== 'approved') {
        await tx
          .update(creatorProfiles)
          .set({
            totalArticlesApproved: sql`${creatorProfiles.totalArticlesApproved} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(creatorProfiles.id, article.creatorId));
      }

      await tx.insert(auditLog).values({
        actorId: auth.account!.id,
        actorRole: auth.account!.role,
        action: `article.${action}`,
        entityType: 'article',
        entityId: articleId,
        beforeState: { status: prior.status },
        afterState: { status },
      });

      return { status: 'ok' as const, article };
    });

    if (updated.status === 'missing_agreement') {
      return NextResponse.json(
        { error: 'Creator has not accepted the current Licensing Agreement version.' },
        { status: 409 }
      );
    }

    if (updated.status !== 'ok') {
      return NextResponse.json(
        { error: 'Article not found or no longer awaiting review.' },
        { status: 409 }
      );
    }
    const approvedArticle = updated.article;

    // Keep vector embeddings synchronized with editorial decisions
    if (action === 'approve') {
      const [metaRow] = await db
        .select({
          authorName: creatorProfiles.displayName,
          categoryName: categories.name,
        })
        .from(creatorProfiles)
        .leftJoin(
          categories,
          approvedArticle.categoryId ? eq(categories.id, approvedArticle.categoryId) : sql`false`
        )
        .where(eq(creatorProfiles.id, approvedArticle.creatorId))
        .limit(1);

      await dispatchArticleEmbedding(approvedArticle.id, approvedArticle.content, {
        title: approvedArticle.title,
        authorName: metaRow?.authorName,
        categoryName: metaRow?.categoryName,
        articleVersion: approvedArticle.versionNumber,
      }).catch((err) => {
        console.warn('[Admin Review] Embedding dispatch warning:', err);
      });
    } else {
      await deleteArticleEmbeddings(approvedArticle.id).catch((err) => {
        console.warn('[Admin Review] Embedding cleanup warning:', err);
      });
    }

    return NextResponse.json({ success: true, status });
  } catch (err) {
    console.error('[Admin Review] Error:', err);
    return NextResponse.json({ error: 'Could not complete review.' }, { status: 500 });
  }
}
