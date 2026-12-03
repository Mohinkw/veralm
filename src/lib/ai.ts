import { eq } from "drizzle-orm";
import { db, executeRawSQL } from "@/db/client";
import { articleEmbeddings, articles } from "@/db/schema";
import { generateEmbedding as generateGeminiEmbedding } from "@/lib/ai-providers";
import { chunkText, chunkTextWithMeta, type ChunkWithMeta } from "@/lib/rag-utils";

export { chunkText, chunkTextWithMeta, type ChunkWithMeta };

export interface ContextualEmbeddingMeta {
  title?: string | null;
  categoryName?: string | null;
  authorName?: string | null;
  articleVersion?: number;
}

/**
 * Invalidates cached search answers that cite a modified or withdrawn article.
 */
export async function invalidateQueryCacheForArticle(articleId: string): Promise<void> {
  await executeRawSQL(
    `DELETE FROM query_cache WHERE $1::uuid = ANY(articles_cited)`,
    [articleId]
  ).catch(() => null);
}

/**
 * Generate embedding for a text chunk via Gemini Free Tier (`gemini-embedding-001`, 1536d).
 */
export async function generateEmbedding(text: string): Promise<number[] | null> {
  return generateGeminiEmbedding(text);
}

/**
 * Removes all indexed chunks for an article (e.g., on reject, revision, resubmit, or withdrawal).
 */
export async function deleteArticleEmbeddings(articleId: string): Promise<void> {
  await db.delete(articleEmbeddings).where(eq(articleEmbeddings.articleId, articleId));
  await invalidateQueryCacheForArticle(articleId);
}

/**
 * Atomically replaces an article's vector embeddings within a single database transaction
 * so readers never see a partially updated chunk set, and pins each row to articleVersion.
 */
export async function processArticleEmbeddings(
  articleId: string,
  content: string,
  meta?: ContextualEmbeddingMeta
): Promise<number> {
  const chunks = chunkTextWithMeta(content);
  if (chunks.length === 0) {
    await deleteArticleEmbeddings(articleId);
    return 0;
  }

  let targetVersion = meta?.articleVersion;
  if (targetVersion === undefined) {
    const [art] = await db
      .select({ versionNumber: articles.versionNumber })
      .from(articles)
      .where(eq(articles.id, articleId))
      .limit(1);
    targetVersion = art?.versionNumber ?? 1;
  }

  const contextPrefixParts: string[] = [];
  if (meta?.title) contextPrefixParts.push(`Article: ${meta.title}`);
  if (meta?.categoryName) contextPrefixParts.push(`Category: ${meta.categoryName}`);
  if (meta?.authorName) contextPrefixParts.push(`Author: ${meta.authorName}`);
  const globalPrefix = contextPrefixParts.join(" | ");

  const prepared: Array<typeof articleEmbeddings.$inferInsert> = [];
  for (const chunk of chunks) {
    const header = [globalPrefix, chunk.heading ? `Section: ${chunk.heading}` : ""]
      .filter(Boolean)
      .join(" | ");
    const embedding = await generateEmbedding(
      header ? `${header}\n\n${chunk.text}` : chunk.text
    );
    if (!embedding) {
      throw new Error(
        `[Embeddings] Failed to generate embedding for article ${articleId} chunk ${chunk.index}; aborting to preserve existing index.`
      );
    }

    prepared.push({
      articleId,
      chunkIndex: chunk.index,
      chunkText: chunk.text,
      chunkHeading: chunk.heading,
      isIntroChunk: chunk.isIntroChunk,
      embedding,
      embeddingModel: "gemini-embedding-001",
      embeddingVersion: 2,
      articleVersion: targetVersion,
      tokenCount: Math.max(1, chunk.text.split(/\s+/).length),
    });
  }

  if (prepared.length === 0) {
    return 0;
  }

  await db.transaction(async (tx) => {
    await tx.delete(articleEmbeddings).where(eq(articleEmbeddings.articleId, articleId));
    await tx.insert(articleEmbeddings).values(prepared);
  });

  await invalidateQueryCacheForArticle(articleId);
  return prepared.length;
}
