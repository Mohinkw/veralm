import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { auditArticleSubmission } from '../src/lib/ai-detector';
import { filterAndRenumberCitedSources } from '../src/lib/rag-utils';
import { createFeedbackToken, verifyFeedbackToken } from '../src/lib/citation-token';
import { calculateRevenueDistribution } from '../src/lib/revenue/calculator';

test('filterAndRenumberCitedSources never fabricates [1] when answer has no inline citations', () => {
  const rows = [{ id: 'art-1' }, { id: 'art-2' }];
  const uncited = filterAndRenumberCitedSources(
    'Here is a general overview synthesized without referencing any specific indexed article.',
    rows
  );
  assert.equal(uncited.rows.length, 0);
  assert.equal(uncited.answer.includes('[1]'), false);

  const abstained = filterAndRenumberCitedSources(
    'Sorry, I cannot verify that claim from the available records [1].',
    rows
  );
  assert.equal(abstained.rows.length, 0);
  assert.equal(abstained.answer.includes('[1]'), false);

  const dangling = filterAndRenumberCitedSources('Fact backed by first source [1] and phantom [9].', rows);
  assert.equal(dangling.rows.length, 1);
  assert.equal(dangling.answer, 'Fact backed by first source [1] and phantom.');
});

test('createFeedbackToken and verifyFeedbackToken bind feedback strictly to query and session', () => {
  const qid = '11111111-2222-3333-4444-555555555555';
  const sid = 'sess-abc-123';
  const tok = createFeedbackToken(qid, sid, 60_000);

  assert.equal(verifyFeedbackToken(tok, qid, sid), true);
  assert.equal(verifyFeedbackToken(tok, qid, 'other-session'), false);
  assert.equal(verifyFeedbackToken(tok, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', sid), false);

  const expired = createFeedbackToken(qid, sid, -1000);
  assert.equal(verifyFeedbackToken(expired, qid, sid), false);
});

test('auditArticleSubmission fails closed into review_required when LLM keys are absent', async () => {
  const prevGoogle = process.env.GOOGLE_AI_API_KEY;
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevPool = process.env.GEMINI_API_KEYS;
  delete process.env.GOOGLE_AI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEYS;

  try {
    const words = Array.from({ length: 190 }, (_, i) => `domainterm${i}`).join(' ');
    const article = `# Production Architecture Guide\n\n## Details\n\n- Benchmark A\n- Benchmark B\n\n${words}\n\n[Source](https://example.org/spec)`;
    const audit = await auditArticleSubmission('Production Architecture Guide', article);

    assert.equal(audit.llmEvaluated, false);
    assert.equal(audit.verdict, 'review_required');
  } finally {
    if (prevGoogle !== undefined) process.env.GOOGLE_AI_API_KEY = prevGoogle;
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    if (prevPool !== undefined) process.env.GEMINI_API_KEYS = prevPool;
  }
});

test('calculateRevenueDistribution strictly respects NetDistributablePool cap when costs exceed one stream', () => {
  const result = calculateRevenueDistribution(
    [
      { articleId: 'a1', creatorId: 'c1', views: 500, grossAdRevenue: 10, queryContributions: 80, minimumPayout: 10 },
      { articleId: 'a2', creatorId: 'c2', views: 100, grossAdRevenue: 0, queryContributions: 20, minimumPayout: 10 },
    ],
    45,
    0.1,
    { subscriptionRevenueUsd: 80, apiRevenueUsd: 20 }
  );
  // Gross = 10 + 100 = 110; Costs = 45; Net = 65; Pool (90%) = 58.5; Platform Fee (10%) = 6.5
  assert.equal(result.totalCreatorPool, 58.5);
  assert.equal(result.totalPlatformFee, 6.5);
  assert.ok(result.posts.every((p) => p.creatorNetEarnings >= 0));
});

test('015_security_and_billing_hardening.sql satisfies RLS, privilege lockdown, and verification guardrails', () => {
  const migrationPath = path.resolve(__dirname, '../../supabase/migrations/015_security_and_billing_hardening.sql');
  const sqlText = fs.readFileSync(migrationPath, 'utf8');

  assert.match(sqlText, /ALTER TABLE public\.users ENABLE ROW LEVEL SECURITY/i);
  assert.match(sqlText, /REVOKE ALL ON public\.users FROM PUBLIC, anon, authenticated/i);
  assert.match(sqlText, /ALTER TABLE public\.processed_webhook_events ENABLE ROW LEVEL SECURITY/i);
  assert.match(sqlText, /ALTER TABLE public\.contact_submissions ENABLE ROW LEVEL SECURITY/i);
  assert.match(sqlText, /identity_verified\s*,[\s\S]*FALSE/i);
  assert.match(sqlText, /ALTER COLUMN license_type SET DEFAULT 'non_exclusive_ai_search'/i);
});

test('filterAndRenumberCitedSources preserves general-knowledge fallback answers cleanly with empty citations', () => {
  const offTopicRows = [{ id: 'unrelated-bd-article' }, { id: 'another-article' }];
  const fallback = filterAndRenumberCitedSources('The capital of Bangladesh is Dhaka.', offTopicRows);
  assert.equal(fallback.answer, 'The capital of Bangladesh is Dhaka.');
  assert.equal(fallback.rows.length, 0);
});

test('016_neon_audit_hardening.sql enforces RLS on new tables and adds integrity constraints', () => {
  const migrationPath = path.resolve(__dirname, '../../supabase/migrations/016_neon_audit_hardening.sql');
  const sqlText = fs.readFileSync(migrationPath, 'utf8');

  assert.match(sqlText, /ALTER TABLE public\.payout_batches ENABLE ROW LEVEL SECURITY/i);
  assert.match(sqlText, /ALTER TABLE public\.payout_items ENABLE ROW LEVEL SECURITY/i);
  assert.match(sqlText, /ALTER TABLE public\.creator_applications ENABLE ROW LEVEL SECURITY/i);
  assert.match(sqlText, /REVOKE ALL ON public\.payout_batches FROM PUBLIC, anon, authenticated/i);
  assert.match(sqlText, /CHECK \(api_credit_balance_cents >= 0\)/i);
});

test('calculateRevenueDistribution micro-cent allocation sums strictly with zero drift', () => {
  const result = calculateRevenueDistribution(
    [
      { articleId: 'a1', creatorId: 'c1', views: 0, grossAdRevenue: 0, queryContributions: 1, minimumPayout: 10 },
      { articleId: 'a2', creatorId: 'c2', views: 0, grossAdRevenue: 0, queryContributions: 1, minimumPayout: 10 },
      { articleId: 'a3', creatorId: 'c3', views: 0, grossAdRevenue: 0, queryContributions: 1, minimumPayout: 10 },
    ],
    0,
    0.1,
    { subscriptionRevenueUsd: 10, apiRevenueUsd: 0 }
  );
  // $10 * 0.90 = $9.0000 across 3 equal creators -> $3.0000 each, exact sum = $9.0000
  const postSum = result.posts.reduce((s, p) => s + p.creatorNetEarnings, 0);
  assert.equal(Math.round(postSum * 10000) / 10000, result.totalCreatorPool);
  assert.equal(result.totalCreatorPool, 9);
});

test('filterAndRenumberCitedSources strips lexically unsupported citations while retaining supported ones', () => {
  const rows = [
    {
      id: 'unrelated',
      title: 'Sourdough Bread Fermentation',
      chunk_text: 'Mix flour, starter culture, and warm water for 12 hours before baking in a Dutch oven.',
    },
    {
      id: 'supported',
      title: 'PostgreSQL pgvector HNSW Indexes',
      chunk_text: 'Set ef_search and m parameters to balance recall and latency for pgvector HNSW queries.',
    },
  ];
  const res = filterAndRenumberCitedSources(
    'Sailing ships crossed Atlantic oceans using compasses [1]. PostgreSQL pgvector HNSW tuning improves recall [2].',
    rows
  );
  assert.deepEqual(res.rows.map((r) => r.id), ['supported']);
  assert.equal(res.answer.includes('pgvector HNSW tuning improves recall [1]'), true);
});

test('020_audit_blockers_fix.sql allows adjustment tx_type and revokes creator_payout_methods privileges', () => {
  const migrationPath = path.resolve(__dirname, '../../supabase/migrations/020_audit_blockers_fix.sql');
  const sqlText = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sqlText, /'adjustment'/);
  assert.match(sqlText, /ALTER TABLE public\.creator_payout_methods ENABLE ROW LEVEL SECURITY/i);
  assert.match(sqlText, /REVOKE ALL ON public\.creator_payout_methods FROM PUBLIC, anon, authenticated/i);
});
