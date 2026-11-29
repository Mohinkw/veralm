-- ============================================================
-- 013: RLS & Privilege Hardening Polish
-- Fixes:
-- 1) licensing_agreements: revoke default grants, protect IP/UA PII, add creator SELECT policy
-- 2) article_versions: revoke default grants, add creator SELECT policy
-- 3) categories: restrict SELECT policy explicitly to anon & authenticated roles
-- ============================================================

-- 1. Licensing Agreements (protect ip_address and user_agent PII)
ALTER TABLE public.licensing_agreements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.licensing_agreements FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  creator_id,
  agreement_version,
  agreed_at,
  agreement_text_hash,
  is_current,
  revoked_at
) ON public.licensing_agreements TO authenticated;

DROP POLICY IF EXISTS "Creators see own agreements" ON public.licensing_agreements;
CREATE POLICY "Creators see own agreements"
  ON public.licensing_agreements FOR SELECT
  TO authenticated
  USING (
    creator_id IN (
      SELECT id FROM public.creator_profiles WHERE user_id = auth.uid()
    )
  );

-- 2. Article Versions (creators can inspect version history of their own articles)
ALTER TABLE public.article_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.article_versions FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  article_id,
  version_number,
  title,
  content,
  change_summary,
  created_at
) ON public.article_versions TO authenticated;

DROP POLICY IF EXISTS "Creators see own article versions" ON public.article_versions;
CREATE POLICY "Creators see own article versions"
  ON public.article_versions FOR SELECT
  TO authenticated
  USING (
    article_id IN (
      SELECT a.id
      FROM public.articles a
      JOIN public.creator_profiles cp ON cp.id = a.creator_id
      WHERE cp.user_id = auth.uid()
    )
  );

-- 3. Categories (explicit TO anon, authenticated instead of PUBLIC)
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.categories FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  name,
  slug,
  description,
  parent_id,
  icon,
  sort_order,
  is_active,
  created_at
) ON public.categories TO anon, authenticated;

DROP POLICY IF EXISTS "Public sees active categories" ON public.categories;
CREATE POLICY "Public sees active categories"
  ON public.categories FOR SELECT
  TO anon, authenticated
  USING (is_active = TRUE);
