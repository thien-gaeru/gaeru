-- Operational Readiness Remediation (06/12/2026 — Phương án A, T07, T15):
-- 1. Separate carrier fee, GAERU subsidy, customer fee, and quote snapshot on orders.
-- 2. Add system-level is_test flag on orders so TEST orders are automatically isolated
--    from real warehouse stock, carrier waybills, real customer email/SMS, and revenue.
-- 3. Align default boilerplate shipping_note with Phương án A (conditional/address-based quote).

ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS carrier_shipping_fee_vnd integer;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_subsidy_vnd integer NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_quote_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'orders'::regclass AND conname = 'orders_carrier_shipping_fee_nonneg'
  ) THEN
    ALTER TABLE orders ADD CONSTRAINT orders_carrier_shipping_fee_nonneg
      CHECK (carrier_shipping_fee_vnd IS NULL OR carrier_shipping_fee_vnd >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'orders'::regclass AND conname = 'orders_shipping_subsidy_nonneg'
  ) THEN
    ALTER TABLE orders ADD CONSTRAINT orders_shipping_subsidy_nonneg
      CHECK (shipping_subsidy_vnd >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS orders_is_test_idx ON orders(is_test) WHERE is_test = true;

ALTER TABLE order_admin_email_outbox
  DROP CONSTRAINT IF EXISTS order_admin_email_outbox_status_check,
  ADD CONSTRAINT order_admin_email_outbox_status_check
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'skipped'));

UPDATE store_settings
SET setting_value = '"Phí giao hàng được tính theo địa chỉ giao hàng và điều kiện áp dụng tại thời điểm đặt đơn."'::jsonb,
    updated_at = now()
WHERE setting_key = 'shipping_note'
  AND setting_value IN (
    '"Miễn phí vận chuyển toàn quốc"'::jsonb,
    '"Miễn phí giao hàng toàn quốc"'::jsonb,
    '"Miễn phí giao hàng toàn quốc."'::jsonb
  );
