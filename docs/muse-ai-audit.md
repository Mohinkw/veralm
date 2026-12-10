# VeraLM — Muse AI Pre-Launch Audit: Bugs & Fixes

**Auditor:** Muse Ember (Copilot SDK) · **Date:** 2026-12-10 · **Repo:** `Mohinkw/veralm` @ `db1e822` (main) + session changes (see §0)
**Mode:** Full one-pass audit per user override of the attached read-only spec. Live read-only DB checks performed. No production data mutated except the pre-existing enrichment loop (disclosed).

## 0. Disclosure & scope
- This session (before the audit) created `src/scripts/scraper/universal-ingestor.mjs`, updated `.env.local` DB password, installed `cheerio`/`turndown`, and started a detached enrichment loop (PID 190253, `data/logs/enrichment-loop.log`). Those are **session artifacts, not audited HEAD code** — flagged where relevant.
- Coverage: 156 `src/` files, 40 API routes, migrations 001–020 (sequential, no gaps), `src/lib`, `src/db`, `src/inngest`, tests (32 passing). Missing: `middleware.ts`, `supabase/config.toml`, `.github/workflows/*` → per spec §4 the verdict **cannot be GO**.

## Executive verdict: **CONDITIONAL NO-GO**
No Confirmed P0 found in code+live DB. Blockers are: (1) paywall content readable at row level via PostgREST (P1-Likely→P0 if exploited — see VLM-1-01), (2) missing security-critical files/config unverifiable, (3) excess table grants to anon/authenticated. Fix P1s + verify staging checklist (§Staging) before launch. This is not legal advice; licensing/tax/privacy items need counsel.

---

## Findings (P0/P1 first, then P2/P3)

### VLM-1-01 — Approved-article RLS exposes full `content` to anon/authenticated via PostgREST
- **Severity/Confidence:** P1 (→P0 if content is paywalled per-article) · Likely · **Domain 1** · Auth: None
- **Location:** `supabase/migrations/001_initial_schema.sql:495-497` — `CREATE POLICY "Public sees approved article metadata" ON articles FOR SELECT USING (status='approved')` (returns *all columns*, incl. `content`); live `pg_policies` confirms roles `{public}`.
- **Evidence:** Policy name says "metadata" but no column restriction; PostgREST returns full rows. Compensating checks: retrieval in `src/lib/services/search.ts:212-214` correctly filters `status='approved' AND licensing_status='active' AND freshness NOT IN (...)` server-side — but direct anon `GET /rest/v1/articles?status=eq.approved&select=content` bypasses the app entirely.
- **Impact:** Paywall/licensing bypass; full-text scraping of the vault without API keys/quotas.
- **Fix (doc only):** Split metadata vs content: revoke column `SELECT(content)` from anon/authenticated, or move content to a separate RLS-denied table joined only via service-role RPC; add `licensing_status='active'` to the policy. Regression: anon PostgREST select of `content` must 403/empty.

### VLM-1-02 — Excess table privileges granted to anon/authenticated (defense-in-depth failure)
- **Severity:** P1 · Confirmed (live `information_schema.role_table_grants`) · **Domain 1** · Auth: None/User
- **Evidence:** `article_embeddings` + `creator_earnings`: anon/authenticated hold `INSERT,SELECT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES`; `creator_earnings` SELECT policy is `{public}` (`Users see own earnings`). RLS currently saves embeddings (`USING(false)`) and earnings (owner-scoped), but `TRUNCATE`/`TRIGGER` grants are never needed by clients.
- **Fix:** `REVOKE ALL ... FROM anon,authenticated` then grant only required `SELECT` (+ column-level where needed) per migration 009 pattern; make earnings policy `authenticated`-only. Regression: anon `DELETE/TRUNCATE` must fail.

### VLM-2-01 — No `middleware.ts`: no edge auth, headers-enforcement, or route protection layer
- **Severity:** P1 · Confirmed (file absent) · **Domain 2/8** · Auth: None
- **Evidence:** Root + `src/` have no middleware; protection relies entirely on per-route helpers (`src/lib/auth/request.ts`, `src/lib/admin/auth.ts:requireAdmin` — which itself is sound: Bearer verify + `isActive` + role allowlist + IP rate-limit).
- **Impact:** Any new route forgetting its auth helper ships unprotected; no global suspended-account/redirect-allowlist enforcement.
- **Fix:** Add middleware for matcher-scoped session refresh + deny-by-default on `/admin/*`, `/creators/*` (pages) while keeping API helpers as primary control. Verify auth-callback redirect allowlist (Domain 10).

### VLM-3-01 — Webhook idempotency is correct; watch fallback event-ID collision risk
- **Severity:** P2 · Confirmed OK + residual risk · **Domain 3**
- **Verified OK:** Raw-body HMAC + `timingSafeEqual` (`src/lib/stripe-webhook.ts:36-47`, `polar-webhook.ts:34-50`), timestamp tolerance inside verifiers, transactional claim into `processed_webhook_events` with `onConflictDoNothing` (`stripe/route.ts:262`, `polar/route.ts:198`), wallet idempotency keys (`stripe:299-345`, `polar:326-361`).
- **Residual:** Fallback `eventId = type:payloadHash.slice(0,24)` when provider ID missing — two distinct legit events with same prefix-hash beyond 24 hex chars would collide-dedupe (very low probability). Prefer capturing provider IDs + alerting on missing IDs.
- **Fix:** Log/alert on fallback path; extend hash slice. Regression: replay same signed payload twice → second is duplicate no-op (staging test).

### VLM-3-02 — Payout claim atomicity verified; reconciliation remains External-Config
- **Severity:** P3 · Confirmed OK (code) · **Domain 3**
- **Evidence:** `src/lib/revenue/payouts.ts:280-313` atomic claim transaction (all-or-nothing, concurrent-run safe), below-threshold rollover (`:220`), paid-transition transaction (`:389`); `revenue-sync.ts` resets `attributed_revenue` for idempotent reruns and skips closed/audited periods (`:60-61,:103-110`).
- **Unverified (External Config):** Stripe Connect onboarding/KYC, Polar/Stripe balance reconciliation, GA4 totals vs ledger — requires dashboard/sandbox checks (§Staging).

### VLM-4-01 — RAG retrieval authorization is sound; prompt-injection escaping present but incomplete by design
- **Severity:** P2 · Confirmed OK + residual · **Domain 4**
- **Verified OK:** Server-side filters (`search.ts:212-214,279-281,404-406`), stale-cache eviction (`:424` DELETE on failed re-validation), freshness lifecycle migration 003, XML source-tag escaping (`escapeSourceTag :487-524`), abort/timeout propagation + `maxOutputTokens` cap 2000 (`ai-providers.ts:186,111-121`), truncated-response handling (`:229`).
- **Residual:** Escaping mitigates delimiter breakout but a malicious creator article can still attempt *semantic* injection inside its chunk (model may follow embedded instructions). Royalty attribution on aborted streams: `truncated` flag exists — verify attribution/cache-write is skipped when `signal.aborted` (code path `:199-229` suggests retry-break; staging test required).
- **Fix:** Explicit `if (aborted) return` before `insert into query_cache`/usage events (`search.ts:462`); add injection canary tests.

### VLM-5-01 — Licensing gate verified on publish paths
- **Severity:** P3 · Confirmed OK · **Domain 5**
- **Evidence:** `currentAgreementId` enforced in `src/app/api/articles/route.ts:88` and lifecycle publish (`[id]/lifecycle/route.ts:118-151`); provenance columns (`original_publisher/url`, `provenance_role`) added migration 015. **Legal-consistency claims** (48h withdrawal, non-exclusive wording across `/licensing`, `/terms`, `/privacy`, `/llms.txt`) → **flag for counsel**, not verified as legal conclusions.

### VLM-6-01 — GDPR delete/export strong; consent/GPC implemented
- **Severity:** P3 · Confirmed OK (code) · **Domain 6**
- **Evidence:** `account/delete/route.ts` (224 lines): fail-closed rate-limit, Stripe+Polar cancel-first (aborts on failure `:58-97`), single-transaction PII scrub + article withdrawal + Auth deletion (`:107-118`), idempotent retry handling. GPC honored in `cookie-consent.tsx:19-20,51-52`, `third-party-scripts.tsx:17-20`, `instrumentation-client.ts:20-21` (Sentry suppressed under GPC).
- **Unverified (Runtime):** deletion sequencing against live Auth/Stripe/Polar; export completeness vs all stores (`creator_applications`, `contact_submissions`, `shared_answers`, Sentry) — staging test required.

### VLM-7-01 — XSS posture good; CSP uses `'unsafe-inline'` for scripts
- **Severity:** P2 · Confirmed · **Domain 7**
- **Verified OK:** JSON-LD via `safeJsonLd` (`<`→`\u003c`, `utils.ts:88-90`) in all 4 `dangerouslySetInnerHTML` sinks; Markdown href/src through `sanitizeHttpUrl` (`markdown-renderer.tsx:236,250`); HSTS/XFO/COOP/nosniff/Referrer + CSP in `next.config.mjs:43-76`.
- **Risk:** `script-src 'self' 'unsafe-inline' …` (prod drops `unsafe-eval` — good) still permits inline-script injection if any HTML sink regresses; `img-src https:` is broad.
- **Fix:** Move to nonce-based CSP; tighten `img-src`. Regression: stored-XSS payload in article title/markdown must render inert (existing tests cover URL schemes — extend to JSON-LD).

### VLM-8-01 — No committed secrets in `src/`; `.env.local` holds live secrets (ensure never committed)
- **Severity:** P2 (operational) · Confirmed · **Domain 8**
- **Evidence:** `git ls-files` shows only `.env.example` tracked; grep for `sb_secret|sk-proj|AQ.` literals in `src/` = none. `.env.local` (untracked) contains live Supabase service-role, Gemini/OpenAI/Polar keys — correct handling, but note the DB password was rotated in-session; **rotate any secret ever pasted into chat**, and add `gitleaks`/`git-secrets` CI (workflows currently **Missing** → CI/CD **Unverified (Missing File)**).
- **Fix:** Add CI secret-scan + dependency audit (`npm audit` evidence required; lockfile present); pin/verify install scripts (session saw `allowScripts` warnings — review esbuild/protobufjs install scripts).

### VLM-2-02 — Rate limiting: fail-open by default, fail-closed where opted-in (verify every expensive route opts in)
- **Severity:** P2 · Likely · **Domain 2**
- **Evidence:** `src/lib/rate-limit.ts:65-106` — Upstash REST, 2.5s timeout, rightmost-proxy-hop IP (`:15-16`, anti-spoof ✓); `failClosedOnRedisError` honored (`:101-106`) and used on account-delete/admin. **Audit each LLM/expensive route** (`chat`, `search`, `v1/ground`, `mcp`) for the flag + per-user caps; global LLM spend cap not evidenced in sampled code → **Unverified**.
- **Fix:** Default fail-closed for cost-incurring routes; add global daily LLM budget circuit-breaker.

### VLM-2-03 — Auth/API-key/wallet core verified sound
- **Severity:** — (Verified OK) · **Domain 2**
- **Evidence:** Suspended checks (`auth/request.ts:48-57,80-84,154-155`), no-reactivation on re-login (`:88`); API keys SHA-256 hashed + atomic quota/wallet transaction preventing TOCTOU (`api-key-auth.ts:65-88,180-275`); Zod strict schemas incl. URL sanitization (`validation/schemas.ts`, `utils.ts:70`); tax PII AES-256-GCM (`tax-info/route.ts:27-46`); uploads magic-byte + EXIF-strip, SVG excluded (`creators/upload/route.ts:51-109`).

### VLM-9/10 — Resilience & email/DNS
- **Unverified (External Config):** Redis/Stripe/Polar/LLM outage behavior beyond timeouts (`ai-providers.ts` aborts ✓), backups/PITR, Supabase Auth redirect allowlist/OTP expiry, SPF/DKIM/DMARC. Require dashboard evidence + staging outage drills. Sentry scrubbing: check `sentry.*.config.ts` for PII redaction (**Unverified (Runtime)**).

### Session-artifact note (not HEAD vulnerabilities)
- `.env.local` DB password rotated via chat — treat chat-exposed secrets as compromised; rotate Supabase DB + service-role + Gemini keys.
- `universal-ingestor.mjs` + enrichment loop write `licensed_curator` rows — exclude from production-image builds or gate behind env flag.

---

## Verification matrix (10 domains)
| Domain | Verified present | Gaps / Unverified |
| :--- | :--- | :--- |
| 1 DB/RLS | RLS on all 27 tables (live), dedupe policies, DEFINER locked to service_role | VLM-1-01 paywall rows, VLM-1-02 grants, `config.toml` missing |
| 2 Auth/API | Suspended/admin/API-key/wallet/tax/upload/Zod ✓ | No middleware, rate-limit opt-ins, LLM global cap |
| 3 Payments | Signatures, replay dedupe, atomic payouts ✓ | Reconciliation/Connect = External Config |
| 4 AI/RAG | Filters, escaping, aborts, cache eviction ✓ | Abort→attribution staging test |
| 5 Legal | Agreement gate on publish ✓ | Counsel review of claims/copy |
| 6 Privacy | Delete/export/GPC/consent ✓ (code) | Runtime deletion drill |
| 7 XSS/Tests | safeJsonLd, URL sanitize, 32/32 tests pass ✓ | CSP `unsafe-inline`, no E2E runner |
| 8 Secrets/CI | No committed secrets ✓ | Workflows missing, rotate chat-exposed keys |
| 9 Resilience | Timeouts, fail-closed options ✓ | Backups/alerting = External Config |
| 10 Email/DNS | — | **Unverified (External Config)** entirely |

## Staging verification plan (non-destructive, sandbox only)
1. Anon PostgREST: `GET /rest/v1/articles?select=content&status=eq.approved` → expect **no content column** after VLM-1-01 fix.
2. Anon/authenticated: `DELETE/TRUNCATE` on `article_embeddings`,`creator_earnings` → expect 403 after VLM-1-02.
3. Replay a signed Stripe+Polar webhook twice; forge bad signature; out-of-order refund/dispute → dedupe + correct HTTP codes.
4. Payout dry-run on sandbox Connect; revenue period rerun ×2 → identical ledgers.
5. RAG: withdraw an article → query must miss it within cache TTL; abort a stream mid-response → no usage event/cache row.
6. Redis down (block Upstash) → expensive routes 429/503 fail-closed; rate-limit burst test.
7. Playwright: GPC on → GA/PostHog/AdSense/Sentry create no requests; consent withdraw test.
8. GDPR export→diff stores; delete test account→verify scrub + article withdrawal + login impossible.
9. DNS: `dig TXT` SPF/DKIM/DMARC for `veralm.com`; Supabase Auth redirect allowlist screenshot.

## Pre-launch actions (recommendations only)
**Must fix:** VLM-1-01, VLM-1-02, VLM-2-01 (or documented compensating review). **Must verify:** staging plan 1–9, rotate chat-exposed secrets, add CI (tests+secret-scan+audit), supply `supabase/config.toml` review. **Should fix soon:** CSP nonces, fallback webhook-ID alerting, abort→attribution guard, E2E consent/GDPR tests. **Long-term:** middleware deny-by-default, global LLM budget breaker, PITR/restore drill, dependency pinning review.

---
*Evidence gathered 2026-12-10 from HEAD `db1e822` + live read-only Supabase checks. Re-audit after fixes; do not treat this report as pen-test coverage.*
