CREATE TABLE IF NOT EXISTS checkout_abandoned_attempts (
  owner_key text NOT NULL,
  attempt_key text NOT NULL CHECK (attempt_key ~ '^[a-f0-9]{64}$'),
  closed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_key, attempt_key)
);
