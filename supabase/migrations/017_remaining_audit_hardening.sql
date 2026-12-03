-- ============================================================
-- 017: Remaining Audit Hardening — FKs, CHECKs, Indexes & Defaults
-- ============================================================

-- 1. Align column defaults with live application behavior
ALTER TABLE public.article_embeddings
  ALTER COLUMN embedding_model SET DEFAULT 'gemini-embedding-001',
  ALTER COLUMN embedding_version SET DEFAULT 2;

ALTER TABLE public.platform_revenue
  ALTER COLUMN creator_pool_pct SET DEFAULT 90.00;

-- 2. Missing CHECK constraints (idempotent via duplicate_object guard)
DO $$
BEGIN
  ALTER TABLE public.creator_profiles
    ADD CONSTRAINT chk_creator_minimum_payout_nonneg CHECK (minimum_payout >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.search_queries
    ADD CONSTRAINT chk_search_queries_rating CHECK (user_rating IS NULL OR user_rating IN (1, -1));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.article_ratings
    ADD CONSTRAINT chk_article_ratings_range CHECK (rating BETWEEN 1 AND 10);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.conversation_messages
    ADD CONSTRAINT chk_conv_messages_role CHECK (role IN ('user', 'assistant')),
    ADD CONSTRAINT chk_conv_messages_feedback CHECK (feedback IS NULL OR feedback IN (1, -1));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.platform_revenue
    ADD CONSTRAINT chk_platform_revenue_nonneg CHECK (
      ad_revenue >= 0 AND subscription_revenue >= 0 AND enterprise_revenue >= 0 AND
      other_revenue >= 0 AND gross_revenue >= 0 AND infrastructure_cost >= 0 AND
      ai_inference_cost >= 0 AND payment_processing_cost >= 0 AND
      plagiarism_api_cost >= 0 AND other_costs >= 0 AND creator_pool >= 0
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 3. Missing indexes & uniqueness constraints
CREATE INDEX IF NOT EXISTS idx_users_provider_sub
  ON public.users (provider_subscription_id)
  WHERE provider_subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_categories_active_sort
  ON public.categories (is_active, sort_order);

CREATE INDEX IF NOT EXISTS idx_licensing_agreements_creator_current
  ON public.licensing_agreements (creator_id, is_current);

CREATE INDEX IF NOT EXISTS idx_articles_search_eligibility
  ON public.articles (status, licensing_status, freshness_status);

CREATE INDEX IF NOT EXISTS idx_articles_withdrawal_effective
  ON public.articles (withdrawal_effective_at)
  WHERE withdrawal_effective_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_articles_expires_at
  ON public.articles (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_query_cache_articles_cited_gin
  ON public.query_cache USING GIN (articles_cited);

CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_query_article_unique
  ON public.article_usage_events (query_id, article_id);

CREATE INDEX IF NOT EXISTS idx_contact_submissions_delivery_created
  ON public.contact_submissions (delivery_status, created_at);

-- 4. Missing FK ON DELETE rules (prevents orphaned/blocked user & creator deletions)
ALTER TABLE public.categories
  DROP CONSTRAINT IF EXISTS categories_parent_id_categories_id_fk,
  ADD CONSTRAINT categories_parent_id_categories_id_fk
    FOREIGN KEY (parent_id) REFERENCES public.categories(id) ON DELETE SET NULL;

ALTER TABLE public.licensing_agreements
  DROP CONSTRAINT IF EXISTS licensing_agreements_creator_id_creator_profiles_id_fk,
  ADD CONSTRAINT licensing_agreements_creator_id_creator_profiles_id_fk
    FOREIGN KEY (creator_id) REFERENCES public.creator_profiles(id) ON DELETE CASCADE;

ALTER TABLE public.articles
  DROP CONSTRAINT IF EXISTS articles_creator_id_creator_profiles_id_fk,
  ADD CONSTRAINT articles_creator_id_creator_profiles_id_fk
    FOREIGN KEY (creator_id) REFERENCES public.creator_profiles(id) ON DELETE CASCADE;

ALTER TABLE public.articles
  DROP CONSTRAINT IF EXISTS articles_category_id_categories_id_fk,
  ADD CONSTRAINT articles_category_id_categories_id_fk
    FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL;

ALTER TABLE public.articles
  DROP CONSTRAINT IF EXISTS articles_licensing_agreement_id_licensing_agreements_id_fk,
  ADD CONSTRAINT articles_licensing_agreement_id_licensing_agreements_id_fk
    FOREIGN KEY (licensing_agreement_id) REFERENCES public.licensing_agreements(id) ON DELETE SET NULL;

ALTER TABLE public.article_versions
  DROP CONSTRAINT IF EXISTS article_versions_changed_by_users_id_fk,
  ADD CONSTRAINT article_versions_changed_by_users_id_fk
    FOREIGN KEY (changed_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.article_quality_scores
  DROP CONSTRAINT IF EXISTS article_quality_scores_reviewer_id_users_id_fk,
  ADD CONSTRAINT article_quality_scores_reviewer_id_users_id_fk
    FOREIGN KEY (reviewer_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.search_queries
  DROP CONSTRAINT IF EXISTS search_queries_category_filter_categories_id_fk,
  ADD CONSTRAINT search_queries_category_filter_categories_id_fk
    FOREIGN KEY (category_filter) REFERENCES public.categories(id) ON DELETE SET NULL;

ALTER TABLE public.article_usage_events
  DROP CONSTRAINT IF EXISTS article_usage_events_query_id_search_queries_id_fk,
  ADD CONSTRAINT article_usage_events_query_id_search_queries_id_fk
    FOREIGN KEY (query_id) REFERENCES public.search_queries(id) ON DELETE CASCADE;

ALTER TABLE public.article_usage_events
  DROP CONSTRAINT IF EXISTS article_usage_events_article_id_articles_id_fk,
  ADD CONSTRAINT article_usage_events_article_id_articles_id_fk
    FOREIGN KEY (article_id) REFERENCES public.articles(id) ON DELETE CASCADE;

ALTER TABLE public.article_usage_events
  DROP CONSTRAINT IF EXISTS article_usage_events_creator_id_creator_profiles_id_fk,
  ADD CONSTRAINT article_usage_events_creator_id_creator_profiles_id_fk
    FOREIGN KEY (creator_id) REFERENCES public.creator_profiles(id) ON DELETE CASCADE;

ALTER TABLE public.creator_earnings
  DROP CONSTRAINT IF EXISTS creator_earnings_creator_id_creator_profiles_id_fk,
  ADD CONSTRAINT creator_earnings_creator_id_creator_profiles_id_fk
    FOREIGN KEY (creator_id) REFERENCES public.creator_profiles(id) ON DELETE CASCADE;

ALTER TABLE public.creator_earnings
  DROP CONSTRAINT IF EXISTS creator_earnings_platform_revenue_id_platform_revenue_id_fk,
  ADD CONSTRAINT creator_earnings_platform_revenue_id_platform_revenue_id_fk
    FOREIGN KEY (platform_revenue_id) REFERENCES public.platform_revenue(id) ON DELETE SET NULL;

ALTER TABLE public.creator_earnings
  DROP CONSTRAINT IF EXISTS creator_earnings_settled_by_users_id_fk,
  ADD CONSTRAINT creator_earnings_settled_by_users_id_fk
    FOREIGN KEY (settled_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.shared_answers
  DROP CONSTRAINT IF EXISTS shared_answers_source_query_id_search_queries_id_fk,
  ADD CONSTRAINT shared_answers_source_query_id_search_queries_id_fk
    FOREIGN KEY (source_query_id) REFERENCES public.search_queries(id) ON DELETE SET NULL;
