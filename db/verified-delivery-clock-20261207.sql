-- RMA-02: Preserve delivery timestamp provenance alongside immutable delivery clocks.
-- Leaves db/audit-return-delivery-clock.sql untouched and never mutates existing timestamps.

ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at_source text;
ALTER TABLE carrier_shipments ADD COLUMN IF NOT EXISTS delivered_at_source text;

UPDATE carrier_shipments
SET delivered_at_source = 'legacy_inferred'
WHERE delivered_at IS NOT NULL AND delivered_at_source IS NULL;

UPDATE orders
SET delivered_at_source = 'legacy_inferred'
WHERE delivered_at IS NOT NULL AND delivered_at_source IS NULL;

CREATE OR REPLACE FUNCTION preserve_order_delivery_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT NULL THEN
    NEW.delivered_at := OLD.delivered_at;
    NEW.delivered_at_source := COALESCE(OLD.delivered_at_source, NEW.delivered_at_source);
  ELSIF NEW.status = 'completed' THEN
    IF NEW.delivered_at IS NULL THEN
      IF TG_OP = 'INSERT' THEN
        NEW.delivered_at := COALESCE(NEW.updated_at, NEW.created_at, now());
        NEW.delivered_at_source := COALESCE(NEW.delivered_at_source, 'legacy_inferred');
      ELSE
        NEW.delivered_at := now();
        NEW.delivered_at_source := COALESCE(NEW.delivered_at_source, 'manual_completed');
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION preserve_shipment_delivery_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT NULL THEN
    NEW.delivered_at := OLD.delivered_at;
    NEW.delivered_at_source := COALESCE(OLD.delivered_at_source, NEW.delivered_at_source);
  ELSIF NEW.status = 'delivered' THEN
    IF NEW.delivered_at IS NULL THEN
      IF TG_OP = 'INSERT' THEN
        NEW.delivered_at := COALESCE(NEW.last_synced_at, NEW.updated_at, now());
      ELSE
        NEW.delivered_at := now();
      END IF;
      NEW.delivered_at_source := COALESCE(NEW.delivered_at_source, 'sync_fallback');
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION copy_shipment_delivery_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.delivered_at IS NOT NULL THEN
    UPDATE orders
    SET delivered_at = NEW.delivered_at,
        delivered_at_source = COALESCE(delivered_at_source, NEW.delivered_at_source)
    WHERE id = NEW.order_id AND delivered_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
