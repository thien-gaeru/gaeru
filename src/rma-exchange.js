'use strict';
const { z } = require('zod');
const { createHash, randomUUID } = require('node:crypto');
const { withTransaction } = require('./db');
const { appendAudit } = require('./audit');
const inventory = require('./inventory');
const fail = (message, status = 409) => Object.assign(new Error(message), { status });
const common = { version: z.number().int().positive(), requestKey: z.string().uuid(), reason: z.string().trim().min(5).max(1000) };
const issueSchema = z.object({ ...common, warehouseId: z.string().uuid(), confirmedReceivedAll: z.literal(true), items: z.array(z.object({
  orderItemId: z.string().uuid(), replacementVariantId: z.string().uuid(), quantity: z.number().int().min(1).max(99)
}).strict()).min(1).max(30).refine(items => new Set(items.map(item => item.orderItemId)).size === items.length) }).strict();
const voidSchema = z.object({ ...common, issueId: z.string().uuid() }).strict();
function authorize(actor) {
  if (!actor?.permissions?.includes('orders.write') || !actor.permissions.includes('inventory.approve')) throw fail('Cần quyền xử lý đơn và duyệt kho để xuất/hoàn lại hàng đổi mới.', 403);
}
async function readIssue(client, caseId, issueId = null) {
  const row = (await client.query(`SELECT id,case_id AS "caseId",warehouse_id AS "warehouseId",warehouse_name AS "warehouseName",status,reason,created_by AS "createdBy",created_at AS "createdAt",voided_by AS "voidedBy",voided_at AS "voidedAt",void_reason AS "voidReason"
    FROM rma_exchange_issues WHERE case_id=$1 AND ($2::uuid IS NULL AND status='posted' OR id=$2) ORDER BY created_at DESC LIMIT 1`, [caseId, issueId])).rows[0];
  if (!row) return null;
  row.items = (await client.query(`SELECT order_item_id AS "orderItemId",replacement_variant_id AS "replacementVariantId",inventory_movement_id AS "inventoryMovementId",sku,variant_name AS "variantName",quantity,unit_price_vnd AS "unitPriceVnd" FROM rma_exchange_issue_items WHERE issue_id=$1 ORDER BY order_item_id`, [row.id])).rows;
  return row;
}
async function readIssuesBatch(client, caseIds) {
  const map = new Map();
  if (!Array.isArray(caseIds) || !caseIds.length) return map;
  const rows = (await client.query(`SELECT DISTINCT ON (case_id) id,case_id AS "caseId",warehouse_id AS "warehouseId",warehouse_name AS "warehouseName",status,reason,created_by AS "createdBy",created_at AS "createdAt",voided_by AS "voidedBy",voided_at AS "voidedAt",void_reason AS "voidReason"
    FROM rma_exchange_issues WHERE case_id=ANY($1::uuid[]) AND status='posted' ORDER BY case_id, created_at DESC`, [caseIds])).rows;
  if (!rows.length) return map;
  const issueIds = rows.map(r => r.id);
  const items = (await client.query(`SELECT issue_id AS "issueId",order_item_id AS "orderItemId",replacement_variant_id AS "replacementVariantId",inventory_movement_id AS "inventoryMovementId",sku,variant_name AS "variantName",quantity,unit_price_vnd AS "unitPriceVnd" FROM rma_exchange_issue_items WHERE issue_id=ANY($1::uuid[]) ORDER BY order_item_id`, [issueIds])).rows;
  const itemsByIssue = new Map();
  for (const it of items) {
    const arr = itemsByIssue.get(it.issueId) || [];
    const { issueId, ...rest } = it;
    arr.push(rest);
    itemsByIssue.set(it.issueId, arr);
  }
  for (const row of rows) {
    row.items = itemsByIssue.get(row.id) || [];
    map.set(row.caseId, row);
  }
  return map;
}
async function sourceItems(client, orderId) {
  return (await client.query(`SELECT i.id AS "orderItemId",i.variant_id AS "variantId",v.product_id AS "productId",i.product_name AS "productName",i.variant_name AS "variantName",i.sku,i.quantity,i.unit_price_vnd AS "unitPriceVnd" FROM order_items i LEFT JOIN product_variants v ON v.id=i.variant_id WHERE i.order_id=$1 ORDER BY i.id`, [orderId])).rows;
}
function eligibility(row, issue) {
  if (row.kind !== 'return' || row.return_type !== 'exchange') return 'Hồ sơ không phải đổi mới 1:1.';
  if (row.status !== 'received' || row.inbound_status !== 'delivered_to_warehouse') return 'Xác nhận đã nhận đủ hàng về kho trước khi xuất hàng đổi.';
  if (String(row.inspection_notes || '').trim().length < 5) return 'Ghi kết quả thẩm định kỹ thuật trước khi xuất hàng đổi.';
  if (issue) return 'Đã có chứng từ xuất kho đang hiệu lực. Không xuất lặp.';
  return null;
}
const maxExchangeLines = 30;
const unavailableStock = 'Chưa có kho đủ hàng đổi cho toàn bộ đơn theo từng phiên bản và số lượng. Vui lòng kiểm tra lại tồn kho hoặc thống nhất phương án hoàn tiền với khách.';

function findWarehousePlan(items, warehouseId) {
  const balances = new Map();
  for (const item of items) {
    for (const candidate of item.candidates) {
      balances.set(candidate.variantId, Number(candidate.stock.find(stock => stock.warehouseId === warehouseId)?.quantity || 0));
    }
  }

  const itemsByProduct = new Map();
  for (const item of items) {
    const variants = item.candidates
      .filter(candidate => balances.get(candidate.variantId) >= item.quantity)
      .map(candidate => candidate.variantId);
    if (!variants.length) return null;
    variants.sort((a, b) => Number(b === item.variantId) - Number(a === item.variantId) || a.localeCompare(b));
    const group = itemsByProduct.get(item.productId) || [];
    group.push({ ...item, variants });
    itemsByProduct.set(item.productId, group);
  }

  const replacements = {};
  let attemptsRemaining = 20000;
  for (const group of itemsByProduct.values()) {
    group.sort((a, b) => a.variants.length - b.variants.length || b.quantity - a.quantity);
    const variants = [...new Set(group.flatMap(item => item.variants))];
    if (group.reduce((total, item) => total + item.quantity, 0) > variants.reduce((total, id) => total + balances.get(id), 0)) return null;
    const checked = new Set();
    function assign(index) {
      if (index === group.length) return true;
      if (--attemptsRemaining < 0) throw fail('Chưa thể xác minh toàn bộ phương án xuất đổi. Vui lòng kiểm tra lại cấu hình kho và phiên bản sản phẩm.', 503);
      const key = index + ':' + variants.map(id => balances.get(id)).join(',');
      if (checked.has(key)) return false;
      const item = group[index];
      for (const variantId of item.variants) {
        const before = balances.get(variantId);
        if (before < item.quantity) continue;
        balances.set(variantId, before - item.quantity);
        replacements[item.orderItemId] = variantId;
        if (assign(index + 1)) return true;
        balances.set(variantId, before);
      }
      checked.add(key);
      return false;
    }
    if (!assign(0)) return null;
  }
  return replacements;
}

async function readExchangeAvailability(client, orderId) {
  const items = await sourceItems(client, orderId);
  const warehouses = (await client.query('SELECT id,code,name FROM warehouses WHERE active=true ORDER BY code')).rows;
  const productIds = [...new Set(items.map(item => item.productId).filter(Boolean))];
  const allProductVariants = productIds.length
    ? (await client.query(
        `SELECT v.id AS "variantId",v.product_id AS "productId",v.sku,v.name,v.price_vnd AS "priceVnd"
         FROM product_variants v JOIN products p ON p.id=v.product_id
         WHERE v.product_id=ANY($1::uuid[]) AND v.active=true AND p.active=true AND p.deleted_at IS NULL
         ORDER BY v.sku`,
        [productIds]
      )).rows
    : [];
  for (const item of items) {
    item.candidates = item.productId
      ? allProductVariants
          .filter(v => v.productId === item.productId && (v.variantId === item.variantId || Number(v.priceVnd) === Number(item.unitPriceVnd)))
          .map(({ productId: _pid, ...c }) => ({ ...c }))
      : [];
  }
  const allCandidateIds = [...new Set(items.flatMap(item => item.candidates.map(c => c.variantId)))];
  const stockByVariant = new Map();
  if (allCandidateIds.length) {
    const stockRows = (await client.query('SELECT s.variant_id AS "variantId",s.warehouse_id AS "warehouseId",s.quantity FROM warehouse_stock s JOIN warehouses w ON w.id=s.warehouse_id WHERE s.variant_id=ANY($1::uuid[]) AND w.active=true ORDER BY s.warehouse_id', [allCandidateIds])).rows;
    for (const sr of stockRows) {
      const list = stockByVariant.get(sr.variantId) || [];
      list.push({ warehouseId: sr.warehouseId, quantity: sr.quantity });
      stockByVariant.set(sr.variantId, list);
    }
  }
  for (const item of items) {
    for (const candidate of item.candidates) candidate.stock = stockByVariant.get(candidate.variantId) || [];
  }
  if (!items.length || items.length > maxExchangeLines || items.some(item => !item.variantId || !item.productId || !item.candidates.length || item.quantity < 1 || item.quantity > 99)) {
    return { warehouses: [], items, reason: 'Không thể lập phương án đổi cho toàn bộ dòng hàng và số lượng của đơn. Vui lòng đối chiếu với khách để xử lý.' };
  }
  const available = [];
  for (const warehouse of warehouses) {
    const replacements = findWarehousePlan(items, warehouse.id);
    if (replacements) available.push({ ...warehouse, replacements });
  }
  return { warehouses: available, items, reason: available.length ? null : unavailableStock };
}

async function exchangeOptions(pool, caseId) {
  const row = (await pool.query('SELECT * FROM order_after_sales WHERE id=$1', [caseId])).rows[0];
  if (!row) throw fail('Không tìm thấy hồ sơ RMA.', 404);
  const issue = await readIssue(pool, caseId);
  const blocked = eligibility(row, issue);
  const availability = blocked ? { warehouses: [], items: [], reason: blocked } : await readExchangeAvailability(pool, row.order_id);
  return { caseId, version: row.version, eligible: !availability.reason, scope: 'full_order_same_product_no_price_difference', ...availability, issue };
}
async function request(client, caseId, data, actor, operation, work) {
  const key = 'rma-exchange:' + data.requestKey;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
  const canonical = { caseId, ...data, ...(data.items ? { items: [...data.items].sort((a, b) => a.orderItemId.localeCompare(b.orderItemId)) } : {}) };
  const hash = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  const previous = (await client.query('SELECT operation_type,request_hash,result,actor_username FROM inventory_requests WHERE request_key=$1', [key])).rows[0];
  if (previous) {
    if (previous.operation_type !== operation || previous.request_hash !== hash || previous.actor_username !== actor.username) throw fail('Mã yêu cầu đã được dùng cho nội dung hoặc nhân sự khác.');
    return { ...previous.result, existing: true };
  }
  const result = await work();
  await client.query('INSERT INTO inventory_requests(request_key,operation_type,request_hash,result,actor_username) VALUES($1,$2,$3,$4,$5)', [key, operation, hash, JSON.stringify(result), actor.username]);
  return result;
}
async function lockCase(client, caseId, version = null) {
  // Match order deletion/restoration: lock the original order before its case.
  // This also serializes a new issue against deletion's open-document check.
  const reference = (await client.query('SELECT order_id FROM order_after_sales WHERE id=$1', [caseId])).rows[0];
  if (!reference) throw fail('Không tìm thấy hồ sơ RMA.', 404);
  const order = (await client.query('SELECT id,order_number,customer_id,customer_name,address,email,phone,anonymized_at FROM orders WHERE id=$1 FOR UPDATE', [reference.order_id])).rows[0];
  if (!order) throw fail('Không tìm thấy đơn gốc của hồ sơ RMA.', 404);
  const row = (await client.query('SELECT * FROM order_after_sales WHERE id=$1 FOR UPDATE', [caseId])).rows[0];
  if (!row) throw fail('Không tìm thấy hồ sơ RMA.', 404);
  if (row.order_id !== order.id || (version !== null && row.version !== version)) throw fail('Hồ sơ RMA đã thay đổi. Tải lại trước khi xuất hoặc hoàn lại kho.');
  return { ...row, order_number: order.order_number, customer_id: order.customer_id, customer_name: order.customer_name, address: order.address, email: order.email, phone: order.phone, anonymized_at: order.anonymized_at };
}
async function adjust(client, issueId, warehouseId, items, direction, actor, reason) {
  const quantities = new Map();
  for (const item of items) quantities.set(item.replacementVariantId, (quantities.get(item.replacementVariantId) || 0) + item.quantity);
  const movements = new Map();
  for (const [variantId, quantity] of [...quantities].sort(([a], [b]) => a.localeCompare(b))) {
    await client.query('SELECT id FROM product_variants WHERE id=$1 FOR UPDATE', [variantId]);
    const before = Number((await client.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [warehouseId, variantId])).rows[0]?.quantity || 0);
    if (direction < 0 && before < quantity) throw fail('Kho đã chọn không đủ hàng đổi mới. Chưa có chứng từ hoặc trừ kho nào được lưu.');
    const requestKey = `rma-${direction < 0 ? 'issue' : 'void'}:${issueId}:${variantId}`;
    await inventory.adjustWarehouseStock(client, { warehouseId, variantId, delta: direction * quantity, expectedQuantity: before, reason, requestKey, actor });
    const movement = (await client.query('SELECT id FROM inventory_movements WHERE event_key=$1', ['adjustment:' + requestKey])).rows[0];
    movements.set(variantId, movement.id);
  }
  return movements;
}
async function issueExchange(pool, { caseId, data, actor }) {
  authorize(actor); data = issueSchema.parse(data);
  const result = await withTransaction(pool, client => request(client, caseId, data, actor, 'rma_exchange_issue', async () => {
    const row = await lockCase(client, caseId, data.version), existing = await readIssue(client, caseId);
    const reason = eligibility(row, existing); if (reason) throw fail(reason);
    const original = await sourceItems(client, row.order_id);
    if (original.length !== data.items.length || original.some(item => !item.variantId || !item.productId || !data.items.some(selected => selected.orderItemId === item.orderItemId && selected.quantity === item.quantity))) throw fail('Chỉ hỗ trợ đổi toàn bộ đơn, đúng từng dòng và số lượng hàng đã nhận; không đổi một phần.');
    const warehouse = (await client.query('SELECT id,name FROM warehouses WHERE id=$1 AND active=true', [data.warehouseId])).rows[0];
    if (!warehouse) throw fail('Kho xuất không còn hoạt động.');
    const selected = [];
    for (const item of [...data.items].sort((a, b) => a.replacementVariantId.localeCompare(b.replacementVariantId))) {
      const source = original.find(value => value.orderItemId === item.orderItemId);
      const variant = (await client.query('SELECT v.id,v.sku,v.name,v.product_id,v.price_vnd,v.active,p.active AS product_active,p.deleted_at FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=$1 FOR UPDATE OF v', [item.replacementVariantId])).rows[0];
      if (!variant || !variant.active || !variant.product_active || variant.deleted_at || variant.product_id !== source.productId || (variant.id !== source.variantId && variant.price_vnd !== source.unitPriceVnd)) throw fail('Chỉ đổi phiên bản cùng sản phẩm, cùng đơn giá đã mua; không hỗ trợ bù hoặc hoàn chênh lệch.');
      selected.push({ ...item, sku: variant.sku, variantName: variant.name, unitPriceVnd: source.unitPriceVnd });
    }
    const issueId = randomUUID();
    await client.query('INSERT INTO rma_exchange_issues(id,case_id,warehouse_id,warehouse_name,reason,created_by) VALUES($1,$2,$3,$4,$5,$6)', [issueId, caseId, warehouse.id, warehouse.name, data.reason, actor.username]);
    const moves = await adjust(client, issueId, warehouse.id, selected, -1, actor, 'Xuất hàng đổi RMA ' + (row.rma_number || caseId) + ': ' + data.reason);
    for (const item of selected) await client.query('INSERT INTO rma_exchange_issue_items(issue_id,order_item_id,replacement_variant_id,inventory_movement_id,sku,variant_name,quantity,unit_price_vnd) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [issueId, item.orderItemId, item.replacementVariantId, moves.get(item.replacementVariantId), item.sku, item.variantName, item.quantity, item.unitPriceVnd]);
    const version = (await client.query("UPDATE order_after_sales SET version=version+1,outbound_status='preparing',outbound_carrier=NULL,outbound_tracking_number=NULL,updated_at=now() WHERE id=$1 RETURNING version", [caseId])).rows[0].version;
    const issue = await readIssue(client, caseId, issueId);
    await appendAudit(client, { actor, action: 'rma.exchange.issue', entityType: 'order_after_sales', entityId: caseId, metadata: { issue, requestKey: data.requestKey, confirmedReceivedAll: true, scope: 'full_order_same_product_no_price_difference' } });
    return { issue, version, existing: false };
  }));
  try { require('./cache').invalidateTags(['orders', 'product:list', 'catalog', 'search-index', 'stock'], { immediate: true }); } catch {}
  try { require('./inventory-forecast').invalidateForecastCache(''); } catch {}
  return result;
}
async function voidExchange(pool, { caseId, data, actor }) {
  authorize(actor); data = voidSchema.parse(data);
  const result = await withTransaction(pool, client => request(client, caseId, data, actor, 'rma_exchange_void', async () => {
    const row = await lockCase(client, caseId, data.version), issue = await readIssue(client, caseId, data.issueId);
    if (!issue || issue.status !== 'posted' || row.status !== 'received' || !['none', 'preparing'].includes(row.outbound_status)) throw fail('Chỉ hoàn lại chứng từ đang hiệu lực trước khi bàn giao hàng đổi cho vận chuyển.');
    const target = await inventory.resolveActiveRestockWarehouse(client, issue.warehouseId);
    const voidReason = 'Hoàn lại xuất đổi RMA ' + (row.rma_number || caseId) + ': ' + data.reason
      + (target.redirected ? ' (chuyển về kho đang hoạt động do kho xuất gốc đã ngừng hoạt động)' : '');
    await adjust(client, issue.id, target.warehouseId, issue.items, 1, actor, voidReason);
    await client.query("UPDATE rma_exchange_issues SET status='voided',voided_by=$2,voided_at=now(),void_reason=$3 WHERE id=$1", [issue.id, actor.username, data.reason]);
    const version = (await client.query("UPDATE order_after_sales SET version=version+1,outbound_status='none',outbound_carrier=NULL,outbound_tracking_number=NULL,updated_at=now() WHERE id=$1 RETURNING version", [caseId])).rows[0].version;
    await appendAudit(client, {
      actor,
      action: 'rma.exchange.void',
      entityType: 'order_after_sales',
      entityId: caseId,
      metadata: {
        issueId: issue.id,
        reason: data.reason,
        requestKey: data.requestKey,
        restockWarehouseId: target.warehouseId,
        ...(target.redirected ? { redirectedFromWarehouseId: issue.warehouseId } : {})
      }
    });
    return { issue: await readIssue(client, caseId, issue.id), version, existing: false };
  }));
  try { require('./cache').invalidateTags(['orders', 'product:list', 'catalog', 'search-index', 'stock'], { immediate: true }); } catch {}
  try { require('./inventory-forecast').invalidateForecastCache(''); } catch {}
  return result;
}
module.exports = { issueSchema, voidSchema, exchangeOptions, readExchangeAvailability, issueExchange, voidExchange, readIssue, readIssuesBatch, lockCase };
