import { inngest } from './client';
import { processArticleEmbeddings } from '@/lib/ai';

/**
 * Offloads article embedding generation to Inngest when INNGEST_EVENT_KEY is configured
 * so HTTP routes return quickly without risking Vercel serverless timeouts.
 * Falls back to inline execution in local dev or if event dispatch fails.
 */
export async function dispatchArticleEmbedding(
  articleId: string,
  content: string,
  meta?: {
    title?: string;
    categoryName?: string | null;
    authorName?: string | null;
    articleVersion?: number;
  }
): Promise<'queued' | 'inline'> {
  const hasInngestKey =
    Boolean(process.env.INNGEST_EVENT_KEY?.trim()) &&
    !process.env.INNGEST_EVENT_KEY!.includes('your_inngest');

  if (hasInngestKey) {
    try {
      await inngest.send({
        name: 'article/approved',
        data: { articleId },
      });
      return 'queued';
    } catch (err) {
      console.warn('[Inngest Dispatch] Failed to queue article/approved; falling back inline:', err);
    }
  }

  await processArticleEmbeddings(articleId, content, meta);
  return 'inline';
}
