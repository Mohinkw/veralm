-- ============================================================
-- 015: Pre-Launch Security, Auth, Billing & Attribution Hardening
-- Resolves:
--  #1/#32: Lock down public.users column privileges & sync live RLS policies
--  #3/#4:  Hardened handle_new_user() with identity_verified = FALSE
--  #12-#14: processed_webhook_events + provider subscription fields on users
--  #19/#21/#28: article_embeddings.article_version, non-exclusive default, provenance
--  #24:    creator_earnings payout_reference / payout_method_snapshot / settled_by
--  #36:    contact_submissions durable queue table (default-deny RLS)
-- ============================================================

-- 1. Lock down public.users (no client INSERT/UPDATE; strictly scoped SELECT)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.users FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  email,
  role,
  subscription_tier,
  pro_expires_at,
  api_credit_balance_cents,
  is_active,
  last_sign_in,
  created_at,
  updated_at
) ON public.users TO authenticated;

DROP POLICY IF EXISTS "Users can insert own user record" ON public.users;
DROP POLICY IF EXISTS "Users can update own user record" ON public.users;
DROP POLICY IF EXISTS "Users can view own user record" ON public.users;
DROP POLICY IF EXISTS "Users see own row" ON public.users;

CREATE POLICY "Users see own row"
  ON public.users FOR SELECT
  TO authenticated
  USING (id = auth.uid());

-- 2. Synchronize creator_profiles, articles, and categories RLS policies
-- (Remove any unversioned/permissive live DB policies while keeping hardened SELECTs)
DROP POLICY IF EXISTS "Users can create own profile" ON public.creator_profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.creator_profiles;
DROP POLICY IF EXISTS "Public can view active creator profiles" ON public.creator_profiles;

DROP POLICY IF EXISTS "Creators can delete own articles" ON public.articles;
DROP POLICY IF EXISTS "Creators can insert own articles" ON public.articles;
DROP POLICY IF EXISTS "Creators can update own articles" ON public.articles;

DROP POLICY IF EXISTS "Public can view active categories" ON public.categories;

-- 3. Harden handle_new_user() trigger: always role = 'creator', identity_verified = FALSE
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_display_name TEXT;
  v_slug TEXT;
BEGIN
  v_display_name := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(TRIM(NEW.raw_user_meta_data->>'name'), ''),
    SPLIT_PART(COALESCE(NEW.email, 'creator'), '@', 1)
  );
  v_slug := regexp_replace(lower(v_display_name), '[^a-z0-9]+', '-', 'g');
  v_slug := trim(both '-' from v_slug);
  IF v_slug = '' THEN
    v_slug := 'creator';
  END IF;
  v_slug := left(v_slug, 48) || '-' || left(NEW.id::text, 8);

  INSERT INTO public.users (id, email, role, is_active)
  VALUES (NEW.id, NEW.email, 'creator', TRUE)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.creator_profiles (
    user_id,
    display_name,
    slug,
    identity_verified,
    onboarding_completed
  )
  VALUES (
    NEW.id,
    left(v_display_name, 100),
    v_slug,
    FALSE,
    FALSE
  )
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;

-- 3b. Codify auth.users trigger
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- Reset any profiles that were auto-marked identity_verified=TRUE without verification evidence
UPDATE public.creator_profiles
SET identity_verified = FALSE
WHERE identity_verified = TRUE
  AND verification_method IS NULL
  AND verified_at IS NULL;

-- 4. Durable billing/subscription metadata on users & idempotent webhook event ledger
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS billing_provider TEXT,
  ADD COLUMN IF NOT EXISTS provider_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS subscription_status TEXT DEFAULT 'inactive' NOT NULL,
  ADD COLUMN IF NOT EXISTS last_billing_event_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_provider_sub
  ON public.users (provider_subscription_id)
  WHERE provider_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.processed_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_hash TEXT,
  status TEXT DEFAULT 'processed' NOT NULL,
  processed_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  CONSTRAINT processed_webhook_provider_event_unique UNIQUE (provider, event_id)
);

ALTER TABLE public.api_credit_transactions
  ADD COLUMN IF NOT EXISTS provider TEXT DEFAULT 'stripe' NOT NULL,
  ADD COLUMN IF NOT EXISTS provider_event_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_api_credit_tx_provider_event
  ON public.api_credit_transactions (provider, provider_event_id)
  WHERE provider_event_id IS NOT NULL;

ALTER TABLE public.api_credit_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_credit_transactions FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "No direct API access" ON public.api_credit_transactions;
CREATE POLICY "No direct API access"
  ON public.api_credit_transactions FOR ALL
  TO anon, authenticated
  USING (FALSE)
  WITH CHECK (FALSE);

ALTER TABLE public.processed_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.processed_webhook_events FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "No direct API access" ON public.processed_webhook_events;
CREATE POLICY "No direct API access"
  ON public.processed_webhook_events FOR ALL
  TO anon, authenticated
  USING (FALSE)
  WITH CHECK (FALSE);

ALTER TABLE public.shared_answers
  ADD COLUMN IF NOT EXISTS source_query_id UUID REFERENCES public.search_queries(id);

-- 5. Payout settlement audit fields
ALTER TABLE public.creator_earnings
  ADD COLUMN IF NOT EXISTS payout_reference TEXT,
  ADD COLUMN IF NOT EXISTS payout_method_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS settled_by UUID REFERENCES public.users(id);

-- 6. Embedding versioning, non-exclusive license default, and provenance fields
ALTER TABLE public.article_embeddings
  ADD COLUMN IF NOT EXISTS article_version INTEGER DEFAULT 1 NOT NULL;

UPDATE public.article_embeddings ae
SET article_version = a.version_number
FROM public.articles a
WHERE ae.article_id = a.id
  AND ae.article_version <> a.version_number;

ALTER TABLE public.articles
  ALTER COLUMN license_type SET DEFAULT 'non_exclusive_ai_search';

ALTER TABLE public.articles
  ADD COLUMN IF NOT EXISTS provenance_role TEXT DEFAULT 'original_creator' NOT NULL,
  ADD COLUMN IF NOT EXISTS original_publisher TEXT,
  ADD COLUMN IF NOT EXISTS original_url TEXT;

-- 7. Durable contact submissions fallback queue
CREATE TABLE IF NOT EXISTS public.contact_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  delivery_status TEXT DEFAULT 'queued' NOT NULL,
  delivery_error TEXT,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL
);

ALTER TABLE public.contact_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.contact_submissions FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "No direct API access" ON public.contact_submissions;
CREATE POLICY "No direct API access"
  ON public.contact_submissions FOR ALL
  TO anon, authenticated
  USING (FALSE)
  WITH CHECK (FALSE);
