-- Audit Remediation Phase 13 (2026-11-28)
-- Covers: REM-030 (rma_token_hash), REM-044 (payment_attempts uniqueness & loyalty ledger immutability/RESTRICT),
--         REM-045 (BEFORE TRUNCATE on immutable ledgers & misa_einvoices RESTRICT),
--         REM-059 (return_quarantine movement, cancelled finance immutability, order_items line_total CHECK),
--         REM-060 (chat bytea cap, sync_website_warranty anonymized_at guard, atomic first-message trigger),
--         REM-076 & REM-077 (functional & composite indexes for PG 19.0 hot queries)

-- 1. REM-044: payment_attempts partial unique constraints (exclude MoMo failed/cancelled sentinel transId '0')
DROP INDEX IF EXISTS idx_payment_attempts_provider_tx_uniq;
CREATE UNIQUE INDEX idx_payment_attempts_provider_tx_uniq
  ON payment_attempts (provider, provider_transaction_id)
  WHERE provider_transaction_id IS NOT NULL AND btrim(provider_transaction_id) NOT IN ('', '0');

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_attempts_single_paid_order
  ON payment_attempts (order_id)
  WHERE status = 'paid';

-- 2. REM-044: customer_loyalty_ledger immutability + ON DELETE RESTRICT
DO $$
DECLARE
  v_con record;
BEGIN
  IF to_regclass('public.customer_loyalty_ledger') IS NOT NULL THEN
    FOR v_con IN
      SELECT con.conname
      FROM pg_constraint con
      WHERE con.conrelid = 'customer_loyalty_ledger'::regclass
        AND con.contype = 'f'
        AND pg_get_constraintdef(con.oid) ILIKE '%REFERENCES customers%'
    LOOP
      EXECUTE format('ALTER TABLE customer_loyalty_ledger DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
    ALTER TABLE customer_loyalty_ledger
      ADD CONSTRAINT customer_loyalty_ledger_customer_id_fkey
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION protect_customer_loyalty_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('gaeru.allow_retention_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  -- Allow FK ON DELETE SET NULL on order_id when a referenced order is permanently deleted
  IF TG_OP = 'UPDATE'
     AND OLD.order_id IS NOT NULL
     AND NEW.order_id IS NULL
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id
     AND NEW.type IS NOT DISTINCT FROM OLD.type
     AND NEW.points IS NOT DISTINCT FROM OLD.points
     AND NEW.balance_after IS NOT DISTINCT FROM OLD.balance_after
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.event_key IS NOT DISTINCT FROM OLD.event_key
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND NOT EXISTS (SELECT 1 FROM orders WHERE id = OLD.order_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Customer loyalty ledger is append-only';
END $$;

DROP TRIGGER IF EXISTS protect_customer_loyalty_ledger ON customer_loyalty_ledger;
CREATE TRIGGER protect_customer_loyalty_ledger
  BEFORE UPDATE OR DELETE ON customer_loyalty_ledger
  FOR EACH ROW EXECUTE FUNCTION protect_customer_loyalty_ledger();

-- 3. REM-045: BEFORE TRUNCATE triggers on immutable ledgers & misa_einvoices ON DELETE RESTRICT
CREATE OR REPLACE FUNCTION prevent_ledger_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Immutable financial/audit ledger cannot be truncated (%)', TG_TABLE_NAME;
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'sales_receipts',
    'inventory_movements',
    'cod_settlement_allocations',
    'carrier_webhook_events',
    'customer_loyalty_ledger',
    'supplier_payments',
    'expense_requests'
  ] LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS protect_%s_truncate ON %I', tbl, tbl);
      EXECUTE format(
        'CREATE TRIGGER protect_%s_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION prevent_ledger_truncate()',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  v_con record;
BEGIN
  IF to_regclass('public.misa_einvoices') IS NOT NULL THEN
    FOR v_con IN
      SELECT con.conname
      FROM pg_constraint con
      WHERE con.conrelid = 'misa_einvoices'::regclass
        AND con.contype = 'f'
        AND pg_get_constraintdef(con.oid) ILIKE '%REFERENCES orders%'
    LOOP
      EXECUTE format('ALTER TABLE misa_einvoices DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
    ALTER TABLE misa_einvoices
      ADD CONSTRAINT misa_einvoices_order_id_fkey
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT;
  END IF;
END $$;

-- 4. REM-059: Cancelled finance row immutability, inventory_movements quarantine audit type, order_items line_total CHECK
CREATE OR REPLACE FUNCTION protect_posted_finance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' OR OLD.status IN ('posted', 'cancelled') THEN
    RAISE EXCEPTION 'Posted or cancelled financial records are immutable';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  v_con record;
BEGIN
  IF to_regclass('public.inventory_movements') IS NOT NULL THEN
    FOR v_con IN
      SELECT con.conname, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      WHERE con.conrelid = 'inventory_movements'::regclass
        AND con.contype = 'c'
        AND (
          pg_get_constraintdef(con.oid) ILIKE '%movement_type%'
          OR pg_get_constraintdef(con.oid) ILIKE '%delta <> 0%'
          OR pg_get_constraintdef(con.oid) ILIKE '%delta != 0%'
        )
    LOOP
      EXECUTE format('ALTER TABLE inventory_movements DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
    ALTER TABLE inventory_movements
      ADD CONSTRAINT inventory_movements_movement_type_check
      CHECK (movement_type IN ('opening','adjustment','transfer_in','transfer_out','sale_reservation','sale_release','legacy_sale_release','purchase_receipt','return_quarantine'));
    ALTER TABLE inventory_movements
      ADD CONSTRAINT inventory_movements_delta_check
      CHECK (delta <> 0 OR movement_type = 'return_quarantine');
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.order_items') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'order_items'::regclass AND conname = 'order_items_line_total_consistent'
  ) THEN
    ALTER TABLE order_items
      ADD CONSTRAINT order_items_line_total_consistent
      CHECK (line_total_vnd = unit_price_vnd * quantity) NOT VALID;
  END IF;
END $$;

-- 5. REM-030: Expand-and-contract hashed RMA capability token column
ALTER TABLE order_after_sales ADD COLUMN IF NOT EXISTS rma_token_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS ix_after_sales_rma_token_hash
  ON order_after_sales (rma_token_hash)
  WHERE rma_token_hash IS NOT NULL;

-- 6. REM-060: Schema hygiene (chat bytea cap, sync_website_warranty anonymized_at guard, atomic first-message trigger)
DO $$
BEGIN
  IF to_regclass('public.shopping_chat_files') IS NOT NULL THEN
    ALTER TABLE shopping_chat_files DROP CONSTRAINT IF EXISTS shopping_chat_files_bytea_cap;
    ALTER TABLE shopping_chat_files
      ADD CONSTRAINT shopping_chat_files_bytea_cap
      CHECK (octet_length(content) <= 26214400) NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION sync_website_warranty(target uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  o orders%ROWTYPE;
  i RECORD;
  unit integer;
  purchase date;
BEGIN
  SELECT * INTO o FROM orders WHERE id = target;
  IF NOT FOUND THEN RETURN; END IF;

  IF o.anonymized_at IS NOT NULL OR (
    o.customer_id IS NULL AND (
      lower(COALESCE(o.email, '')) = 'anonymized@privacy.gaeru.com'
      OR COALESCE(o.customer_name, '') LIKE 'Khách hàng ẩn danh%'
    )
  ) THEN
    RETURN;
  END IF;

  IF o.status = 'cancelled' OR o.return_completed_at IS NOT NULL THEN
    UPDATE warranty_activations
       SET status = CASE WHEN status = 'active' THEN 'revoked' ELSE 'rejected' END,
           reason = CASE
             WHEN o.return_completed_at IS NOT NULL THEN 'Thu hồi tự động do đơn website đã hoàn trả.'
             ELSE 'Đơn website đã hủy.'
           END,
           version = version + 1,
           updated_at = now()
     WHERE automatic = true
       AND order_item_id IN (SELECT id FROM order_items WHERE order_id = target)
       AND status IN ('pending', 'active');
    RETURN;
  END IF;

  IF o.customer_id IS NOT NULL THEN
    UPDATE warranty_activations
       SET customer_id = o.customer_id,
           updated_at = now()
     WHERE order_item_id IN (SELECT id FROM order_items WHERE order_id = target)
       AND customer_id IS NULL;
  END IF;

  purchase := (o.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  FOR i IN
    SELECT oi.*, p.slug AS product_slug, p.category AS product_category
      FROM order_items oi
      LEFT JOIN product_variants pv ON pv.id = oi.variant_id
      LEFT JOIN products p ON p.id = pv.product_id
     WHERE oi.order_id = target
  LOOP
    IF COALESCE(i.product_category, '') = 'accessory'
       OR COALESCE(i.product_slug, '') IN ('gaeru-p185', 'dau-chuyen-doi-micro-gaeru')
       OR i.product_name ILIKE '%P185%'
       OR i.product_name ILIKE '%Đầu chuyển đổi%'
    THEN
      CONTINUE;
    END IF;

    FOR unit IN 1..i.quantity LOOP
      INSERT INTO warranty_activations (
        customer_id, order_item_id, request_key, automatic, unit_number,
        contact_name, contact_phone, contact_address, contact_city
      )
      VALUES (
        o.customer_id, i.id, gen_random_uuid(), true, unit,
        o.customer_name, o.phone, o.address, o.city
      )
      ON CONFLICT DO NOTHING;
    END LOOP;
  END LOOP;

  IF o.status = 'completed' AND o.payment_status = 'paid' AND o.return_completed_at IS NULL THEN
    UPDATE warranty_activations w
       SET status = 'active',
           purchase_date = purchase,
           expires_on = (purchase + interval '1 year')::date,
           reason = 'Tự động kích hoạt theo đơn website đã hoàn tất và thanh toán.',
           version = w.version + 1,
           updated_at = now()
      FROM order_items oi
      LEFT JOIN product_variants pv ON pv.id = oi.variant_id
      LEFT JOIN products p ON p.id = pv.product_id
     WHERE w.automatic = true
       AND w.order_item_id = oi.id
       AND oi.order_id = target
       AND w.status = 'pending'
       AND NOT (
         COALESCE(p.category, '') = 'accessory'
         OR COALESCE(p.slug, '') IN ('gaeru-p185', 'dau-chuyen-doi-micro-gaeru')
         OR oi.product_name ILIKE '%P185%'
         OR oi.product_name ILIKE '%Đầu chuyển đổi%'
       );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION enqueue_shopping_chat_email() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sender = 'customer' THEN
    PERFORM pg_advisory_xact_lock(hashtext('chat-first-msg:' || NEW.thread_id::text));
    IF NOT EXISTS (
      SELECT 1 FROM shopping_chat_messages
      WHERE thread_id = NEW.thread_id AND sender = 'customer' AND id < NEW.id
    ) THEN
      INSERT INTO shopping_chat_email_outbox(thread_id, account_key, bucket, kind)
      SELECT NEW.thread_id, account_key, floor(extract(epoch FROM now()) / 300)::bigint, 'session'
      FROM shopping_chat_email_preferences
      WHERE enabled = true
      ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- 7. REM-076 & REM-077: Functional & composite indexes for PG 19.0 hot queries
CREATE INDEX IF NOT EXISTS idx_carrier_shipments_upper_tracking
  ON carrier_shipments (upper(tracking_number));

CREATE INDEX IF NOT EXISTS idx_orders_phone_digits
  ON orders (regexp_replace(phone, '\D', '', 'g'));

CREATE INDEX IF NOT EXISTS idx_warranty_activations_created_desc
  ON warranty_activations (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_orders_created_status_pay
  ON orders (created_at DESC, status, payment_status);
