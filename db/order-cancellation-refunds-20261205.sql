-- An attested, exact manual refund belongs to one cancellation. Keep it in the
-- same transaction as the order status so retries cannot settle it twice.
CREATE TABLE IF NOT EXISTS order_cancellation_refunds (
  order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  amount_vnd integer NOT NULL CHECK (amount_vnd > 0 AND amount_vnd <= 2000000000),
  method text NOT NULL CHECK (length(btrim(method)) BETWEEN 1 AND 64),
  reference text NOT NULL CHECK (length(btrim(reference)) >= 4),
  note text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  legacy_paid_attestation boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
