-- MP-RESTOCK-02 & MP-RESTOCK-03: Separate authoritative internal handover lifecycle and
-- manual/automatic stock-reversal metadata from mutable provider raw_payload snapshots.

ALTER TABLE marketplace_orders
  ADD COLUMN IF NOT EXISTS handover_state text NOT NULL DEFAULT 'not_handed_over',
  ADD COLUMN IF NOT EXISTS ever_shipped_at timestamptz,
  ADD COLUMN IF NOT EXISTS reversal_metadata jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'marketplace_orders'::regclass
      AND conname = 'marketplace_orders_handover_state_check'
  ) THEN
    ALTER TABLE marketplace_orders
      ADD CONSTRAINT marketplace_orders_handover_state_check
      CHECK (handover_state IN ('not_handed_over', 'handed_over', 'unknown'));
  END IF;
END $$;

-- Conservative backfill:
-- 1. Any order currently shipped/completed is monotonically marked handed_over.
UPDATE marketplace_orders
   SET handover_state = 'handed_over',
       ever_shipped_at = COALESCE(ever_shipped_at, updated_at, created_at)
 WHERE status IN ('shipped', 'completed')
   AND handover_state <> 'handed_over';

-- 2. Any legacy cancelled/returned order that deducted stock but has not reversed it
-- has unknown handover provenance -> fail closed ('unknown'), never auto-restock.
UPDATE marketplace_orders
   SET handover_state = 'unknown'
 WHERE status IN ('cancelled', 'returned')
   AND stock_deducted = true
   AND stock_reversed = false
   AND handover_state = 'not_handed_over';

-- 3. Preserve legacy internal _reversal metadata into authoritative reversal_metadata
-- ONLY for orders whose stock was genuinely reversed.
UPDATE marketplace_orders
   SET reversal_metadata = raw_payload->'_reversal'
 WHERE stock_reversed = true
   AND reversal_metadata IS NULL
   AND raw_payload IS NOT NULL
   AND jsonb_typeof(raw_payload) = 'object'
   AND raw_payload ? '_reversal'
   AND jsonb_typeof(raw_payload->'_reversal') = 'object';
