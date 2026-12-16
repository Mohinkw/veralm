-- 022_launch_audit_hardening.sql
-- Hardens PostgREST privileges on shared_answers, article_embeddings, and article_quality_scores,
-- and reconciles any article_embeddings.article_version drift against articles.version_number.

-- 1. Lock down public.shared_answers (read exclusively via server-side DATABASE_URL in /share/[slug])
ALTER TABLE public.shared_answers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.shared_answers FROM anon, authenticated;
DROP POLICY IF EXISTS "Public reads shared answers" ON public.shared_answers;
DROP POLICY IF EXISTS "No direct API access" ON public.shared_answers;
CREATE POLICY "No direct API access"
  ON public.shared_answers
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

-- 2. Revoke redundant table privileges on protected internal tables (defense-in-depth alongside RLS)
ALTER TABLE public.article_embeddings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.article_embeddings FROM anon, authenticated;

ALTER TABLE public.article_quality_scores ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.article_quality_scores FROM authenticated;

-- 3. Reconcile article_embeddings.article_version with articles.version_number
UPDATE public.article_embeddings ae
SET article_version = a.version_number
FROM public.articles a
WHERE ae.article_id = a.id
  AND ae.article_version <> a.version_number;
