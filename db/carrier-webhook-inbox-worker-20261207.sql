-- SHIP-INBOX-02: Durable worker lease, retry backoff, attempt tracking, and quarantine
-- error tracking for carrier_webhook_inbox recovery.

ALTER TABLE carrier_webhook_inbox
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS lease_token text,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text;

CREATE INDEX IF NOT EXISTS carrier_webhook_inbox_worker_due_idx
  ON carrier_webhook_inbox(next_attempt_at ASC, received_at ASC, id ASC)
  WHERE status = 'pending';
