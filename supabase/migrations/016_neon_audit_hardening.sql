-- ============================================================
-- 016: Neon Audit Remediation — Atomic Billing, Constraints, Indexes & Privacy
-- ============================================================

-- 1. Payment intent & refund tracking on api_credit_transactions
ALTER TABLE public.api_credit_transactions
  ADD COLUMN IF NOT EXISTS payment_intent_id TEXT,
  ADD COLUMN IF NOT EXISTS provider_refund_id TEXT;

CREATE INDEX IF NOT EXISTS idx_api_credit_tx_payment_intent
  ON public.api_credit_transactions (payment_intent_id)
  WHERE payment_intent_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_api_credit_tx_provider_refund
  ON public.api_credit_transactions (provider, provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;

-- 2. Immutable Payout Batches & Items (default-deny RLS)
CREATE TABLE IF NOT EXISTS public.payout_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  revenue_period TEXT NOT NULL,
  payout_reference TEXT NOT NULL,
  settled_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  total_amount_usd NUMERIC(12, 4) DEFAULT 0 NOT NULL,
  item_count INTEGER DEFAULT 0 NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL
);

ALTER TABLE public.payout_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payout_batches FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "No direct API access" ON public.payout_batches;
CREATE POLICY "No direct API access"
  ON public.payout_batches FOR ALL
  TO anon, authenticated
  USING (FALSE)
  WITH CHECK (FALSE);

CREATE TABLE IF NOT EXISTS public.payout_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES public.payout_batches(id) ON DELETE CASCADE,
  earning_id UUID NOT NULL REFERENCES public.creator_earnings(id),
  creator_id UUID NOT NULL REFERENCES public.creator_profiles(id),
  amount_usd NUMERIC(12, 4) NOT NULL,
  method_type TEXT NOT NULL,
  destination_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  CONSTRAINT payout_items_earning_unique UNIQUE (earning_id)
);

ALTER TABLE public.payout_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payout_items FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "No direct API access" ON public.payout_items;
CREATE POLICY "No direct API access"
  ON public.payout_items FOR ALL
  TO anon, authenticated
  USING (FALSE)
  WITH CHECK (FALSE);

-- 3. Pre-verification Creator Applications (prevents unauthenticated auth.users squatting)
CREATE TABLE IF NOT EXISTS public.creator_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  country TEXT NOT NULL,
  website_url TEXT,
  bio TEXT NOT NULL,
  primary_categories TEXT[] DEFAULT '{}' NOT NULL,
  qualifications TEXT NOT NULL,
  years_of_experience INTEGER,
  agreement_version TEXT NOT NULL,
  agreement_text_hash TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  status TEXT DEFAULT 'pending_verification' NOT NULL,
  ip_address INET,
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL
);

ALTER TABLE public.creator_applications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.creator_applications FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "No direct API access" ON public.creator_applications;
CREATE POLICY "No direct API access"
  ON public.creator_applications FOR ALL
  TO anon, authenticated
  USING (FALSE)
  WITH CHECK (FALSE);

-- 4. Performance Indexes & Integrity Constraints
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id
  ON public.api_keys (user_id);

CREATE INDEX IF NOT EXISTS idx_users_stripe_customer
  ON public.users (stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_article_embeddings_art_ver_model
  ON public.article_embeddings (article_id, article_version, embedding_model);

CREATE INDEX IF NOT EXISTS idx_article_usage_period_cited_art
  ON public.article_usage_events (revenue_period, was_cited, article_id);

CREATE INDEX IF NOT EXISTS idx_creator_earnings_status
  ON public.creator_earnings (status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_methods_default_unique
  ON public.creator_payout_methods (creator_id)
  WHERE is_default = TRUE;

DO $$
BEGIN
  ALTER TABLE public.users
    ADD CONSTRAINT chk_users_balance_nonneg CHECK (api_credit_balance_cents >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 5. FK ON DELETE rules for GDPR account deletion / anonymization
ALTER TABLE public.search_queries
  DROP CONSTRAINT IF EXISTS search_queries_user_id_users_id_fk,
  ADD CONSTRAINT search_queries_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.audit_log
  DROP CONSTRAINT IF EXISTS audit_log_actor_id_users_id_fk,
  ADD CONSTRAINT audit_log_actor_id_users_id_fk
    FOREIGN KEY (actor_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.articles
  DROP CONSTRAINT IF EXISTS articles_reviewed_by_users_id_fk,
  ADD CONSTRAINT articles_reviewed_by_users_id_fk
    FOREIGN KEY (reviewed_by) REFERENCES public.users(id) ON DELETE SET NULL;
