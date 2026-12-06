import * as Sentry from "@sentry/nextjs";
import { and, eq, inArray, sql } from "drizzle-orm";
import { inngest } from "./client";
import { db } from "@/db/client";
import { articles, categories, creatorProfiles } from "@/db/schema";
import { deleteArticleEmbeddings, processArticleEmbeddings } from "@/lib/ai";
import { auditArticleSubmission } from "@/lib/ai-detector";

export const verifyArticle = inngest.createFunction(
  {
    id: "verify-article",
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

      const nextStatus =
        audit.verdict === 'approved' && Boolean(article.licensingAgreementId)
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
