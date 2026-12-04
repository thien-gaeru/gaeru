const accessoryMessage = 'Phụ kiện thuộc diện đổi, trả trong 7 ngày theo chính sách bán hàng và nằm ngoài chương trình bảo hành 12 tháng.';
const unknownMessage = 'Chưa xác định được sản phẩm trong danh mục. Hãy đối chiếu chứng từ và chọn sản phẩm đủ điều kiện trước khi duyệt bảo hành.';

// Marketplace forms accept catalogue labels and free text for older purchases.
async function findMarketplaceWarranty(client, name) {
  const label = name.trim().normalize('NFC');
  const { rows } = await client.query(`
    SELECT bool_and(gaeru_catalog_warranty_months(p.category, p.slug) = 0) AS all_accessories,
           bool_or(gaeru_catalog_warranty_months(p.category, p.slug) = 0) AS any_accessory,
           array_agg(p.id ORDER BY p.id) AS product_ids
    FROM products p
    WHERE lower(p.name) = lower($1) OR lower(p.slug) = lower($1)
      OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id
                   AND (lower(v.sku) = lower($1) OR lower(p.name || ' · ' || v.name) = lower($1)))
  `, [label]);
  const match = rows[0];
  if (match?.all_accessories !== null && match?.all_accessories !== undefined) {
    const accessory = match.all_accessories === match.any_accessory ? match.all_accessories : null;
    return { accessory, productId: match.product_ids?.length === 1 ? match.product_ids[0] : null };
  }
  if (/^(?:gậy\s+(?:chụp\s+hình\s+)?)?(?:gaeru\s+)?p185$/i.test(label) ||
      /^(?:đầu chuyển đổi|dau chuyen doi)(?:\s+(?:micro\s+)?gaeru)?$/i.test(label)) return { accessory: true, productId: null };
  return { accessory: null, productId: null };
}

async function isMarketplaceAccessory(client, name) {
  return (await findMarketplaceWarranty(client, name)).accessory;
}

module.exports = { accessoryMessage, unknownMessage, findMarketplaceWarranty, isMarketplaceAccessory };
