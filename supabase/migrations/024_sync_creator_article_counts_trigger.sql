-- ============================================================
-- Migration 024: Authoritative Trigger & Backfill for creator_profiles.total_articles_approved
-- Ensures total_articles_approved always matches live approved & active articles
-- across API routes, admin reviews, withdrawals, and seeding scripts.
-- ============================================================

ALTER TABLE public.creator_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.articles ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.sync_creator_approved_article_count()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  old_eligible BOOLEAN := FALSE;
  new_eligible BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    old_eligible := (OLD.status = 'approved' AND OLD.licensing_status = 'active');
  END IF;

  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    new_eligible := (NEW.status = 'approved' AND NEW.licensing_status = 'active');
  END IF;

  -- Skip recalculation if neither eligibility nor creator_id changed
  IF TG_OP = 'UPDATE' AND old_eligible = new_eligible AND OLD.creator_id = NEW.creator_id THEN
    RETURN NEW;
  END IF;

  IF (TG_OP = 'DELETE' OR TG_OP = 'UPDATE') AND OLD.creator_id IS NOT NULL THEN
    IF old_eligible OR (TG_OP = 'UPDATE' AND OLD.creator_id IS DISTINCT FROM NEW.creator_id) THEN
      UPDATE public.creator_profiles cp
      SET total_articles_approved = (
        SELECT COUNT(*)::int
        FROM public.articles a
        WHERE a.creator_id = cp.id
          AND a.status = 'approved'
          AND a.licensing_status = 'active'
      ),
      updated_at = NOW()
      WHERE cp.id = OLD.creator_id;
    END IF;
  END IF;

  IF (TG_OP = 'INSERT' OR TG_OP = 'UPDATE') AND NEW.creator_id IS NOT NULL THEN
    IF new_eligible OR (TG_OP = 'UPDATE' AND old_eligible <> new_eligible) THEN
      UPDATE public.creator_profiles cp
      SET total_articles_approved = (
        SELECT COUNT(*)::int
        FROM public.articles a
        WHERE a.creator_id = cp.id
          AND a.status = 'approved'
          AND a.licensing_status = 'active'
      ),
      updated_at = NOW()
      WHERE cp.id = NEW.creator_id;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_creator_approved_article_count() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sync_creator_approved_article_count ON public.articles;
CREATE TRIGGER trg_sync_creator_approved_article_count
AFTER INSERT OR DELETE OR UPDATE OF status, licensing_status, creator_id ON public.articles
FOR EACH ROW
EXECUTE FUNCTION public.sync_creator_approved_article_count();

-- One-time authoritative backfill for all existing creators
UPDATE public.creator_profiles cp
SET total_articles_approved = COALESCE(
  (
    SELECT COUNT(*)::int
    FROM public.articles a
    WHERE a.creator_id = cp.id
      AND a.status = 'approved'
      AND a.licensing_status = 'active'
  ),
  0
),
updated_at = NOW();
