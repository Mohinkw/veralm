# VeraLM Pre-Launch Audit Report (2026-11-30)

**Launch recommendation:** **NOT READY FOR LAUNCH.**

No files, database records, settings, or deployments were changed during the audit.  
Findings below distinguish **live evidence**, **source-code defects**, and **isolated reproductions**. Production exploits, payments, emails, and account creation were not performed.

---

## Findings

1. **P0 — Users can change their own administrator role, subscription, and wallet balance.**  
   **Confirmed in the live database.** Authenticated users have write access to sensitive columns in their own account record. RLS restricts whose row they can update, but does not restrict which fields they can change. The administrator check trusts that editable role. Read-only permission planning also accepted these privileged updates.  
   **Fix:** Revoke direct writes to roles, subscriptions, credits, and suspension fields; make these server-controlled. Test protected-column writes with ordinary staging accounts, then review historical account and financial changes for abuse.

2. **P1 — Anonymous sharing can manufacture valid article-access tokens.**  
   The sharing endpoint accepts arbitrary answers and article references without requiring authentication. The shared-answer page signs access tokens for those references and labels the supplied answer “Verified.” This establishes neither genuine retrieval nor citation. *(Confirmed from source; exploitation was not attempted.)*  
   **Fix:** Share an existing, server-generated answer ID. Load its answer and citations server-side, check sharing permissions, and reject fabricated article references.

3. **P1 — “Identity Verified” does not reliably mean verification occurred.**  
   The live signup trigger automatically creates creator profiles with identity verification enabled. Creators can also submit their own “verified” domain and credential fields through the profile endpoint.  
   **Fix:** Default verification to false. Separate self-declared information from verified credentials, require documented evidence and privileged approval, and review existing automatically issued badges.

4. **P1 — The creator application conflicts with the live signup trigger.**  
   The application endpoint creates an authentication user, which triggers automatic public-account provisioning. It then attempts another account insertion, causing a duplicate-key failure. Its cleanup can leave public records behind because they lack an authentication-user foreign key. *(Confirmed from source and live trigger metadata; no application was submitted.)*  
   **Fix:** Use one idempotent provisioning mechanism, implement recoverable cleanup, and explicitly handle invitation or verification delivery. Test initial submission, retries, and partial failures.

5. **P1 — Content can be automatically approved when AI evaluation fails.**  
   The content auditor substitutes heuristic results and a default originality score of 85 when evaluation is unavailable. An isolated test containing fabricated words and an invalid reference was approved. When AI evaluation runs, it examines only the first 4,500 characters.  
   **Fix:** Send unavailable or incomplete evaluations to review. Evaluate the complete submitted version and record which checks actually succeeded. Do not present default scores as verified originality.

6. **P1 — Citation processing invents citations for unsupported answers.**  
   The citation filter appends `[1]` when it finds no recognized citation unless the answer matches a limited refusal expression. Isolated tests reproduced this for both the provider-outage response and an answer saying the vault lacked evidence. This can also create false royalty attribution.  
   **Fix:** Require explicit, validated citations. Error messages, abstentions, and unsupported answers must generate neither citations nor royalty events.

7. **P1 — Grounding API and MCP usage attribution fails against the live schema.**  
   The Grounding API and MCP endpoint insert a `relevance_score` column that does not exist in the live usage table. They catch the error and still return successful responses.  
   **Fix:** Centralize attribution in a transactional function using the actual schema, consistent revenue periods, and deduplication. Verify every successful eligible request produces the intended usage records and that failures trigger recovery or alerts.

8. **P1 — Royalty calculations contradict the published formula and can exceed available net revenue.**  
   The calculator allocates advertising separately from citation revenue and discards individual article losses before calculating the total. This differs from the published agreement.

   | Isolated synthetic test | Expected under published formula | Actual implementation |
   | :--- | :--- | :--- |
   | \$1,000 ads + \$1,000 subscriptions − \$100 costs; creator citation shares 10%/90% | \$171 / \$1,539 | \$855 / \$855 with the tested advertising/view split |
   | \$100 advertising revenue and \$100 costs, unevenly distributed across two articles | \$0 available royalty pool | \$89.10 creator royalties plus \$9.90 platform allocation |

   **Fix:** Agree on one contractual formula, implement it consistently, and enforce reconciliation: allocated money must not exceed available revenue after expenses.

9. **P1 — Monthly settlement uses lifetime citations and incomplete financial inputs.**  
   The settlement job uses cumulative citation counters, includes only currently approved articles represented in GA4 results, and can skip settlement entirely when GA4 data is unavailable. Subscription revenue requires manual entry; API revenue is not supplied to the calculation.  
   **Fix:** Calculate from dated, verified usage and reconciled monthly financial records. Include historical eligible contributions even if an article is subsequently withdrawn, and keep subscription settlement independent of advertising-data availability.

10. **P1 — Settlement retries can inflate totals and reopen paid earnings.**  
    The monthly settlement updates overwrite existing earnings statuses and increment lifetime totals again. A retry or repeated execution can therefore corrupt accounting, including previously paid periods.  
    **Fix:** Make finalized settlements immutable. Use transactional period closing, unique allocation identifiers, protected paid states, and explicit adjustment entries. Test repeated and partially failed runs.

11. **P1 — Below-threshold earnings do not accumulate into payable balances.**  
    The calculator evaluates the threshold per period, while the payout executor selects only confirmed periods. Two \$36 months remain unpaid even though the creator has accrued \$72.  
    **Fix:** Aggregate unpaid eligible earnings by creator and allocate each payout against an auditable ledger. Test \$36 + \$36 and \$49 + \$1 rollover cases.

12. **P1 — Duplicate payment webhooks can double wallet credits.**  
    Both the Polar handler and Stripe handler check for an existing payment, increase the balance, and insert the ledger entry in separate operations. Concurrent synthetic deliveries of one \$50 payment produced **\$100 credit with one ledger record** in both handlers.  
    **Fix:** Claim the payment identifier and credit the wallet atomically in one database transaction. Test concurrent delivery, retries, and interruption between operations.

13. **P1 — Subscription events can incorrectly restore or remove Pro access.**  
    The subscription handlers overwrite the account tier without durable subscription identity or event-order reconciliation. An old activation can arrive after cancellation; an old cancellation can affect a newer subscription.  
    **Fix:** Store provider subscription/customer/product identifiers and processed events. Derive access from current eligible subscriptions and reconcile against provider state. Test duplicate, delayed, and out-of-order events.

14. **P1 — Refunds and disputes do not reconcile wallet credits.**  
    The Stripe webhook handler and Polar webhook handler lack refund/dispute accounting paths. Refunded top-ups can retain their original credits.  
    **Fix:** Record adjustments linked to the original payment, handle already-spent credits, and reconcile provider balances. Test full/partial refunds and dispute outcomes in sandbox.

15. **P1 — Stripe payout setup does not match payout execution.**  
    The payout form requests a Stripe email, but the executor requires a connected-account identifier. Missing destinations/configuration can leave earnings stranded in `pending_payout`. Connected-account onboarding was not found.  
    **Fix:** Implement Stripe Connect onboarding and capability checks. Validate eligibility before claiming funds, keep verification server-controlled, and provide retry/reconciliation paths for failed attempts.

16. **P1 — Subscribers lack an in-app billing-management or cancellation path.**  
    The Pro page shows a disabled active-subscription button. No customer portal or cancellation workflow was found. Checkout also lacks sufficient server-side protection against unintended duplicate subscriptions.  
    **Fix:** Add authenticated billing-portal access, renewal/cancellation information, and idempotent checkout creation. Verify cancellation and access through the paid period in sandbox.

17. **P1 — The promised 48-hour withdrawal takes 30 days in code.**  
    The agreement promises removal from new retrieval/search within 48 hours. The withdrawal endpoint schedules withdrawal 30 days later.  
    **Fix:** Implement the published deadline, preferably removing eligibility immediately. Test retrieval, search, article access, caches, and indexes against the same withdrawal event.

18. **P1 — Cached answers can retain withdrawn, stale, or suspended sources.**  
    The cache lookup returns saved sources without checking their current eligibility. Withdrawal/freshness jobs do not invalidate them. *(Source-confirmed; no currently valid stale cache entry was observed.)*  
    **Fix:** Revalidate cached source eligibility and versions, invalidate on lifecycle changes, and bound expiry by scheduled withdrawal.

19. **P1 — Article edits can leave mixed or outdated embeddings.**  
    The editing flow changes published content before indexing completes. The indexer updates chunks individually, and delayed background jobs can index older event content.  
    **Fix:** Index immutable versions separately and activate only a complete index atomically. Reject stale jobs and test chunk failures and out-of-order execution.

20. **P1 — Analytics behavior conflicts with consent and privacy promises.**  
    Live browser traffic showed analytics requests without a consent choice. The analytics loader activates after interaction or a timer and does not enforce the policy’s Pro/Admin analytics exclusions.  
    **Fix:** Implement applicable consent controls, default-denied optional tracking, withdrawal of consent, and promised account exclusions. Have qualified counsel review the resulting jurisdiction-specific behavior.

21. **P1 — Marketing overstates the demonstrated AI and verification capabilities.**  
    The live homepage implementation claims “zero hallucinations” and training on verified creator publications. The implementation uses retrieval plus external inference, permits general-knowledge answers, and has the verification/citation defects above.  
    **Fix:** Describe the implemented retrieval system accurately, clearly label ungrounded answers and retrieval failures, and replace absolute accuracy claims with measured evaluation results.

22. **P1 — Public licensing statements contradict one another.**  
    The About page requires an exclusive AI-search license, while the agreement grants a non-exclusive license. The About page also says full articles are never rendered on public web pages, despite the article reader.  
    **Fix:** Establish one approved rights/access policy and align every marketing page, agreement, onboarding screen, and implementation with it. Obtain legal review.

23. **P2 — Free-versus-Pro article access is inconsistent with the pricing description.**  
    The article authorization grants full access to any signed-in member, while the pricing page describes free access as citation-gated and sells full-vault access as a Pro benefit.  
    **Fix:** Decide the intended entitlement model, then make server authorization, pricing, and licensing language agree. Test guest, free, Pro, expired, and suspended accounts.

24. **P2 — Manual payout records lack stable instructions and complete reconciliation.**  
    The admin payout query uses the creator’s current default destination rather than an immutable payout snapshot. Manual settlement lacks a required external payment reference and does not update lifetime totals consistently.  
    **Fix:** Snapshot approved destination, currency, amount, and method; require settlement evidence; use one transactional finalization routine across payment methods.

25. **P2 — Licensing acceptance does not identify the accepted document reliably.**  
    The acceptance code hashes a sentence containing the version and timestamp, rather than the agreement text.  
    **Fix:** Store immutable legal-document versions and hash the exact accepted content. Record acceptance identity/time separately and review historical evidence with counsel.

26. **P2 — Saving chat history can lose messages.**  
    The conversation endpoint deletes existing messages and reinserts them individually without a transaction. Failure or concurrent saves can leave incomplete or inconsistent histories.  
    **Fix:** Use transactional replacement or incremental message persistence, plus concurrency/version checks. Inject failures and overlapping saves in tests.

27. **P2 — Feedback ownership checks are optional.**  
    The feedback endpoint allows updates by query ID alone when the caller omits the session ID. Knowing another query’s ID can therefore permit feedback manipulation.  
    **Fix:** Require authenticated ownership or a signed query-scoped feedback token. Test cross-user and missing-proof requests.

28. **P2 — Imported material can be attributed to its uploader as its author.**  
    The importer places external documentation under one creator account, while retrieval uses that account’s name as the author without propagating original-publisher and license information.  
    **Fix:** Store original author/publisher, curator, canonical source, license, and adaptation separately. Carry that provenance into answers, citations, and royalty eligibility.

29. **P2 — Passage citations do not identify stable supporting passages.**  
    Citation URLs target `#passage-N`, but the article renderer defines only `passage-0`. Citations also omit immutable article versions.  
    **Fix:** Store versioned passage identifiers and render matching anchors. Verify later-passage links and citations retained after article edits.

30. **P2 — Mobile keyboard navigation reaches invisible controls.**  
    **Reproduced live at 375 × 812:** the first eight Tab stops entered the closed, offscreen sidebar. Its implementation moves it visually but leaves its controls keyboard-focusable. Nested link/button controls were also observed on public pages.  
    **Fix:** Make the closed sidebar inert or remove it from the focus order. Manage focus on opening/closing and use one interactive element per action. Verify keyboard and screen-reader behavior.

31. **P2 — Many pages incorrectly identify the homepage as their canonical URL.**  
    **Confirmed live:** About, pricing, legal pages, category listing, and the sampled article inherited the root canonical. The article title also repeated “VeraLM.”  
    **Fix:** Generate route-specific canonical URLs and titles. Apply deliberate indexing rules to account/private pages and validate rendered metadata across route types.

32. **P2 — Database migrations do not fully reproduce the live database.**  
    Live account-write policies and the signup trigger were absent from committed migrations; no migration ledger was visible. The consolidated schema also omits later changes.  
    **Fix:** Capture reviewed schema, triggers, grants, and policies in versioned migrations. Test empty-database reconstruction and assert sensitive permissions in CI. Include mandatory RLS and explicit access policies in every relevant migration.

33. **P2 — Database connection configuration presents reliability and TLS risks.**  
    The database client allows 20 connections per process, disables production certificate verification, and lacks explicit connection/query timeouts. The inspected database allows 60 connections. Actual production pooling topology remains unverified.  
    **Fix:** Validate database certificates, use appropriate pooling, reduce per-instance connections based on measurements, and set bounded timeouts. Capacity-test staging before claiming support for hundreds or thousands of concurrent users.

34. **P2 — Rate limiting can become ineffective across server instances.**  
    The rate limiter falls back to process-local memory when Redis is missing or unavailable, including in production. Limits then differ between instances and reset with process turnover.  
    **Fix:** Use a shared limiter with an explicit production failure policy, request-size limits, and abuse alerts. Test multiple instances and limiter outages. Production Redis configuration was not verified.

35. **P2 — Nested dependencies have published security advisories.**  
    A read-only npm advisory lookup against the lockfile returned advisories affecting installed nested versions, including PostCSS, Zod, KaTeX, glob, minimatch, and development tooling. Patched top-level versions do not eliminate vulnerable nested copies. *(Application exploitability was not established.)*  
    **Fix:** Upgrade the responsible parent dependencies, verify the resolved dependency tree, and assess runtime reachability. Prioritize runtime/high-severity dependencies, then build and development dependencies.

36. **P2 — Contact submissions can report success while discarding the message.**  
    When Resend is unavailable or unconfigured, the contact endpoint logs limited metadata and returns success without delivering or retaining the message body. *(Conditional source defect; no message was submitted.)*  
    **Fix:** Return an honest unavailable state or persist submissions to a secured support queue. Verify delivery and retry behavior using a controlled mailbox.

37. **P2 — Promised administrative role distinctions are not implemented.**  
    The role model and admin guard do not establish separate reviewer/editor permissions or a distinct Super Admin authorization boundary.  
    **Fix:** Define the intended permissions matrix and enforce permissions per operation, particularly financial actions, role changes, and moderation. Test prohibited actions for every role.

38. **P1 readiness gap — Critical operational and end-to-end guarantees remain unverified.**  
    The privacy policy promises retention/deletion behavior, but corresponding execution was not established. Backup restoration, PITR, incident response, scheduled-job alerts, payment reconciliation, real authentication recovery, and complete RAG evaluations were also unverified. Existing unit tests miss the failures above.  
    **Fix:** Before launch, demonstrate a staging restore, failed-job recovery, deletion/export workflow, and sandbox payment lifecycle. Add integration tests for account privileges, attribution, settlement retries, withdrawals, and concurrent webhooks, with alerts for failures.

---

## Validation Completed During Audit
- 22 existing unit tests passed using in-memory compilation; TypeScript checking passed without emitting files.
- All 13 category URLs returned HTTP 200.
- Browser checks covered 32 page routes, guest states for private pages, and an invalid-route 404.
- Eight protected API GET endpoints correctly rejected anonymous requests.
- Nine representative pages were checked at all nine requested viewport sizes, with no document-level horizontal overflow observed.
- *(These results do not establish authenticated journey correctness or full accessibility compliance.)*

---

## Recommended Fix Order
1. Close the account privilege escalation (#1) and forged-sharing access path (#2); assess historical exposure.
2. Repair financial accounting, webhook processing, payouts, creator verification, attribution, indexing, and withdrawal enforcement (#3–#19).
3. Align legal/product claims and complete consent, billing management, accessibility, SEO, and dependency fixes (#20–#37).
4. Require staging security/integration tests, recovery demonstrations, and operational alerts before opening public paid access (#38).
