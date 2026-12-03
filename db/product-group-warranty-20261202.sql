-- Catalogue terms for current groups, including two legacy accessory listings.
CREATE FUNCTION gaeru_catalog_warranty_months(product_category text, product_slug text)
RETURNS smallint LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN product_category = 'accessory' OR product_slug IN ('gaeru-p185', 'dau-chuyen-doi-micro-gaeru') THEN 0
    WHEN product_category IN ('audio', 'video') THEN 12
  END::smallint;
$$;

-- Existing order lines retain the classification rule in force before this migration.
-- New lines use the linked catalogue group even when a title mentions an accessory.
CREATE FUNCTION gaeru_order_warranty_months(variant uuid, item_name text, legacy boolean)
RETURNS smallint LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN legacy AND (item_name ILIKE '%P185%' OR item_name ILIKE '%Đầu chuyển đổi%') THEN 0
    ELSE COALESCE(
      (SELECT gaeru_catalog_warranty_months(p.category, p.slug)
         FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = variant),
      CASE WHEN item_name ILIKE '%P185%' OR item_name ILIKE '%Đầu chuyển đổi%' THEN 0 ELSE 12 END)
    END::smallint;
$$;

ALTER TABLE order_items ADD COLUMN warranty_months smallint CHECK (warranty_months IN (0, 12));

CREATE FUNCTION gaeru_set_purchase_warranty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.warranty_months := gaeru_order_warranty_months(NEW.variant_id, NEW.product_name, false);
  RETURN NEW;
END;
$$;

CREATE TRIGGER gaeru_purchase_warranty BEFORE INSERT ON order_items
  FOR EACH ROW EXECUTE FUNCTION gaeru_set_purchase_warranty();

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
    SELECT oi.* FROM order_items oi
     WHERE oi.order_id = target
  LOOP
    IF COALESCE(i.warranty_months, gaeru_order_warranty_months(i.variant_id, i.product_name, true)) = 0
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
       AND COALESCE(oi.warranty_months, gaeru_order_warranty_months(oi.variant_id, oi.product_name, true)) = 12;
  END IF;
END;
$$;
