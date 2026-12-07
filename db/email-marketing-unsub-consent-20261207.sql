-- EMAIL-UNSUB-01 & EMAIL-CONSENT-01:
-- 1. Standalone durable unsubscribe token registry decoupled from marketing_email_campaigns lifecycle.
-- 2. Campaign archiving (archived_at) so sent campaigns keep delivery records while hiding from dashboard.
-- 3. Suppression reason separation so self-unsubscribe re-opt-in never removes administrative/bounce blocks.

CREATE TABLE IF NOT EXISTS marketing_email_unsubscribe_tokens (
  token_hash text PRIMARY KEY,
  email text NOT NULL,
  campaign_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS marketing_email_unsubscribe_tokens_email_idx
  ON marketing_email_unsubscribe_tokens(lower(trim(email)));

-- Preserve all existing issued unsubscribe hashes from historical campaigns
INSERT INTO marketing_email_unsubscribe_tokens (token_hash, email, campaign_id, created_at)
SELECT r.unsubscribe_hash, lower(trim(r.email)), r.campaign_id, COALESCE(r.attempted_at, now())
  FROM marketing_email_recipients r
 WHERE r.unsubscribe_hash IS NOT NULL
   AND trim(r.unsubscribe_hash) <> ''
ON CONFLICT (token_hash) DO NOTHING;

ALTER TABLE marketing_email_campaigns
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS marketing_email_campaigns_active_idx
  ON marketing_email_campaigns(created_at DESC, id)
  WHERE archived_at IS NULL;

ALTER TABLE marketing_email_suppressions
  ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT 'unsubscribed';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'marketing_email_suppressions'::regclass
      AND conname = 'marketing_email_suppressions_reason_check'
  ) THEN
    ALTER TABLE marketing_email_suppressions
      ADD CONSTRAINT marketing_email_suppressions_reason_check
      CHECK (reason IN ('unsubscribed', 'admin_block', 'hard_bounce', 'complaint'));
  END IF;
END $$;
