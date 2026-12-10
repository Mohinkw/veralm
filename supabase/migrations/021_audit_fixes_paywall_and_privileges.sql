-- Migration 021: Audit fixes VLM-1-01 (paywall content exposure) + VLM-1-02 (excess grants)
-- Principle: anon/authenticated PostgREST may read approved-article METADATA only.
-- Full content is served server-side via Drizzle/service-role (executeRawSQL), never via client RLS.
-- RLS is enabled on every touched table in this same migration (default-deny where no policy granted).

-- 1. VLM-1-01: Replace permissive approved policy with metadata-safe, licensing-gated policy.
ALTER TABLE public.articles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public sees approved article metadata" ON public.articles;
CREATE POLICY "Public sees approved article metadata"
  ON public.articles FOR SELECT
  TO anon, authenticated
  USING (status = 'approved' AND licensing_status = 'active');

-- Column-level lockdown: anon/authenticated cannot select full content via PostgREST.
-- (Server paths use the postgres/service_role connection and are unaffected.)
REVOKE SELECT ON public.articles FROM anon, authenticated;
GRANT SELECT (
  id, creator_id, category_id, title, slug, excerpt, word_count, tags,
  content_format, original_created_at, submitted_at, approved_at,
  status, licensing_status, license_type, provenance_role,
  original_publisher, original_url, composite_quality_score, freshness_status
) ON public.articles TO anon, authenticated;

-- 2. VLM-1-02: Strip write/DDL-capable privileges from client roles.
ALTER TABLE public.article_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.creator_earnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.article_quality_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_messages ENABLE ROW LEVEL SECURITY;

REVOKE TRUNCATE, TRIGGER, REFERENCES ON public.article_embeddings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON public.article_embeddings FROM anon, authenticated;
-- article_embeddings intentionally keeps NO client SELECT grant; existing USING(false) policy stays default-deny.

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON public.creator_earnings FROM anon, authenticated;
REVOKE SELECT ON public.creator_earnings FROM anon;
GRANT SELECT ON public.creator_earnings TO authenticated;

REVOKE TRUNCATE, TRIGGER, REFERENCES ON public.article_quality_scores FROM authenticated;
REVOKE TRUNCATE, TRIGGER, REFERENCES ON public.conversations FROM authenticated;
REVOKE TRUNCATE, TRIGGER, REFERENCES ON public.conversation_messages FROM authenticated;

-- Scope earnings read policy to authenticated owners only (was {public}).
DROP POLICY IF EXISTS "Users see own earnings" ON public.creator_earnings;
CREATE POLICY "Users see own earnings"
  ON public.creator_earnings FOR SELECT
  TO authenticated
  USING (creator_id = (
    SELECT id FROM creator_profiles WHERE user_id = auth.uid()
  ));
