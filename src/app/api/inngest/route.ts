import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import { verifyArticle, processEmbedding } from "@/inngest/functions";
import {
  cleanupExpiredDataAndRetention,
  completeArticleWithdrawals,
  monitorArticleFreshness,
} from "@/inngest/article-lifecycle";
import { syncMonthlyCreatorRevenue } from "@/inngest/revenue-sync";
import { processMonthlyCreatorPayouts } from "@/inngest/payouts";

// Create an API that serves zero-infrastructure background functions
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    verifyArticle,
    processEmbedding,
    completeArticleWithdrawals,
    monitorArticleFreshness,
    cleanupExpiredDataAndRetention,
    syncMonthlyCreatorRevenue,
    processMonthlyCreatorPayouts,
  ],
});
