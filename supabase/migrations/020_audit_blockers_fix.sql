-- ============================================================
-- 020: Audit Blockers Fix — 'adjustment' tx_type, Deduplicate FKs,
--      and Lockdown creator_payout_methods RLS/Privileges
-- ============================================================

-- 1. P0-1: Allow 'adjustment' (won dispute credit restoration) in api_credit_transactions
ALTER TABLE public.api_credit_transactions
  DROP CONSTRAINT IF EXISTS api_credit_transactions_tx_type_check;

ALTER TABLE public.api_credit_transactions
  ADD CONSTRAINT api_credit_transactions_tx_type_check
  CHECK (tx_type IN ('topup', 'api_usage', 'refund', 'dispute', 'adjustment'));

-- 2. P0-3: Drop all legacy/duplicate foreign key constraints on columns touched
--    by 016–018 and re-create a single canonical FK constraint per column.
DO $$
DECLARE
  spec RECORD;
  fk RECORD;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('search_queries',        'user_id',                'search_queries_user_id_users_id_fk',                                     'public.users(id)',               'SET NULL'),
      ('audit_log',             'actor_id',               'audit_log_actor_id_users_id_fk',                                         'public.users(id)',               'SET NULL'),
      ('articles',              'reviewed_by',            'articles_reviewed_by_users_id_fk',                                       'public.users(id)',               'SET NULL'),
      ('categories',            'parent_id',              'categories_parent_id_categories_id_fk',                                  'public.categories(id)',          'SET NULL'),
      ('licensing_agreements',  'creator_id',             'licensing_agreements_creator_id_creator_profiles_id_fk',                 'public.creator_profiles(id)',    'CASCADE'),
      ('articles',              'creator_id',             'articles_creator_id_creator_profiles_id_fk',                             'public.creator_profiles(id)',    'CASCADE'),
      ('articles',              'category_id',            'articles_category_id_categories_id_fk',                                  'public.categories(id)',          'SET NULL'),
      ('articles',              'licensing_agreement_id', 'articles_licensing_agreement_id_licensing_agreements_id_fk',             'public.licensing_agreements(id)','SET NULL'),
      ('article_versions',      'changed_by',             'article_versions_changed_by_users_id_fk',                                'public.users(id)',               'SET NULL'),
      ('article_quality_scores','reviewer_id',            'article_quality_scores_reviewer_id_users_id_fk',                         'public.users(id)',               'SET NULL'),
      ('search_queries',        'category_filter',        'search_queries_category_filter_categories_id_fk',                        'public.categories(id)',          'SET NULL'),
      ('article_usage_events',  'query_id',               'article_usage_events_query_id_search_queries_id_fk',                     'public.search_queries(id)',      'CASCADE'),
      ('article_usage_events',  'article_id',             'article_usage_events_article_id_articles_id_fk',                         'public.articles(id)',            'RESTRICT'),
      ('article_usage_events',  'creator_id',             'article_usage_events_creator_id_creator_profiles_id_fk',                 'public.creator_profiles(id)',    'RESTRICT'),
      ('creator_earnings',      'creator_id',             'creator_earnings_creator_id_creator_profiles_id_fk',                     'public.creator_profiles(id)',    'RESTRICT'),
      ('creator_earnings',      'platform_revenue_id',    'creator_earnings_platform_revenue_id_platform_revenue_id_fk',            'public.platform_revenue(id)',    'SET NULL'),
      ('creator_earnings',      'settled_by',             'creator_earnings_settled_by_users_id_fk',                                'public.users(id)',               'SET NULL'),
      ('shared_answers',        'source_query_id',        'shared_answers_source_query_id_search_queries_id_fk',                    'public.search_queries(id)',      'SET NULL')
    ) AS t(tbl, col, cname, ref_target, on_del)
  LOOP
    FOR fk IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_attribute a
        ON a.attrelid = c.conrelid
       AND a.attnum = ANY(c.conkey)
      WHERE c.contype = 'f'
        AND c.conrelid = ('public.' || spec.tbl)::regclass
        AND array_length(c.conkey, 1) = 1
        AND a.attname = spec.col
    LOOP
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', spec.tbl, fk.conname);
    END LOOP;

    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s ON DELETE %s',
      spec.tbl,
      spec.cname,
      spec.col,
      spec.ref_target,
      spec.on_del
    );
  END LOOP;
END $$;

-- 3. P1-1: Lock down public.creator_payout_methods from direct PostgREST access
--    All creator payout method reads/writes are served through /api/creators/payout-methods.
ALTER TABLE public.creator_payout_methods ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.creator_payout_methods FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "Creators manage own payout methods" ON public.creator_payout_methods;
