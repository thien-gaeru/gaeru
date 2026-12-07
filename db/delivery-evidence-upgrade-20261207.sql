-- RMA-03/04/05: Allow a single auditable upgrade of unverified/inferred delivery
-- timestamps ('sync_fallback', 'legacy_inferred') to officially verified timestamps
-- ('carrier_event', 'manual_verified'), while keeping verified delivery clocks
-- strictly immutable. Leaves prior migrations untouched.

CREATE OR REPLACE FUNCTION preserve_order_delivery_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT NULL THEN
    IF OLD.delivered_at_source IN ('sync_fallback', 'legacy_inferred')
       AND NEW.delivered_at IS NOT NULL
       AND NEW.delivered_at_source IN ('carrier_event', 'manual_verified') THEN
      RETURN NEW;
    END IF;
    NEW.delivered_at := OLD.delivered_at;
    NEW.delivered_at_source := COALESCE(OLD.delivered_at_source, NEW.delivered_at_source);
  ELSIF NEW.status = 'completed' THEN
    IF NEW.delivered_at IS NULL THEN
      IF TG_OP = 'INSERT' THEN
        NEW.delivered_at := COALESCE(NEW.updated_at, NEW.created_at, now());
      ELSE
        NEW.delivered_at := now();
      END IF;
      NEW.delivered_at_source := COALESCE(NEW.delivered_at_source, 'manual_completed');
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION preserve_shipment_delivery_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT NULL THEN
    IF OLD.delivered_at_source IN ('sync_fallback', 'legacy_inferred')
       AND NEW.delivered_at IS NOT NULL
       AND NEW.delivered_at_source IN ('carrier_event', 'manual_verified') THEN
      RETURN NEW;
    END IF;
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
        delivered_at_source = COALESCE(NEW.delivered_at_source, delivered_at_source)
    WHERE id = NEW.order_id
      AND (
        delivered_at IS NULL
        OR (
          delivered_at_source IN ('sync_fallback', 'legacy_inferred')
          AND NEW.delivered_at_source IN ('carrier_event', 'manual_verified')
        )
      );
  END IF;
  RETURN NEW;
END $$;
