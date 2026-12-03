const accessoryMessage = 'Phụ kiện thuộc diện đổi, trả trong 7 ngày theo chính sách bán hàng và nằm ngoài chương trình bảo hành 12 tháng.';

// Marketplace forms accept both catalogue selections and free text for older purchases.
async function isMarketplaceAccessory(client, name) {
  const label = name.trim().normalize('NFC');
  const { rows } = await client.query(`
    SELECT bool_and(gaeru_catalog_warranty_months(p.category, p.slug) = 0) AS accessory
    FROM products p
    WHERE lower(p.name) = lower($1) OR lower(p.slug) = lower($1)
      OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id
                   AND (lower(v.sku) = lower($1) OR lower(p.name || ' · ' || v.name) = lower($1)))
  `, [label]);
  return rows[0]?.accessory ?? /(?:^|[^a-z0-9])p185(?:$|[^a-z0-9])|đầu chuyển đổi|dau chuyen doi/i.test(label);
}

module.exports = { accessoryMessage, isMarketplaceAccessory };
