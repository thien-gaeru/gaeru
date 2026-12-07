-- SHIP-INBOX-01: Durable inbox for authenticated carrier webhooks arriving before
-- carrier_shipments finishes committing. Leaves carrier_webhook_events strictly append-only.
CREATE TABLE IF NOT EXISTS carrier_webhook_inbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  carrier_id text NOT NULL CHECK (carrier_id IN ('viettel', 'jt', 'spx', 'ghn', 'ghtk')),
  tracking_number text NOT NULL DEFAULT '',
  carrier_order_id text NOT NULL DEFAULT '',
  event_fingerprint text NOT NULL,
  provider_event_id text,
  provider_event_time timestamptz,
  delivery_event_time timestamptz,
  event_time_malformed boolean NOT NULL DEFAULT false,
  normalized_status text NOT NULL,
  raw_status text,
  description text NOT NULL DEFAULT '',
  raw_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'replayed', 'expired')),
  matched_shipment_id uuid,
  matched_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  CONSTRAINT carrier_webhook_inbox_dedupe_unique UNIQUE (carrier_id, event_fingerprint)
);

CREATE INDEX IF NOT EXISTS carrier_webhook_inbox_pending_tracking_idx
  ON carrier_webhook_inbox(carrier_id, tracking_number, received_at ASC)
  WHERE status = 'pending' AND tracking_number <> '';

CREATE INDEX IF NOT EXISTS carrier_webhook_inbox_pending_order_idx
  ON carrier_webhook_inbox(carrier_id, carrier_order_id, received_at ASC)
  WHERE status = 'pending' AND carrier_order_id <> '';
