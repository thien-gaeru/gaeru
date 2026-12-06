-- Stage F: Permanently remove deprecated orders.is_test column after Stage E compatibility rollout.
-- Executed inside the transaction managed by src/migrate.js (no explicit BEGIN/COMMIT).
-- Leaves db/operational-readiness-20261206.sql untouched and preserves all shipping metadata columns.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Acquire exclusive table lock so no concurrent writer can insert is_test=true between check and DROP.
LOCK TABLE orders IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM orders WHERE is_test IS TRUE) THEN
    RAISE EXCEPTION 'Khong the bo is_test: van con don TEST';
  END IF;
END $$;

ALTER TABLE orders DROP COLUMN is_test RESTRICT;
