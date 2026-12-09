-- Older workers write the same table during rolling deployment.
CREATE OR REPLACE FUNCTION gaeru_checkout_attempt_lock(owner_key text, attempt_key text)
RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('gaeru:checkout:' || owner_key || ':' || attempt_key, 0));
$$;

CREATE OR REPLACE FUNCTION gaeru_guard_abandoned_checkout()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  canonical_owner text;
BEGIN
  IF NEW.idempotency_key !~ '^[a-f0-9]{64}$' THEN
    RETURN NEW;
  END IF;
  IF NEW.scope_key LIKE 'customer:%' THEN
    canonical_owner := NEW.scope_key;
  ELSIF NEW.scope_key LIKE 'session:%:%' THEN
    canonical_owner := 'session:' || split_part(NEW.scope_key, ':', 2);
  ELSE
    RETURN NEW;
  END IF;

  PERFORM gaeru_checkout_attempt_lock(canonical_owner, NEW.idempotency_key);
  IF EXISTS (
    SELECT 1 FROM checkout_abandoned_attempts t
    WHERE t.owner_key = canonical_owner AND t.attempt_key = NEW.idempotency_key
  ) THEN
    RAISE EXCEPTION 'Checkout attempt already closed' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS order_checkout_abandoned_guard ON order_idempotency_keys;
CREATE TRIGGER order_checkout_abandoned_guard
BEFORE INSERT ON order_idempotency_keys
FOR EACH ROW EXECUTE FUNCTION gaeru_guard_abandoned_checkout();
