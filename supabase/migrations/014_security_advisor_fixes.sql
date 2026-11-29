-- ============================================================
-- 014: Supabase Security Advisor Remediation
-- Resolves:
-- 1) extension_in_public (vector, pg_trgm -> extensions schema)
-- 2) function_search_path_mutable (all 11+ public functions)
-- 3) anon/authenticated_security_definer_function_executable
-- 4) rls_enabled_no_policy (explicit deny-all policies for server-only tables)
-- ============================================================

-- 1. Move extensions out of public into dedicated extensions schema
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO postgres, anon, authenticated, service_role;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'vector' AND n.nspname = 'public'
  ) THEN
    BEGIN
      ALTER EXTENSION vector SET SCHEMA extensions;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipped moving vector extension (insufficient privilege)';
    END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm' AND n.nspname = 'public'
  ) THEN
    BEGIN
      ALTER EXTENSION pg_trgm SET SCHEMA extensions;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipped moving pg_trgm extension (insufficient privilege)';
    END;
  END IF;
END $$;

-- Ensure default role search_path includes extensions for Drizzle / raw PG queries
DO $$
BEGIN
  EXECUTE 'ALTER ROLE postgres SET search_path = "$user", public, extensions';
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END $$;

-- 2. Lock search_path on all flagged public functions
DO $$
DECLARE
  fn RECORD;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY (ARRAY[
        'prepare_article_version',
        'complete_article_withdrawals',
        'hybrid_search_v2',
        'hybrid_search',
        'refresh_article_freshness',
        'resubmit_article',
        'consume_search_limit',
        'articles_fts_update',
        'generate_slug',
        'update_updated_at_column',
        'handle_new_user',
        'snapshot_article_version'
      ])
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, extensions, pg_temp', fn.sig);
  END LOOP;
END $$;

-- 3. Prevent anon/authenticated PostgREST RPC execution of internal/trigger SECURITY DEFINER functions
DO $$
DECLARE
  fn RECORD;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY (ARRAY[
        'handle_new_user',
        'snapshot_article_version',
        'hybrid_search',
        'hybrid_search_v2',
        'consume_search_limit'
      ])
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn.sig);
  END LOOP;
END $$;

-- 4. Explicit default-deny policies for server-only tables (clears INFO lint 0008)
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'api_keys',
    'article_ratings',
    'audit_log',
    'platform_revenue',
    'query_cache',
    'search_queries',
    'search_rate_limits'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "No direct API access" ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY "No direct API access" ON public.%I FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
      tbl
    );
  END LOOP;
END $$;
