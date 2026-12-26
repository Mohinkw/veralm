import * as Sentry from "@sentry/nextjs";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { inngest } from "./client";
import { db } from "@/db/client";
import { articles, categories, creatorProfiles, licensingAgreements } from "@/db/schema";
import { deleteArticleEmbeddings, processArticleEmbeddings } from "@/lib/ai";
import { auditArticleSubmission } from "@/lib/ai-detector";
import {
  CREATOR_LICENSING_AGREEMENT_VERSION,
  getCanonicalAgreementSha256,
} from "@/lib/legal/agreement";

export const verifyArticle = inngest.createFunction(
  {
    id: "verify-article",
    concurrency: { limit: 3 },
    retries: 2,
    triggers: [{ event: "article/submitted" }],
    onFailure: async ({ error }: { error: unknown }) => {
      Sentry.captureException(error, { tags: { inngest_function: "verify-article" } });
    },
  },
  async ({ event, step }: any) => {
    const article = await step.run("fetch-article", async () => {
      const [result] = await db
        .select({
          id: articles.id,
          creatorId: articles.creatorId,
          title: articles.title,
          content: articles.content,
          status: articles.status,
          versionNumber: articles.versionNumber,
          licensingAgreementId: articles.licensingAgreementId,
          qualityScore: articles.compositeQualityScore,
          categoryName: categories.name,
          authorName: creatorProfiles.displayName,
          reputationTier: creatorProfiles.reputationTier,
          identityVerified: creatorProfiles.identityVerified,
        })
        .from(articles)
        .leftJoin(categories, eq(articles.categoryId, categories.id))
        .leftJoin(creatorProfiles, eq(articles.creatorId, creatorProfiles.id))
        .where(eq(articles.id, event.data.articleId));
      return result;
    });

    if (!article) return { status: 'not_found' };

    if (!article.qualityScore && article.content) {
      const audit = await step.run("run-ai-quality-audit", async () => {
        return await auditArticleSubmission(article.title, article.content);
      });

      // Verify current canonical licensing agreement & creator trust tier before auto-approving (VLM-4-02, VLM-4-03)
      const activeAgreementId = await step.run("verify-current-licensing", async () => {
        const [agree] = await db
          .select({ id: licensingAgreements.id })
          .from(licensingAgreements)
          .where(
            and(
              eq(licensingAgreements.creatorId, article.creatorId),
              eq(licensingAgreements.isCurrent, true),
              isNull(licensingAgreements.revokedAt),
              eq(licensingAgreements.agreementVersion, CREATOR_LICENSING_AGREEMENT_VERSION),
              eq(licensingAgreements.agreementTextHash, getCanonicalAgreementSha256())
            )
          )
          .limit(1);
        return agree?.id ?? null;
      });

      const isTrustedCreator =
        article.identityVerified === true ||
        article.reputationTier === 'established' ||
        article.reputationTier === 'expert';

      const nextStatus =
        audit.verdict === 'approved' && Boolean(activeAgreementId) && isTrustedCreator
          ? 'approved'
          : audit.verdict === 'revision_requested'
            ? 'requires_revision'
            : 'pending_review';

      const persisted = await step.run("persist-audit-scores", async () => {
        return await db.transaction(async (tx) => {
          const [updated] = await tx
            .update(articles)
            .set({
              compositeQualityScore: audit.compositeQualityScore.toFixed(2),
              originalityScore: audit.originalityScore.toFixed(2),
              aiProbabilityScore: audit.aiProbabilityScore.toFixed(2),
              status: nextStatus,
              licensingStatus: nextStatus === 'approved' ? 'active' : 'pending',
              ...(activeAgreementId ? { licensingAgreementId: activeAgreementId } : {}),
              approvedAt: nextStatus === 'approved' ? new Date() : null,
              revisionInstructions: nextStatus === 'requires_revision' ? audit.flaggedSignals.join(' ') : null,
            })
            .where(
              and(
                eq(articles.id, article.id),
                inArray(articles.status, ['pending_review', 'under_ai_review'])
              )
            )
            .returning({ id: articles.id });

          if (!updated) return false;

          if (nextStatus === 'approved') {
            await tx
              .update(creatorProfiles)
              .set({ totalArticlesApproved: sql`${creatorProfiles.totalArticlesApproved} + 1` })
              .where(eq(creatorProfiles.id, article.creatorId));
          }
          return true;
        });
      });

      if (persisted && nextStatus === 'approved') {
        await step.run("index-approved-article", async () => {
          return await processArticleEmbeddings(article.id, article.content, {
            title: article.title,
            categoryName: article.categoryName,
            authorName: article.authorName,
            articleVersion: article.versionNumber,
          });
        });
      } else if (persisted) {
        await step.run("purge-non-approved-embeddings", async () => {
          await deleteArticleEmbeddings(article.id);
        });
      }

      return { status: audit.verdict, audit };
    }

    return { status: article.status === 'pending_review' ? 'human_review' : 'completed' };
  }
);

export const processEmbedding = inngest.createFunction(
  {
    id: "process-embedding",
    concurrency: { limit: 3 },
    retries: 2,
    triggers: [{ event: "article/approved" }],
    onFailure: async ({ error }: { error: unknown }) => {
      Sentry.captureException(error, { tags: { inngest_function: "process-embedding" } });
    },
  },
  async ({ event, step }: any) => {
    const { articleId } = event.data ?? {};
    if (!articleId) return { status: "skipped", reason: "missing_article_id" };

    // Always read authoritative current state & version from DB instead of trusting stale event payload
    const current = await step.run("fetch-latest-article", async () => {
      const [row] = await db
        .select({
          id: articles.id,
          title: articles.title,
          content: articles.content,
          status: articles.status,
          licensingStatus: articles.licensingStatus,
          versionNumber: articles.versionNumber,
          categoryName: categories.name,
          authorName: creatorProfiles.displayName,
        })
        .from(articles)
        .leftJoin(categories, eq(articles.categoryId, categories.id))
        .leftJoin(creatorProfiles, eq(articles.creatorId, creatorProfiles.id))
        .where(eq(articles.id, articleId))
        .limit(1);
      return row ?? null;
    });

    if (!current || current.status !== "approved" || current.licensingStatus !== "active") {
      await step.run("purge-ineligible-embeddings", async () => {
        await deleteArticleEmbeddings(articleId);
      });
      return { status: "purged", articleId };
    }

    const chunkCount = await step.run("generate-and-store-embeddings", async () => {
      return await processArticleEmbeddings(current.id, current.content, {
        title: current.title,
        categoryName: current.categoryName,
        authorName: current.authorName,
        articleVersion: current.versionNumber,
      });
    });

    return { status: "success", articleId, chunkCount, articleVersion: current.versionNumber };
  }
);
