-- Preserve the earning basis/rate and cumulative reversals independently of
-- the current policy and of whether recovery used balance, cash or Xu debt.
ALTER TABLE customer_loyalty_ledger
  ADD COLUMN IF NOT EXISTS calculation_snapshot jsonb;

-- A spent partial earning also needs a durable zero-balance replay marker.
-- Ordinary zero ledger movements remain forbidden.
ALTER TABLE customer_loyalty_ledger
  DROP CONSTRAINT IF EXISTS customer_loyalty_ledger_points_check;
ALTER TABLE customer_loyalty_ledger
  ADD CONSTRAINT customer_loyalty_ledger_points_check CHECK (
    points <> 0 OR (type = 'refund' AND COALESCE(
      event_key LIKE 'refund-earn:%' OR (
        calculation_snapshot @> '{"version":1,"kind":"earn_reversal"}'::jsonb
        AND jsonb_typeof(calculation_snapshot->'revokedEarnPoints') = 'number'
        AND calculation_snapshot->>'revokedEarnPoints' ~ '^[1-9][0-9]*$'
        AND event_key = 'refund-earn-partial:' || order_id::text || ':' || (calculation_snapshot->>'cumulativeRevokedEarn')
      ), false))
  );

-- A previous application binary cannot safely process a full reversal after
-- the new writer has applied partial reversals. Reject its old marker inside
-- the same transaction so its balance/debt updates roll back as well.
CREATE OR REPLACE FUNCTION guard_partial_loyalty_reversal_writer()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type = 'refund'
     AND NEW.event_key = 'refund-earn:' || NEW.order_id::text
     AND NOT COALESCE(NEW.calculation_snapshot @> '{"version":1,"kind":"earn_reversal"}'::jsonb, false)
     AND EXISTS (
       SELECT 1 FROM customer_loyalty_ledger l
       WHERE l.customer_id=NEW.customer_id AND l.order_id=NEW.order_id
         AND l.event_key LIKE 'refund-earn-partial:' || NEW.order_id::text || ':%'
     ) THEN
    RAISE EXCEPTION 'Partial loyalty reversal requires an updated application writer'
      USING ERRCODE='23514', CONSTRAINT='partial_loyalty_reversal_writer';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_partial_loyalty_reversal_writer ON customer_loyalty_ledger;
CREATE TRIGGER guard_partial_loyalty_reversal_writer
BEFORE INSERT ON customer_loyalty_ledger
FOR EACH ROW EXECUTE FUNCTION guard_partial_loyalty_reversal_writer();
