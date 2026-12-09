-- Serialize the backfill with writers from the previous release.
LOCK TABLE order_idempotency_keys, checkout_abandoned_attempts IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE checkout_attempt_ledger (
  owner_key text NOT NULL,
  attempt_key text NOT NULL CHECK (attempt_key ~ '^[a-f0-9]{64}$'),
  client_key text CHECK (client_key ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('issued', 'claimed', 'completed', 'abandoned', 'needs_review')),
  request_hash text,
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  payment_intent_id uuid REFERENCES checkout_payment_intents(id) ON DELETE SET NULL,
  PRIMARY KEY (owner_key, attempt_key),
  UNIQUE (owner_key, client_key)
);

CREATE INDEX checkout_attempt_ledger_order_idx ON checkout_attempt_ledger(order_id) WHERE order_id IS NOT NULL;
CREATE INDEX checkout_attempt_ledger_payment_intent_idx ON checkout_attempt_ledger(payment_intent_id) WHERE payment_intent_id IS NOT NULL;
CREATE INDEX order_idempotency_keys_attempt_idx ON order_idempotency_keys(idempotency_key);

CREATE FUNCTION gaeru_checkout_canonical_owner(scope text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE
    WHEN scope LIKE 'customer:%' THEN scope
    WHEN scope LIKE 'session:%:%' THEN 'session:' || split_part(scope, ':', 2)
  END
$$;

WITH known AS (
  SELECT gaeru_checkout_canonical_owner(scope_key) AS owner_key, idempotency_key, status, request_hash, order_id,
         count(*) OVER (PARTITION BY gaeru_checkout_canonical_owner(scope_key), idempotency_key) AS matches
  FROM order_idempotency_keys WHERE idempotency_key ~ '^[a-f0-9]{64}$'
)
INSERT INTO checkout_attempt_ledger(owner_key, attempt_key, state, request_hash, order_id)
SELECT DISTINCT ON (owner_key, idempotency_key) owner_key, idempotency_key,
       CASE WHEN matches > 1 THEN 'needs_review' WHEN status = 'completed' THEN 'completed' ELSE 'claimed' END,
       CASE WHEN matches = 1 THEN request_hash END,
       CASE WHEN matches = 1 AND status = 'completed' THEN order_id END
FROM known WHERE owner_key IS NOT NULL;

INSERT INTO checkout_attempt_ledger(owner_key, attempt_key, state)
SELECT owner_key, attempt_key, 'abandoned' FROM checkout_abandoned_attempts
ON CONFLICT (owner_key, attempt_key) DO UPDATE SET state = 'needs_review', request_hash = NULL, order_id = NULL;

-- Retained by database-first deployments and by an application-only rollback.
CREATE OR REPLACE FUNCTION gaeru_guard_abandoned_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner text := gaeru_checkout_canonical_owner(NEW.scope_key);
  attempt_state text;
BEGIN
  IF owner IS NULL OR NEW.idempotency_key !~ '^[a-f0-9]{64}$' THEN RETURN NEW; END IF;
  PERFORM gaeru_checkout_attempt_lock(owner, NEW.idempotency_key);
  SELECT state INTO attempt_state FROM checkout_attempt_ledger
    WHERE owner_key = owner AND attempt_key = NEW.idempotency_key;
  IF attempt_state = 'issued' OR (attempt_state IN ('claimed','completed') AND EXISTS (
    SELECT 1 FROM order_idempotency_keys k
    WHERE k.scope_key = NEW.scope_key AND k.idempotency_key = NEW.idempotency_key AND k.expires_at > now()
  )) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Checkout attempt requires reconciliation' USING ERRCODE = '23514';
END $$;

CREATE FUNCTION gaeru_record_checkout_claim() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner text := gaeru_checkout_canonical_owner(NEW.scope_key);
BEGIN
  IF owner IS NULL OR NEW.idempotency_key !~ '^[a-f0-9]{64}$' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    UPDATE checkout_attempt_ledger SET state = 'claimed', request_hash = NEW.request_hash
      WHERE owner_key = owner AND attempt_key = NEW.idempotency_key AND state = 'issued';
  ELSIF OLD.status = 'in_progress' AND NEW.status = 'completed'
    AND NEW.claim_token = OLD.claim_token AND NEW.order_id IS NOT NULL THEN
    UPDATE checkout_attempt_ledger SET state = 'completed', order_id = NEW.order_id
      WHERE owner_key = owner AND attempt_key = NEW.idempotency_key AND state = 'claimed'
        AND request_hash = NEW.request_hash;
  ELSIF OLD.claim_token = NEW.claim_token AND OLD.status = NEW.status THEN
    RETURN NEW;
  ELSE
    RAISE EXCEPTION 'Checkout attempt cannot change claim ownership' USING ERRCODE = '23514';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Checkout attempt state changed' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER checkout_record_claim
AFTER INSERT OR UPDATE OF status, claim_token ON order_idempotency_keys
FOR EACH ROW EXECUTE FUNCTION gaeru_record_checkout_claim();

CREATE FUNCTION gaeru_protect_checkout_sweep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.idempotency_key ~ '^[a-f0-9]{64}$' AND OLD.status = 'in_progress' AND OLD.expires_at <= now()
    AND EXISTS (SELECT 1 FROM checkout_attempt_ledger
      WHERE owner_key = gaeru_checkout_canonical_owner(OLD.scope_key)
        AND attempt_key = OLD.idempotency_key AND state = 'claimed') THEN
    RETURN NULL;
  END IF;
  RETURN OLD;
END $$;

CREATE TRIGGER checkout_protect_sweep
BEFORE DELETE ON order_idempotency_keys FOR EACH ROW EXECUTE FUNCTION gaeru_protect_checkout_sweep();

CREATE FUNCTION gaeru_guard_checkout_close() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM gaeru_checkout_attempt_lock(NEW.owner_key, NEW.attempt_key);
  UPDATE checkout_attempt_ledger SET state = 'abandoned'
    WHERE owner_key = NEW.owner_key AND attempt_key = NEW.attempt_key AND state = 'issued';
  IF FOUND OR EXISTS (SELECT 1 FROM checkout_attempt_ledger
    WHERE owner_key = NEW.owner_key AND attempt_key = NEW.attempt_key AND state = 'abandoned') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Checkout attempt cannot be closed without reconciliation' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER checkout_guard_close
BEFORE INSERT ON checkout_abandoned_attempts FOR EACH ROW EXECUTE FUNCTION gaeru_guard_checkout_close();
