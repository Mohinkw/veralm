-- ============================================================
-- 018: Claude Audit Blockers — Dispute Ledger CHECK & Ledger FK RESTRICT
-- ============================================================

-- F-01: Allow 'dispute' in api_credit_transactions.tx_type CHECK constraint
ALTER TABLE public.api_credit_transactions
  DROP CONSTRAINT IF EXISTS api_credit_transactions_tx_type_check;

ALTER TABLE public.api_credit_transactions
  ADD CONSTRAINT api_credit_transactions_tx_type_check
  CHECK (tx_type IN ('topup', 'api_usage', 'refund', 'dispute'));

-- F-08: Prevent cascading deletes from destroying financial & attribution ledgers
ALTER TABLE public.article_usage_events
  DROP CONSTRAINT IF EXISTS article_usage_events_article_id_articles_id_fk,
  ADD CONSTRAINT article_usage_events_article_id_articles_id_fk
    FOREIGN KEY (article_id) REFERENCES public.articles(id) ON DELETE RESTRICT;

ALTER TABLE public.article_usage_events
  DROP CONSTRAINT IF EXISTS article_usage_events_creator_id_creator_profiles_id_fk,
  ADD CONSTRAINT article_usage_events_creator_id_creator_profiles_id_fk
    FOREIGN KEY (creator_id) REFERENCES public.creator_profiles(id) ON DELETE RESTRICT;

ALTER TABLE public.creator_earnings
  DROP CONSTRAINT IF EXISTS creator_earnings_creator_id_creator_profiles_id_fk,
  ADD CONSTRAINT creator_earnings_creator_id_creator_profiles_id_fk
    FOREIGN KEY (creator_id) REFERENCES public.creator_profiles(id) ON DELETE RESTRICT;
