-- ============================================================
-- Migration 023: Pre-Launch Security, RLS & Financial Ledger Hardening
-- Resolves: VLM-1-01, VLM-1-02, VLM-1-03, VLM-1-04, VLM-1-05,
--           VLM-3-02, VLM-3-03, VLM-3-05
-- ============================================================

-- 1. Lock down direct PostgREST access on conversations & conversation_messages (VLM-1-01)
-- All legitimate access flows through authenticated /api/conversations server routes.
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_messages ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.conversations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.conversation_messages FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS "Users manage own conversations" ON public.conversations;
DROP POLICY IF EXISTS "Users manage own conversation messages" ON public.conversation_messages;
DROP POLICY IF EXISTS "No direct API access" ON public.conversations;
DROP POLICY IF EXISTS "No direct API access" ON public.conversation_messages;

CREATE POLICY "No direct API access"
  ON public.conversations FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

CREATE POLICY "No direct API access"
  ON public.conversation_messages FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

-- 2. Protect sensitive columns on creator_earnings from PostgREST (VLM-3-05)
-- Excludes payout_method_snapshot, settled_by, stripe_transfer_id, stripe_payout_id
ALTER TABLE public.creator_earnings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.creator_earnings FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  creator_id,
  revenue_period,
  platform_revenue_id,
  total_query_contributions,
  total_contribution_weight,
  contribution_share_pct,
  creator_gross_earnings,
  payment_processing_fee,
  tax_withholding,
  creator_net_earnings,
  status,
  confirmed_at,
  paid_at,
  payout_reference,
  article_count,
  calculation_version,
  notes,
  created_at,
  updated_at
) ON public.creator_earnings TO authenticated;

-- 3. Track requested refund/dispute cents separately from actual wallet delta (VLM-3-02)
-- Also drop stale permissive RLS policy from migration 011 (VLM-1-02)
ALTER TABLE public.api_credit_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_credit_transactions
  ADD COLUMN IF NOT EXISTS requested_amount_cents INTEGER;

DROP POLICY IF EXISTS "Users can view own credit transactions" ON public.api_credit_transactions;
REVOKE ALL ON public.api_credit_transactions FROM PUBLIC, anon, authenticated;

-- 4. Widen financial/citation precision to prevent DECIMAL(10,6) overflow at 10k+ citations (VLM-3-03)
-- and add non-negative CHECK constraints on earnings & payout ledger tables (VLM-1-02)
ALTER TABLE public.creator_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.articles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payout_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payout_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.creator_earnings
  ALTER COLUMN total_contribution_weight TYPE DECIMAL(18,6);

ALTER TABLE public.creator_profiles
  ALTER COLUMN total_lifetime_earnings TYPE DECIMAL(14,4);

ALTER TABLE public.articles
  ALTER COLUMN total_earnings_attributed TYPE DECIMAL(14,4);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'creator_earnings_non_negative_amounts'
  ) THEN
    ALTER TABLE public.creator_earnings
      ADD CONSTRAINT creator_earnings_non_negative_amounts
      CHECK (
        creator_gross_earnings >= 0
        AND creator_net_earnings >= 0
        AND payment_processing_fee >= 0
        AND tax_withholding >= 0
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payout_batches_non_negative_total'
  ) THEN
    ALTER TABLE public.payout_batches
      ADD CONSTRAINT payout_batches_non_negative_total
      CHECK (total_amount_usd >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'payout_items_non_negative_amount'
  ) THEN
    ALTER TABLE public.payout_items
      ADD CONSTRAINT payout_items_non_negative_amount
      CHECK (amount_usd >= 0);
  END IF;
END $$;

-- 5. Fix refresh_article_freshness() so pruned article_versions never skip articles (VLM-1-03)
CREATE OR REPLACE FUNCTION public.refresh_article_freshness()
RETURNS void
LANGUAGE sql
SET search_path = public, extensions, pg_temp
AS $$
  UPDATE public.articles a
  SET freshness_checked_at = now(),
      freshness_status = CASE
        WHEN src.ref_ts <= now() - interval '365 days' THEN 'outdated'
        WHEN src.ref_ts <= now() - interval '180 days' THEN 'aging'
        ELSE 'current' END,
      freshness_notes = CASE
        WHEN src.ref_ts <= now() - interval '365 days' THEN 'This version is at least 365 days old and is excluded from search.'
        WHEN src.ref_ts <= now() - interval '180 days' THEN 'This version is at least 180 days old. Review it for accuracy.'
        ELSE NULL END,
      updated_at = now()
  FROM (
    SELECT
      art.id,
      COALESCE(v.created_at, art.updated_at, art.approved_at, art.created_at) AS ref_ts
    FROM public.articles art
    LEFT JOIN public.article_versions v
      ON v.article_id = art.id AND v.version_number = art.version_number
    WHERE art.status = 'approved'
      AND art.licensing_status = 'active'
      AND art.freshness_status IN ('current', 'aging', 'outdated')
  ) src
  WHERE a.id = src.id;
$$;

-- 6. Revoke residual EXECUTE grants on public RPC functions (VLM-1-04)
DO $$
DECLARE
  fn RECORD;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'complete_article_withdrawals',
        'refresh_article_freshness',
        'resubmit_article',
        'generate_slug'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.sig);
  END LOOP;
END $$;

-- 7. Tighten articles public metadata policy with expiry, withdrawal & active-creator checks (VLM-1-05)
DROP POLICY IF EXISTS "Public sees approved article metadata" ON public.articles;
CREATE POLICY "Public sees approved article metadata"
  ON public.articles FOR SELECT TO anon, authenticated
  USING (
    status = 'approved'
    AND licensing_status = 'active'
    AND (expires_at IS NULL OR expires_at > NOW())
    AND (withdrawal_effective_at IS NULL OR withdrawal_effective_at > NOW())
    AND EXISTS (
      SELECT 1
      FROM public.creator_profiles cp
      WHERE cp.id = articles.creator_id
        AND cp.is_active = TRUE
    )
  );
