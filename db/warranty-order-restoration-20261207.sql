-- WARR-RESTORE-01: Structured provenance for auto-rejected website warranties
-- so restoreOrder() can safely reopen ONLY automatic 12-month warranties that were
-- auto-rejected due to order cancellation (never manually rejected/revoked/returned/0-month).

ALTER TABLE warranty_activations
  ADD COLUMN IF NOT EXISTS auto_rejected_reason_code text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'warranty_activations'::regclass
      AND conname = 'warranty_activations_auto_rejected_reason_code_check'
  ) THEN
    ALTER TABLE warranty_activations
      ADD CONSTRAINT warranty_activations_auto_rejected_reason_code_check
      CHECK (auto_rejected_reason_code IS NULL OR auto_rejected_reason_code IN ('order_cancelled', 'order_returned'));
  END IF;
END $$;

ALTER TABLE warranty_activations
  ADD COLUMN IF NOT EXISTS auto_rejected_order_version integer;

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
           auto_rejected_reason_code = CASE
             WHEN o.return_completed_at IS NOT NULL THEN 'order_returned'
             WHEN status = 'pending' THEN 'order_cancelled'
             ELSE NULL
           END,
           auto_rejected_order_version = CASE
             WHEN o.return_completed_at IS NULL AND status = 'pending' THEN o.management_version
             ELSE NULL
           END,
           version = version + 1,
           updated_at = now()
     WHERE automatic = true
       AND order_item_id IN (SELECT id FROM order_items WHERE order_id = target)
       AND status IN ('pending', 'active')
       AND withdrawn_at IS NULL;
    RETURN;
  END IF;

  IF o.customer_id IS NOT NULL THEN
    UPDATE warranty_activations
       SET customer_id = o.customer_id,
           updated_at = now()
     WHERE order_item_id IN (SELECT id FROM order_items WHERE order_id = target)
       AND customer_id IS NULL
       AND withdrawn_at IS NULL;
  END IF;

  purchase := (o.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  FOR i IN
    SELECT oi.* FROM order_items oi
     WHERE oi.order_id = target
  LOOP
    IF COALESCE(i.warranty_months, 0) = 0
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
           auto_rejected_reason_code = NULL,
           auto_rejected_order_version = NULL,
           version = w.version + 1,
           updated_at = now()
      FROM order_items oi
     WHERE w.automatic = true
       AND w.order_item_id = oi.id
       AND oi.order_id = target
       AND w.status = 'pending'
       AND w.withdrawn_at IS NULL
       AND oi.warranty_months = 12;
  END IF;
END;
$$;
