const accessoryMessage = 'Phụ kiện thuộc diện đổi, trả trong 7 ngày theo chính sách bán hàng và nằm ngoài chương trình bảo hành 12 tháng.';
const unknownMessage = 'Chưa xác định được sản phẩm trong danh mục. Hãy đối chiếu chứng từ và chọn sản phẩm đủ điều kiện trước khi duyệt bảo hành.';

// Marketplace forms accept both catalogue selections and free text for older purchases.
async function isMarketplaceAccessory(client, name) {
  const label = name.trim().normalize('NFC');
  const { rows } = await client.query(`
    SELECT bool_and(gaeru_catalog_warranty_months(p.category, p.slug) = 0) AS all_accessories,
           bool_or(gaeru_catalog_warranty_months(p.category, p.slug) = 0) AS any_accessory
    FROM products p
    WHERE lower(p.name) = lower($1) OR lower(p.slug) = lower($1)
      OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id
                   AND (lower(v.sku) = lower($1) OR lower(p.name || ' · ' || v.name) = lower($1)))
  `, [label]);
  const match = rows[0];
  if (match?.all_accessories !== null && match?.all_accessories !== undefined) {
    return match.all_accessories === match.any_accessory ? match.all_accessories : null;
  }
  if (/^(?:gậy\s+(?:chụp\s+hình\s+)?)?(?:gaeru\s+)?p185$/i.test(label) ||
      /^(?:đầu chuyển đổi|dau chuyen doi)(?:\s+(?:micro\s+)?gaeru)?$/i.test(label)) return true;
  return null;
}

module.exports = { accessoryMessage, unknownMessage, isMarketplaceAccessory };
