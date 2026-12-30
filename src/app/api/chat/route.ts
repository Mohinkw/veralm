import { NextRequest, NextResponse } from 'next/server';
import { desc, eq } from 'drizzle-orm';
import { db as pgDb } from '@/db/client';
import { conversationMessages, searchQueries, users } from '@/db/schema';
import { bearerToken } from '@/lib/auth/request';
import { createServerClient } from '@/lib/supabase';
import { generateSessionId } from '@/lib/utils';
import { extractClientIp, isRateLimited } from '@/lib/rate-limit';
import { authenticateAndMeterApiKey, extractApiKeyFromRequest, type AuthenticatedApiKey } from '@/lib/api-key-auth';
import { rewriteFollowUpQuery, type ChatTurn } from '@/lib/ai-providers';
import { extractCitedIndices, filterAndRenumberCitedSources, isConversationalOrMetaQuery } from '@/lib/rag-utils';
import { createFeedbackToken, signBrowserSessionCookie } from '@/lib/citation-token';
import { recordQueryAndAttribution } from '@/lib/services/attribution';
import {
  lookupQueryCache,
  mapArticle,
  mapCitation,
  searchKnowledgeBase,
  storeQueryCache,
  synthesizeSearchAnswer,
  synthesizeSearchAnswerStream,
} from '@/lib/services/knowledge';
import type { SearchApiResponse, SearchVaultRow } from '@/types';

export const maxDuration = 60;

async function recordSearchAttribution(params: {
  sessionId: string;
  userId: string | null;
  cleanQuery: string;
  answer: string;
  latencyMs: number;
  modelUsed?: string;
  aiSource: string;
  wasCached: boolean;
  subscriptionQuery?: boolean;
  vaultResults: SearchVaultRow[];
}): Promise<string | undefined> {
  const {
    sessionId,
    userId,
    cleanQuery,
    answer,
    latencyMs,
    modelUsed,
    aiSource,
    wasCached,
    subscriptionQuery,
    vaultResults,
  } = params;

  const citedIndices = extractCitedIndices(answer, vaultResults.length);
  const citedCount = citedIndices.size;

  return recordQueryAndAttribution({
    sessionId,
    userId,
    queryText: cleanQuery,
    responseText: answer,
    latencyMs,
    modelUsed: modelUsed || aiSource,
    wasCached,
    subscriptionQuery,
    rows: vaultResults.map((row, idx) => {
      const rank = idx + 1;
      const wasCited = citedIndices.has(rank);
      return {
        row,
        retrievalRank: rank,
        wasCited,
        wasPrimarySource: rank === 1 && wasCited,
        contributionWeight: wasCited && citedCount > 0 ? 1 / citedCount : 0,
      };
    }),
  });
}

function encodeSseEvent(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function withTimeBudget<T>(promise: Promise<T>, fallback: T, ms: number): Promise<T> {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    const raw = await request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
    body = raw as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  try {
    const { query, session_id, history, category, deep_mode, stream } = body;

    if (typeof query !== 'string' || !query.trim()) {
      return NextResponse.json({ error: 'Prompt is required' }, { status: 400 });
    }
    const cleanQuery = query.trim();
    if (cleanQuery.length > 4000) {
      return NextResponse.json(
        { error: 'Prompt must be 4,000 characters or less' },
        { status: 400 }
      );
    }

    const sanitizedHistory: ChatTurn[] = Array.isArray(history)
      ? history
        .filter(
          (m): m is ChatTurn =>
            Boolean(m) &&
            typeof m === 'object' &&
            ((m as ChatTurn).role === 'user' || (m as ChatTurn).role === 'assistant') &&
            typeof (m as ChatTurn).content === 'string' &&
            (m as ChatTurn).content.trim().length > 0
        )
        .slice(-8)
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 2000) }))
      : [];

    const rawSessionId =
      typeof session_id === 'string'
        ? session_id
        : typeof body.sessionId === 'string'
          ? body.sessionId
          : '';
    const sessionId = rawSessionId.trim() ? rawSessionId.trim().slice(0, 128) : generateSessionId();

    const categorySlug =
      typeof category === 'string' && category.trim() && category.trim() !== 'all'
        ? category.trim().slice(0, 80)
        : null;
    const requestedDeepMode = deep_mode === true;
    const wantStream = stream === true || request.nextUrl.searchParams.get('stream') === '1';

    let userId: string | null = null;
    let apiKeyAuth: AuthenticatedApiKey | null = null;
    let effectiveSessionId = sessionId;

    if (extractApiKeyFromRequest(request)) {
      const keyResult = await authenticateAndMeterApiKey(request, 'chat:write');
      if ('error' in keyResult) return keyResult.error;
      apiKeyAuth = keyResult.auth;
      userId = apiKeyAuth.userId;
      effectiveSessionId = `api:${apiKeyAuth.keyPrefix}`;
    } else {
      const ip = extractClientIp(request);
      if (await isRateLimited(`search:ip:${ip}`, 30, { failClosedOnRedisError: true })) {
        return NextResponse.json(
          { error: 'Too many messages. Please slow down.' },
          { status: 429 }
        );
      }

      const token = bearerToken(request);
      if (token) {
        try {
          const db = createServerClient();
          const { data } = await db.auth.getUser(token);
          if (data.user?.id) userId = data.user.id;
        } catch {
          // Proceed anonymously
        }
      }
    }

    // Restrict high-token deep_mode synthesis to authenticated / API-key users (VLM-4-04)
    const deepMode = requestedDeepMode && Boolean(userId);
    // Free-tier API keys do not receive full-article Citation Pass unlock tokens (VLM-4-01)
    const allowCitationToken = !apiKeyAuth || apiKeyAuth.plan === 'pro' || apiKeyAuth.billedToWallet;
    const sessionCookieHeader = !apiKeyAuth
      ? `veralm_cid=${signBrowserSessionCookie(effectiveSessionId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`
      : null;

    let isProSubscription = false;
    if (userId) {
      try {
        const [userRow] = await pgDb
          .select({
            isActive: users.isActive,
            subscriptionTier: users.subscriptionTier,
            proExpiresAt: users.proExpiresAt,
          })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);

        if (userRow && !userRow.isActive) {
          return NextResponse.json({ error: 'Account is deactivated.' }, { status: 403 });
        }

        if (
          !apiKeyAuth &&
          userRow &&
          userRow.subscriptionTier === 'pro' &&
          (!userRow.proExpiresAt || userRow.proExpiresAt.getTime() > Date.now())
        ) {
          isProSubscription = true;
        }
      } catch {
        // Non-blocking lookup fallback
      }
    }

    const startTime = Date.now();
    // Validate x-vercel-ip-country strictly against ISO 3166-1 alpha-2 to prevent system prompt injection (VLM-4-03)
    const rawCountry = request.headers.get('x-vercel-ip-country')?.trim().toUpperCase() || '';
    const regionHint = /^[A-Z]{2}$/.test(rawCountry) && rawCountry !== 'XX' ? `Country code ${rawCountry}` : null;

    // Only allow multi-turn assistant history for authenticated or API-key sessions, and strip any
    // assistant turn that does not match a persisted server-owned VeraLM response for this user.
    let safeHistory: ChatTurn[] = [];
    if (userId && sanitizedHistory.length > 0) {
      const hasAssistantTurn = sanitizedHistory.some((m) => m.role === 'assistant');
      if (!hasAssistantTurn) {
        safeHistory = sanitizedHistory;
      } else {
        try {
          const savedQueries = await pgDb
            .select({ responseText: searchQueries.responseText })
            .from(searchQueries)
            .where(eq(searchQueries.userId, userId))
            .orderBy(desc(searchQueries.createdAt))
            .limit(50);

          const verifiedAssistantOutputs = new Set<string>();
          for (const row of savedQueries) {
            if (row.responseText) verifiedAssistantOutputs.add(row.responseText.trim().slice(0, 2000));
          }
          safeHistory = sanitizedHistory.filter(
            (m) => m.role === 'user' || verifiedAssistantOutputs.has(m.content)
          );
        } catch {
          // On DB error, drop untrusted assistant turns and preserve only user turns
          safeHistory = sanitizedHistory.filter((m) => m.role === 'user');
        }
      }
    }

    // 1. Check semantic/exact query_cache for single-turn queries (bounded so slow DB never blocks streaming)
    if (safeHistory.length === 0) {
      const cached = await withTimeBudget(
        lookupQueryCache(cleanQuery, categorySlug, deepMode, regionHint),
        null,
        1_800
      );
      if (cached) {
        const latencyMs = Date.now() - startTime;
        const citations = cached.vaultRows.map((r, i) => mapCitation(r, i, effectiveSessionId, allowCitationToken));
        const articlesUsed = cached.vaultRows.map((r) => mapArticle(r, effectiveSessionId, allowCitationToken));
        const queryId = await recordSearchAttribution({
          sessionId: effectiveSessionId,
          userId,
          cleanQuery,
          answer: cached.answer,
          latencyMs,
          modelUsed: cached.modelUsed,
          aiSource: 'cache',
          wasCached: true,
          subscriptionQuery: isProSubscription,
          vaultResults: cached.vaultRows,
        });

        const feedbackToken = queryId ? createFeedbackToken(queryId, effectiveSessionId) : undefined;

        if (wantStream) {
          const streamBody = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encodeSseEvent('status', { step: 'cache_hit', label: 'Retrieved verified cached answer' })
              );
              controller.enqueue(
                encodeSseEvent('sources', {
                  citations,
                  articles_used: articlesUsed,
                  vault_source: cached.vaultSource,
                })
              );
              controller.enqueue(encodeSseEvent('delta', { text: cached.answer }));
              controller.enqueue(
                encodeSseEvent('done', {
                  query_id: queryId,
                  feedback_token: feedbackToken,
                  answer: cached.answer,
                  citations,
                  articles_used: articlesUsed,
                  latency_ms: latencyMs,
                  was_cached: true,
                  vault_source: cached.vaultSource,
                })
              );
              controller.close();
            },
          });
          return new Response(streamBody, {
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              ...(sessionCookieHeader ? { 'Set-Cookie': sessionCookieHeader } : {}),
              ...(apiKeyAuth ? apiKeyAuth.headers : {}),
            },
          });
        }

        const cachedPayload: SearchApiResponse = {
          ...(queryId ? { query_id: queryId, feedback_token: feedbackToken } : {}),
          answer: cached.answer,
          citations,
          articles_used: articlesUsed,
          latency_ms: latencyMs,
          was_cached: true,
          vault_source: cached.vaultSource,
        };
        return NextResponse.json(cachedPayload, {
          headers: {
            ...(sessionCookieHeader ? { 'Set-Cookie': sessionCookieHeader } : {}),
            ...(apiKeyAuth ? apiKeyAuth.headers : {}),
          },
        });
      }
    }

    // 2. Streaming SSE path
    if (wantStream) {
      let closed = false;
      const streamAbortController = new AbortController();
      const onRequestAbort = () => streamAbortController.abort();
      if (request.signal.aborted) {
        streamAbortController.abort();
      } else {
        request.signal.addEventListener('abort', onRequestAbort, { once: true });
      }
      const streamBody = new ReadableStream({
        cancel() {
          closed = true;
          streamAbortController.abort();
        },
        async start(controller) {
          const safeEnqueue = (event: string, data: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(encodeSseEvent(event, data));
            } catch {
              closed = true;
            }
          };
          const safeClose = () => {
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          };

          try {
            safeEnqueue('status', {
              step: 'searching',
              label: deepMode
                ? 'Synthesizing deeply across the verified Human Brain...'
                : 'Consulting verified Human Brain...',
            });

            const isMeta = isConversationalOrMetaQuery(cleanQuery);
            const searchQuery = isMeta
              ? cleanQuery
              : safeHistory.length > 0
                ? await rewriteFollowUpQuery(cleanQuery, safeHistory, streamAbortController.signal)
                : cleanQuery;

            const { vaultResults, vaultSource } = isMeta
              ? { vaultResults: [], vaultSource: 'none' as const }
              : await searchKnowledgeBase(searchQuery, {
                categorySlug,
                deepMode,
              });

            safeEnqueue('status', {
              step: 'synthesizing',
              label:
                vaultResults.length > 0
                  ? `Synthesizing answer from ${vaultResults.length} verified source${vaultResults.length === 1 ? '' : 's'}...`
                  : 'Generating response...',
            });

            let finalAnswer = '';
            let finalModel: string | undefined;
            let finalAiSource = 'gemini';
            let streamTruncated = false;

            for await (const chunk of synthesizeSearchAnswerStream(cleanQuery, vaultResults, {
              history: safeHistory,
              regionHint,
              deepMode,
              signal: streamAbortController.signal,
            })) {
              if (closed || streamAbortController.signal.aborted) {
                streamTruncated = true;
                break;
              }
              if (chunk.type === 'delta') {
                safeEnqueue('delta', { text: chunk.text });
              } else {
                finalAnswer = chunk.answer;
                finalModel = chunk.modelUsed;
                finalAiSource = chunk.source;
                streamTruncated = Boolean(chunk.truncated);
              }
            }

            // Never record attribution or cache entries for client-aborted or empty streams (VLM-4-03)
            if (closed || request.signal.aborted || !finalAnswer.trim()) {
              return;
            }

            // Keep only sources actually cited in the answer (prevents showing irrelevant sources)
            const filtered = filterAndRenumberCitedSources(finalAnswer, vaultResults);
            finalAnswer = filtered.answer;
            const citedRows = streamTruncated ? [] : filtered.rows;
            const citations = citedRows.map((r, i) => mapCitation(r, i, effectiveSessionId, allowCitationToken));
            const articlesUsed = citedRows.map((r) => mapArticle(r, effectiveSessionId, allowCitationToken));

            safeEnqueue('sources', {
              citations,
              articles_used: articlesUsed,
              vault_source: citedRows.length > 0 ? vaultSource : 'none',
            });

            const latencyMs = Date.now() - startTime;
            const queryId = streamTruncated
              ? undefined
              : await withTimeBudget(
                  recordSearchAttribution({
                    sessionId: effectiveSessionId,
                    userId,
                    cleanQuery,
                    answer: finalAnswer,
                    latencyMs,
                    modelUsed: finalModel,
                    aiSource: finalAiSource,
                    wasCached: false,
                    subscriptionQuery: isProSubscription,
                    vaultResults: citedRows,
                  }),
                  undefined,
                  3_500
                );

            if (!streamTruncated && safeHistory.length === 0 && finalAiSource === 'gemini' && citedRows.length > 0) {
              await withTimeBudget(
                storeQueryCache(cleanQuery, categorySlug, deepMode, {
                  answer: finalAnswer,
                  vaultRows: citedRows,
                  vaultSource,
                  modelUsed: finalModel,
                }, regionHint),
                undefined,
                2_000
              );
            }

            const feedbackToken = queryId ? createFeedbackToken(queryId, effectiveSessionId) : undefined;
            safeEnqueue('done', {
              query_id: queryId,
              feedback_token: feedbackToken,
              answer: finalAnswer,
              citations,
              articles_used: articlesUsed,
              latency_ms: latencyMs,
              was_cached: false,
              vault_source: citedRows.length > 0 ? vaultSource : 'none',
            });
          } catch (err) {
            if (!closed && !streamAbortController.signal.aborted) {
              console.error('[Search SSE] Stream failed:', err);
              safeEnqueue('error', {
                error: 'Streaming response interrupted. Please try again.',
              });
            }
          } finally {
            request.signal.removeEventListener('abort', onRequestAbort);
            safeClose();
          }
        },
      });

      return new Response(streamBody, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...(sessionCookieHeader ? { 'Set-Cookie': sessionCookieHeader } : {}),
          ...(apiKeyAuth ? apiKeyAuth.headers : {}),
        },
      });
    }

    // 3. Standard JSON path
    const isMeta = isConversationalOrMetaQuery(cleanQuery);
    const searchQuery = isMeta
      ? cleanQuery
      : safeHistory.length > 0
        ? await rewriteFollowUpQuery(cleanQuery, safeHistory, request.signal)
        : cleanQuery;

    const { vaultResults, vaultSource } = isMeta
      ? { vaultResults: [], vaultSource: 'none' as const }
      : await searchKnowledgeBase(searchQuery, {
        categorySlug,
        deepMode,
      });

    const synthesized = await synthesizeSearchAnswer(
      cleanQuery,
      vaultResults,
      { history: safeHistory, regionHint, deepMode, signal: request.signal }
    );
    const filtered = filterAndRenumberCitedSources(synthesized.answer, vaultResults);
    const answer = filtered.answer;
    const responseTruncated = Boolean(synthesized.truncated) || request.signal.aborted;
    const citedRows = responseTruncated ? [] : filtered.rows;
    const { aiSource, modelUsed } = synthesized;

    const latencyMs = Date.now() - startTime;
    const queryId =
      responseTruncated || aiSource === 'fallback'
        ? undefined
        : await recordSearchAttribution({
            sessionId: effectiveSessionId,
            userId,
            cleanQuery,
            answer,
            latencyMs,
            modelUsed,
            aiSource,
            wasCached: false,
            subscriptionQuery: isProSubscription,
            vaultResults: citedRows,
          });

    if (!responseTruncated && safeHistory.length === 0 && aiSource === 'gemini' && citedRows.length > 0) {
      await storeQueryCache(cleanQuery, categorySlug, deepMode, {
        answer,
        vaultRows: citedRows,
        vaultSource,
        modelUsed,
      }, regionHint);
    }

    const feedbackToken = queryId ? createFeedbackToken(queryId, effectiveSessionId) : undefined;
    const payload: SearchApiResponse = {
      ...(queryId ? { query_id: queryId, feedback_token: feedbackToken } : {}),
      answer,
      citations: citedRows.map((r, i) => mapCitation(r, i, effectiveSessionId, allowCitationToken)),
      articles_used: citedRows.map((r) => mapArticle(r, effectiveSessionId, allowCitationToken)),
      latency_ms: latencyMs,
      was_cached: false,
      vault_source: citedRows.length > 0 ? vaultSource : 'none',
    };

    return NextResponse.json(payload, {
      headers: {
        ...(sessionCookieHeader ? { 'Set-Cookie': sessionCookieHeader } : {}),
        ...(apiKeyAuth ? apiKeyAuth.headers : {}),
      },
    });
  } catch (error) {
    console.error('[Search API] Unhandled error:', error);
    return NextResponse.json({ error: 'Failed to generate answer' }, { status: 500 });
  }
}
