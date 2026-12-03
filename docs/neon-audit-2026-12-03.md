# VeraLM Full-Stack Audit Report (Gemini / Neon)

**Date:** December 3, 2026  
**Source:** External code audit of `veralm-code-audit.zip`  
**Note on Snapshot Coverage:** `supabase/migrations/*.sql`, `next.config.*`, `middleware.ts`, `package-lock.json`, `.env.example`, `vercel.json`, `.github/workflows/*`, and live services were not included in the uploaded snapshot, so those areas were flagged as unverified by the external auditor.

---

## P0 — Critical Launch Blockers

### P0-1. Database RLS & `public.users` Privilege Escalation Unverified (Missing Migrations in Snapshot)
- **Category:** Database Integrity & Authorization
- **Evidence:** `src/lib/admin/auth.ts` (`requireAdmin`, `requireFinanceAdmin`) and `src/lib/api-key-auth.ts` trust `users.role`, `users.subscription_tier`, `users.pro_expires_at`, and `users.api_credit_balance_cents`, while `supabase/migrations/*.sql` was absent from the uploaded zip.
- **Remediation:** Verify all migrations (including `015_security_and_billing_hardening.sql`) and run automated tests attempting direct PostgREST `UPDATE`s as a standard `authenticated` JWT user to confirm `42501` denial.

### P0-2. API Key Metering Race Condition (TOCTOU) & Pre-Validation Billing
- **Category:** Rate-Limit Bypass / API Credits
- **Evidence:** `src/lib/api-key-auth.ts` (`authenticateAndMeterApiKey`), `src/app/api/v1/ground/route.ts`, `src/app/api/mcp/route.ts`, `src/app/api/search/route.ts`.
- **Issues:**
  - `SELECT` + JS quota check + unconditional `.set({ requestsUsed, hourlyRequestsUsed })` allows concurrent bursts to bypass hourly (`3`/`10`/`120`) and monthly (`500`/`1,000`) limits.
  - Wallet deduction, ledger insertion (with `.catch(() => null)`), and key counter update run as 3 separate non-transactional queries.
  - Callers invoke `authenticateAndMeterApiKey` before validating request inputs, charging `$0.01` and burning quota on invalid `400` requests.
- **Remediation:** Validate input before metering; move quota increment, wallet deduction, and ledger insert into one atomic DB transaction (`UPDATE ... WHERE ... RETURNING`).

### P0-3. Stripe API Credit Top-Up Refunds & Disputes Fail Silently
- **Category:** Payment & Dispute Reconciliation
- **Evidence:** `src/app/api/developers/topup/route.ts`, `src/app/api/webhooks/stripe/route.ts`.
- **Issues:**
  - `mode: 'payment'` top-up sessions do not force `customer_creation: 'always'` and do not persist `users.stripeCustomerId`, while `charge.refunded` / `charge.dispute.created` looks up users solely by `users.stripeCustomerId`.
  - Trusts `metadata.amountCents` instead of `obj.amount_total` and does not verify `obj.currency === 'usd'`.
  - Keying refunds by `chargeId` ignores second partial refunds on the same charge, while `refund` + `dispute` on the same charge risk double deduction.
  - Clamps wallet balance at `0` (`GREATEST(0, ...)`) without suspending keys/accounts or recording unrecovered debt.
- **Remediation:** Force `customer_creation: 'always'`, store `paymentIntentId` on top-up transactions, look up by `payment_intent_id`, validate `amount_total` & `currency`, key reversals by individual `re_*` / `dp_*` IDs, and suspend keys on negative chargeback balances.

### P0-4. Polar Webhook Untrusted Metadata, Retry Misordering, Dropped Events & Partial Refunds
- **Category:** Payment & Subscription Integrity
- **Evidence:** `src/app/api/webhooks/polar/route.ts`, `src/app/api/developers/topup/route.ts`.
- **Issues:**
  - `order.paid` / `order.created` uses `Number(metadata.amountCents || data.amount || ...)` instead of strictly verified settled `data.amount` in `usd`.
  - Uses HTTP `webhook-timestamp` header (retry delivery time) for out-of-order protection rather than payload event timestamps.
  - Missing `subscription.canceled` handler and ignores `past_due` in `subscription.updated`.
  - `order.refunded` always deducts full `origTx.amountCents` instead of `data.refunded_amount` delta, blocking subsequent partial refunds.
  - Neither Polar nor Stripe webhook verifies `users.providerSubscriptionId === incomingSubscriptionId` before downgrading a user.
- **Remediation:** Credit only settled `data.amount` in `usd`; order events by payload `modified_at`/`created_at` (or live API fetch); handle `subscription.canceled` and `past_due`; scope downgrades to matching `providerSubscriptionId`; handle incremental `refunded_amount` deltas.

---

## P1 — High-Severity Findings

### P1-1. Editorial `admin` Can Suspend `superadmin` Accounts (BFLA)
- **Evidence:** `src/app/api/admin/creators/route.ts` (`PATCH`).
- **Issue:** `requireAdmin` allows `'admin'` and updates `users.is_active = false` without checking target user's `role`.
- **Remediation:** Prevent non-`superadmin` actors from modifying `admin` or `superadmin` accounts.

### P1-2. Unauthenticated `POST /api/creators/apply` Account Squatting & Enumeration
- **Evidence:** `src/app/api/creators/apply/route.ts`.
- **Issue:** Immediately creates `auth.users` (`email_confirm: false`) + `users` + `creator_profiles` for arbitrary emails without CAPTCHA/email verification, returns `409` for existing emails (enumeration), and leaves applicants without a password/invite email.
- **Remediation:** Require authenticated session or email-verified `creator_applications` table + `inviteUserByEmail` + uniform responses.

### P1-3. Partial Embedding Failure Destroys Article Index + Model Mismatch
- **Evidence:** `src/lib/ai.ts` (`processArticleEmbeddings`), `src/lib/services/search.ts`, `src/db/schema.ts`, `src/app/api/articles/route.ts`, `src/app/api/articles/[id]/lifecycle/route.ts`.
- **Issues:**
  - `if (!embedding) continue;` deletes complete prior embeddings and replaces them with partial chunks on Gemini rate limits/timeouts.
  - `densePromise` never filters `AND ae.embedding_model = 'gemini-embedding-001'`, risking cosine distance collisions with `text-embedding-3-small`.
  - `POST /api/articles` and `lifecycle/route.ts` call `processArticleEmbeddings` without full `meta` and duplicate work with Inngest `article/approved`.
- **Remediation:** Fail atomically if any chunk embedding fails; filter `embedding_model = 'gemini-embedding-001'`; standardize metadata and avoid duplicate concurrent indexing.

### P1-4. AI Content Auditor 94% Blindspot on Long Articles
- **Evidence:** `src/lib/ai-detector.ts` (`buildStratifiedAuditSample`), `src/lib/validation/schemas.ts`.
- **Issue:** Submissions up to `200,000` chars can be auto-approved while only `12,000` chars are audited by Gemini; `generateContent` lacks a timeout and XML escaping only escapes closing tags.
- **Remediation:** Route articles `> 12,000` chars to human review (or audit all chunks), add strict timeouts, and scan all chunks for prompt-injection/policy violations.

### P1-5. Client-Forged History Injection, Unescaped XML, No Upstream Timeouts & Stream Truncation
- **Evidence:** `src/app/api/search/route.ts`, `src/lib/ai-providers.ts`, `src/lib/services/search.ts`, `src/lib/rag-utils.ts`.
- **Issues:**
  - Unauthenticated `/api/search` accepts arbitrary `role: 'assistant'` history turns (`16k` chars) for multi-turn jailbreaks and cache bypass.
  - `rewriteFollowUpQuery` injects unescaped delimiters; `escapeSourceTag` only escapes closing `</verified_source>`.
  - `generateChatAnswer` / `generateChatAnswerStream` have no `AbortSignal.timeout`, ignore client `request.signal`, and retry up to `totalKeys * 4` sequentially.
  - Interrupted Gemini streams emit `done` and get cached for 24h and credited for royalties; raw `[n]` markers stream before filtering.
  - `INSUFFICIENT_SOURCES_RE` can strip valid `[1]` citations if an answer includes a partial-coverage caveat (e.g., *"pricing is not mentioned"*).
  - `generateEmbedding` passes `?key=...` in URL query string instead of `x-goog-api-key` header.
- **Remediation:** Load history server-side for signed-in users (restrict anonymous history/`deep_mode`); add timeouts, abort signals, and circuit breaking; flag `truncated: true` on stream errors and skip caching/attribution; move Gemini key to header; refine `INSUFFICIENT_SOURCES_RE` to avoid false-positive stripping.

### P1-6. Monthly Revenue Settlement Excludes Withdrawn Articles, Races & Disconnects Sub/API Revenue
- **Evidence:** `src/inngest/revenue-sync.ts`, `src/lib/revenue/calculator.ts`, `src/app/api/admin/revenue/route.ts`.
- **Issues:**
  - Filters `articles.status = 'approved'`, excluding articles that earned citations before withdrawal.
  - Non-atomic `check-period-status` + upsert lacks `WHERE status = 'open'` / Inngest `concurrency: { limit: 1 }`.
  - Polar/Stripe subscriptions and API wallet/key usage never populate `platform_revenue.subscription_revenue` or `enterprise_revenue`.
  - Uses raw `count(*)` instead of `SUM(contribution_weight)`, leaves `total_contribution_weight` at `0`, never populates `article_usage_events.attributed_revenue`, and uses floating-point rounding.
- **Remediation:** Include all articles with `article_usage_events` in `revenue_period`; lock period atomically; use BigInt micro-cents with remainder allocation; sum `contribution_weight`; auto-ledger subscription/API revenue.

### P1-7. Payout Execution Partial-Claim Stranding, Idempotency Collision & Mutable Batch Destinations
- **Evidence:** `src/lib/revenue/payouts.ts`, `src/app/api/admin/revenue/route.ts`.
- **Issues:**
  - Partial claim failure (`claimed.length !== earningIds.length`) leaves rows stuck in `pending_payout`.
  - Stripe idempotency key `.join('_').slice(0, 60)` truncates after ~1.6 UUIDs, colliding on 3+ rolled-over periods.
  - Post-transfer DB transaction failure leaves Stripe transfer paid without updating DB; transfer failure promotes `below_threshold` rows to `confirmed`.
  - `executeCreatorPayouts` never enforces W-9/W-8BEN tax info (`taxCountry`/`taxId`).
  - `GET ?pending_batch=1` joins live `creator_payout_methods` instead of snapshots, and `mark_batch_settled` can settle Stripe-queued rows.
- **Remediation:** Wrap claims in per-creator transactions; use `SHA-256` of full sorted IDs for Stripe idempotency; enforce tax compliance; persist immutable `payout_batches`/`payout_items` snapshots.

### P1-8. Privacy, Consent, Data Lifecycle & Legal Agreement Contradictions
- **Evidence:** `src/app/privacy/page.tsx`, `src/components/cookie-consent.tsx`, `src/app/api/conversations/route.ts`, `src/lib/licensing.ts`, `src/lib/legal/*`, `src/app/api/creators/tax-info/route.ts`, `src/app/api/creators/payout-methods/route.ts`, `src/scripts/scraper/perplexity-discover.py`.
- **Issues:**
  - No account deletion / DSAR export endpoints or retention cron; missing `ON DELETE` rules block user deletion.
  - `DELETE /api/conversations?all=1` returns `400` instead of clearing conversations.
  - Cookie banner lacks withdrawal UI, bundles AdSense with Analytics, ignores GPC, and Sentry initializes unconditionally without consent/PII scrubbing; `privacy/page.tsx` omits several sub-processors.
  - Four conflicting licensing texts/terms across `src/lib/licensing.ts`, `src/lib/legal/agreement.ts`, `src/lib/legal/licensing.ts`, `apply/route.ts`, `apply/page.tsx`, `creators/articles/[id]/page.tsx`; `/register` users publish with `licensing_agreement_id = NULL`.
  - Plaintext `tax_id` storage and unmasked payout identifiers returned by `GET /api/creators/payout-methods`.
  - `perplexity-discover.py` contradicts anti-scraping and human-verified representations.
- **Remediation:** Add account deletion/export and `?all=1` conversation clearing; add granular Consent Preferences modal + GPC + Sentry `beforeSend`; unify one canonical licensing agreement and enforce acceptance before publishing; encrypt `tax_id` and mask payout IDs server-side; remove `perplexity-discover.py`.

### P1-9. Infrastructure, Cryptography, Rate-Limiting & Monitoring Weaknesses
- **Evidence:** `src/db/client.ts`, `src/lib/supabase.ts`, `src/lib/citation-token.ts`, `src/lib/rate-limit.ts`, `src/app/api/**`, `src/inngest/**`.
- **Issues:**
  - Missing `next.config.*` / `middleware.ts` in snapshot; `db/client.ts` falls back to `rejectUnauthorized: false` without `DATABASE_CA_CERT` and has a malformed fallback URL.
  - Hardcoded production Supabase URL/key in `supabase.ts` and hardcoded Sentry DSNs.
  - `citation-token.ts` reuses `SUPABASE_SERVICE_ROLE_KEY` or ephemeral `randomBytes(32)` if `CITATION_SECRET` is unset.
  - `extractClientIp` reads leftmost `x-forwarded-for`; Redis rate-limiter falls back to memory without `failClosedOnRedisError`.
  - API 500s never call `Sentry.captureException`; Inngest jobs lack `retries`/`concurrency`/`onFailure`; SSE catch leaks `err.message`.
- **Remediation:** Fail fast on missing required env vars; configure Supavisor pooling + CA TLS; fix `extractClientIp`; wire Sentry and `/api/health`; add Inngest `onFailure` & `retries`.

---

## P2 — Medium-Severity & Integrity Findings

1. **CSV Formula Injection** in `src/app/admin/creators/page.tsx` and `src/app/admin/revenue/page.tsx`.
2. **Hardcoded `DEMO_ARTICLES`** served in production in `src/app/articles/[slug]/page.tsx`.
3. **Article Expiration & Withdrawn Content Leaks:** `expires_at` unchecked; `/share/[slug]` serves withdrawn excerpts; `/api/articles/[id]/rating` & `GET /api/categories` omit `licensing_status = 'active'`.
4. **Cross-Region Cache Poisoning:** `buildCacheKey` omits `regionHint`.
5. **Shareable 24h Citation Tokens & 7-Day Session Cookies:** `verifyCitationToken` doesn't bind `sid` to viewer; `veralm_*_uid` cookies outlive JWT revocation.
6. **Lifecycle Race Conditions & Counter Drift:** `update_published` lacks optimistic version check; `publish_draft` increments without checking affected rows; reversals never decrement `total_articles_approved`.
7. **Missing DB Indexes & Check Constraints** + N+1 loops in `revenue-sync.ts`, `payouts.ts`, `attribution.ts`, `conversations/route.ts`.
8. **Orphaned Support Queue** (`contact_submissions` has no admin view/alert/retry).
9. **Public Storage Bucket & Missing EXIF Stripping** in `src/app/api/creators/upload/route.ts`.
10. **Non-Functional Profile Fields & Duplicate Pro Checkout Window:** `verifiedDomain`/`verificationBadges` UI inputs ignored on PATCH; `pro/checkout` doesn't block `trialing` or concurrent requests.
11. **Package Mismatches & Unused Deps:** `eslint-config-next` (`^16.4.6`) / `eslint` (`^10.15.0`) vs `next` (`^15.5.29`), unused `openai`, outdated `@supabase/cli`.
12. **Stale Tests:** `tests/core.test.ts:209` swaps `limit` and `k` in `fuseHybridResultsRRF`; `tests/e2e/veralm_audit.py` uses outdated `/api/search/feedback` & `/api/share` schemas and local paths.

## Informational
- Missing rate limits on `conversations`, `payout-methods`, `pro/portal`, `articles` POST, `profile` PATCH consistency.
- `search_queries` never populates `prompt_tokens` / `response_tokens`.
- `/pro` checkout CTA lacks adjacent auto-renewal & tax/VAT disclosures.
