-- C01 (06/12/2026): Unify SKU G4 canonical variant name from its verified option value
-- without changing SKU, price, stock, or touching G5/G6.
UPDATE product_variants
SET name = btrim(options->>'Phân loại'),
    updated_at = now()
WHERE upper(btrim(sku)) = 'G4'
  AND lower(btrim(name)) IN ('phiên bản tiêu chuẩn', 'phien ban tieu chuan', 'tiêu chuẩn', 'tieu chuan', 'standard', 'default')
  AND jsonb_typeof(options) = 'object'
  AND COALESCE(btrim(options->>'Phân loại'), '') <> '';
