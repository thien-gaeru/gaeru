-- Preserve the catalogue terms recorded when a marketplace claim identifies a product.
-- Older claims have no reliable snapshot and keep their existing review path.
ALTER TABLE warranty_activations
  ADD COLUMN external_catalog_product_id uuid,
  ADD COLUMN external_catalog_warranty_months smallint
    CHECK (external_catalog_warranty_months IN (0, 12));
