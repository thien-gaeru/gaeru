-- Wait for order mutations and FOR UPDATE holders, including permanent deletion,
-- before touching dependent items or warranties. Plain order reads remain available.
-- Do not lock order_items first: an insert can hold that table while waiting on
-- the order foreign key.
LOCK TABLE orders IN EXCLUSIVE MODE;

-- An existing automatic warranty is evidence of the terms already granted.
-- A legacy line without such evidence remains NULL for manual reconciliation.
UPDATE order_items i
   SET warranty_months = 12
 WHERE i.warranty_months IS NULL
   AND EXISTS (
     SELECT 1 FROM warranty_activations w
      WHERE w.order_item_id = i.id AND w.automatic = true
   );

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

-- Complete eligible pending records that were left behind by the old rule.
DO $$
DECLARE affected_order record;
BEGIN
  FOR affected_order IN
    SELECT DISTINCT o.id
      FROM orders o
      JOIN order_items i ON i.order_id = o.id
      JOIN warranty_activations w ON w.order_item_id = i.id
     WHERE o.status = 'completed' AND o.payment_status = 'paid'
       AND o.return_completed_at IS NULL
       AND i.warranty_months = 12 AND w.automatic = true AND w.status = 'pending'
       AND w.withdrawn_at IS NULL
  LOOP
    PERFORM sync_website_warranty(affected_order.id);
  END LOOP;
END;
$$;
