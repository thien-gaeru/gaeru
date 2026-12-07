const { Router } = require('express');
const { z } = require('zod');
const { rateLimit } = require('express-rate-limit');
const { withTransaction } = require('./db');
const { requireCsrf } = require('./security');
const { requirePermission } = require('./staff-access');
const { readRecord, writeRecord } = require('./admin-configuration');
const account = require('./marketplace-account');
const {randomUUID}=require('node:crypto');
const { appendAudit } = require('./audit');
const { getConnector, normalizeStatus } = require('./marketplace-connectors');
const { parseStrictPositiveInt } = require('./lib/input-validation');

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function sanitizeProviderPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw ?? {};
  // MP-RESTOCK-03: Never accept provider-supplied _reversal keys into provider snapshot.
  const copy = { ...raw };
  delete copy._reversal;
  return copy;
}

async function recordMarketplaceMovement(client, { eventKey, warehouseId, variant, movementType, delta, quantityBefore, quantityAfter, orderId, reason, actor }) {
  if (!delta || !variant?.sku) return false;
  const res = await client.query(
    `INSERT INTO inventory_movements (
       event_key, warehouse_id, variant_id, sku, product_name, variant_name,
       movement_type, delta, quantity_before, quantity_after,
       reference_type, reference_id, reason, actor_id, actor_username
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'marketplace_order',$11,$12,$13,$14)
     ON CONFLICT (event_key) DO NOTHING
     RETURNING id`,
    [
      eventKey,
      warehouseId,
      variant.id,
      variant.sku,
      variant.productName || '',
      variant.variantName || '',
      movementType,
      delta,
      quantityBefore,
      quantityAfter,
      String(orderId),
      reason,
      actor?.id || null,
      actor?.username || 'omnichannel_worker'
    ]
  );
  return res.rows.length > 0;
}

// -----------------------------------------------------------------------------
// 1. SKU MAPPING ENGINE
// -----------------------------------------------------------------------------
async function resolveVariantForSku(client, channel, shopId, externalSku) {
  if (!externalSku) return null;
  // 1. Check explicit mapping table
  const mapped = await client.query(
    `SELECT variant_id AS "variantId" FROM marketplace_sku_mappings
     WHERE channel = $1 AND shop_id = $2 AND lower(external_sku) = lower($3)`,
    [channel, shopId, String(externalSku).trim()]
  );
  if (mapped.rows.length) return mapped.rows[0].variantId;

  // 2. Fallback to exact SKU in product_variants (excluding soft-deleted products)
  const direct = await client.query(
    `SELECT v.id AS "variantId"
     FROM product_variants v
     JOIN products p ON p.id = v.product_id
     WHERE lower(v.sku) = lower($1) AND v.active = true AND p.deleted_at IS NULL
     LIMIT 1`,
    [String(externalSku).trim()]
  );
  if (direct.rows.length) return direct.rows[0].variantId;

  return null;
}

// -----------------------------------------------------------------------------
// 2. ORDER INGESTION & IDEMPOTENT STOCK LEDGER REVERSE
// -----------------------------------------------------------------------------
async function ingestMarketplaceOrder(client, { channel, shopId, order, autoDeductStock = true, actor }) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`marketplace-order:${channel}:${shopId}:${order.externalOrderId}`]);
  const normStatus = normalizeStatus(channel, order.rawStatus || order.status);

  // Check if order exists
  const existingRes = await client.query(
    `SELECT * FROM marketplace_orders
     WHERE channel = $1 AND shop_id = $2 AND external_order_id = $3
     FOR UPDATE`,
    [channel, shopId, order.externalOrderId]
  );

  let marketplaceOrder;
  const prevRow = existingRes.rows[0] || null;
  const previousStatus = prevRow?.status || null;
  const prevHandoverState = prevRow?.handover_state || 'not_handed_over';
  const prevEverShippedAt = prevRow?.ever_shipped_at || null;
  const sanitizedProviderPayload = sanitizeProviderPayload(order.rawPayload || order);
  if (!prevRow) {
    const initialHandoverState = ['shipped', 'completed'].includes(normStatus)
      ? 'handed_over'
      : (['cancelled', 'returned'].includes(normStatus) ? 'unknown' : 'not_handed_over');
    const initialEverShipped = initialHandoverState === 'handed_over';
    const inserted = await client.query(
      `INSERT INTO marketplace_orders (
         channel, shop_id, external_order_id, order_date, status,
         customer_name, customer_phone, shipping_address, total_amount_vnd,
         items, stock_deducted, stock_reversed, raw_payload,
         handover_state, ever_shipped_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false, false, $11, $12, CASE WHEN $13::boolean THEN now() ELSE NULL END)
       RETURNING *`,
      [
        channel,
        shopId,
        order.externalOrderId,
        order.orderDate || new Date().toISOString().slice(0, 10),
        normStatus,
        order.customerName || '',
        order.customerPhone || '',
        order.shippingAddress || '',
        order.totalAmountVnd || 0,
        JSON.stringify(order.items || []),
        JSON.stringify(sanitizedProviderPayload),
        initialHandoverState,
        initialEverShipped
      ]
    );
    marketplaceOrder = inserted.rows[0];
  } else {
    const prev = prevRow;
    if (['cancelled', 'returned'].includes(prev.status) && !['cancelled', 'returned'].includes(normStatus)) {
      throw fail(`Đơn hàng sàn đã ở trạng thái kết thúc (${prev.status}), không thể chuyển về ${normStatus}.`, 409);
    }
    if (prev.status === 'completed' && ['pending', 'confirmed', 'processing', 'shipped'].includes(normStatus)) {
      throw fail(`Đơn hàng sàn đã hoàn tất, không thể lùi về trạng thái ${normStatus}.`, 409);
    }
    const nextItemsJson = (!prev.stock_deducted && Array.isArray(order.items) && order.items.length > 0)
      ? JSON.stringify(order.items)
      : null;
    // MP-RESTOCK-02: Monotonic handover lifecycle — once handed_over, NEVER regresses back to not_handed_over.
    const nextHandoverState = (
      prevHandoverState === 'handed_over' ||
      Boolean(prevEverShippedAt) ||
      ['shipped', 'completed'].includes(prev.status) ||
      ['shipped', 'completed'].includes(normStatus)
    )
      ? 'handed_over'
      : (prevHandoverState === 'unknown' || prev.status === 'returned' || normStatus === 'returned')
        ? 'unknown'
        : 'not_handed_over';
    // MP-RESTOCK-03: Provider sync ONLY updates raw_payload snapshot; NEVER touches internal reversal_metadata.
    const updated = await client.query(
      `UPDATE marketplace_orders
       SET status = $4, customer_name = COALESCE(NULLIF($5, ''), customer_name),
           total_amount_vnd = CASE WHEN $6 > 0 THEN $6 ELSE total_amount_vnd END,
           raw_payload = $7::jsonb,
           items = COALESCE($8::jsonb, items),
           handover_state = $9,
           ever_shipped_at = CASE WHEN $9 = 'handed_over' THEN COALESCE(ever_shipped_at, now()) ELSE ever_shipped_at END,
           updated_at = now()
       WHERE channel = $1 AND shop_id = $2 AND external_order_id = $3
       RETURNING *`,
      [
        channel,
        shopId,
        order.externalOrderId,
        normStatus,
        order.customerName || '',
        order.totalAmountVnd || 0,
        JSON.stringify(sanitizedProviderPayload),
        nextItemsJson,
        nextHandoverState
      ]
    );
    marketplaceOrder = updated.rows[0];
  }

  const items = Array.isArray(marketplaceOrder.items) ? marketplaceOrder.items : [];

  // Case A: Order confirmed / processing / shipped ➔ Deduct stock atomically across warehouse_stock & product_variants
  if (autoDeductStock && ['confirmed', 'processing', 'shipped', 'completed'].includes(normStatus) && !marketplaceOrder.stock_deducted) {
    let anyDeducted = false;
    const resolvedItems = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const variantId = await resolveVariantForSku(client, channel, shopId, item.externalSku);
      const requestedQty = Number(item.quantity);
      if (!Number.isSafeInteger(requestedQty) || requestedQty < 1) {
        throw fail('Số lượng sản phẩm của đơn sàn không hợp lệ. Chưa trừ tồn.', 409);
      }
      if (!variantId) {
        throw fail('Thiếu mapping SKU ' + String(item.externalSku || '') + '. Chưa trừ tồn của đơn sàn.', 409);
      }
      resolvedItems.push({ index, item, variantId: String(variantId), requestedQty });
    }
    // Sort deterministically by variantId ASC before acquiring any row locks to prevent multi-order deadlocks.
    resolvedItems.sort((a, b) => a.variantId.localeCompare(b.variantId));

    const enrichedByIndex = new Array(items.length);
    const seenVariantCounts = new Map();
    for (const entry of resolvedItems) {
      const { index, item, variantId, requestedQty } = entry;
      const lineOccurrence = (seenVariantCounts.get(variantId) || 0) + 1;
      seenVariantCounts.set(variantId, lineOccurrence);
      const lineSuffix = lineOccurrence > 1 ? `:line${lineOccurrence}` : '';
      const varLock = (await client.query(
        `SELECT v.id, v.stock_quantity, v.sku, v.name AS "variantName", p.name AS "productName"
         FROM product_variants v
         JOIN products p ON p.id = v.product_id
         WHERE v.id = $1 FOR UPDATE OF v`,
        [variantId]
      )).rows[0];
      if (!varLock || Number(varLock.stock_quantity)<requestedQty) throw fail('Tồn nội bộ không đủ cho SKU '+String(item.externalSku||'')+'. Chưa trừ tồn của đơn sàn.',409);

      const allWhRows = (await client.query(
        `SELECT ws.warehouse_id, ws.quantity, w.active, w.code
         FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id
         WHERE ws.variant_id = $1
         ORDER BY ws.warehouse_id ASC
         FOR UPDATE OF ws`,
        [variantId]
      )).rows;
      if (allWhRows.length > 0) {
        const totalWhQty = allWhRows.reduce((sum, w) => sum + Number(w.quantity || 0), 0);
        if (totalWhQty !== Number(varLock.stock_quantity)) {
          throw fail('Tồn kho tổng chưa khớp các kho cho SKU ' + String(item.externalSku || '') + '. Cần đối soát kho trước khi đồng bộ.', 409);
        }
      }
      const whRows = allWhRows.filter(w => w.active === true);
      const allocRows = [...whRows].sort((a, b) =>
        Number(b.code === 'MAIN') - Number(a.code === 'MAIN')
        || (Number(b.quantity) || 0) - (Number(a.quantity) || 0)
        || String(a.warehouse_id).localeCompare(String(b.warehouse_id))
      );

      let actualDeducted = 0;
      const warehouseAllocations = [];
      if (allocRows.length > 0) {
        if(allocRows.reduce((sum,w)=>sum+Math.max(0,Number(w.quantity)||0),0)<requestedQty)throw fail('Tồn kho đang hoạt động không đủ cho SKU '+String(item.externalSku||'')+'. Chưa trừ tồn của đơn sàn.',409);
        let remaining = Math.min(requestedQty, Math.max(0, Number(varLock.stock_quantity) || 0));
        for (const wh of allocRows) {
          if (remaining <= 0) break;
          const qtyBefore = Math.max(0, Number(wh.quantity) || 0);
          const take = Math.min(remaining, qtyBefore);
          if (take <= 0) continue;
          await client.query(
            'UPDATE warehouse_stock SET quantity = quantity - $3, updated_at = now() WHERE warehouse_id = $1 AND variant_id = $2',
            [wh.warehouse_id, variantId, take]
          );
          await recordMarketplaceMovement(client, {
            eventKey: `marketplace-sale:${channel}:${shopId}:${order.externalOrderId}:${variantId}:${wh.warehouse_id}${lineSuffix}`,
            warehouseId: wh.warehouse_id,
            variant: varLock,
            movementType: 'sale_reservation',
            delta: -take,
            quantityBefore: qtyBefore,
            quantityAfter: qtyBefore - take,
            orderId: order.externalOrderId,
            reason: `Trừ tồn đơn sàn ${channel.toUpperCase()} #${order.externalOrderId}`,
            actor
          });
          warehouseAllocations.push({ warehouseId: wh.warehouse_id, quantity: take });
          actualDeducted += take;
          remaining -= take;
        }
      } else {
        const hasAnyWh = (await client.query('SELECT 1 FROM warehouse_stock WHERE variant_id = $1 LIMIT 1', [variantId])).rows.length > 0;
        if (hasAnyWh) {
          throw fail('Tồn kho đang hoạt động không đủ cho SKU ' + String(item.externalSku || '') + '. Chưa trừ tồn của đơn sàn.', 409);
        }
        actualDeducted = Math.min(requestedQty, Math.max(0, Number(varLock.stock_quantity) || 0));
      }

      if (actualDeducted > 0) {
        anyDeducted = true;
        await client.query(
          `UPDATE product_variants
           SET stock_quantity = GREATEST(0, stock_quantity - $2), updated_at = now()
           WHERE id = $1`,
          [variantId, actualDeducted]
        );

        const eventKey = `marketplace-sale:${channel}:${shopId}:${order.externalOrderId}:${variantId}${lineSuffix}`;
        await client.query(
          `INSERT INTO marketplace_sync_events (channel, event_type, external_order_id, event_key, payload, processed)
           VALUES ($1, 'stock_deduction', $2, $3, $4, true)
           ON CONFLICT (event_key) DO NOTHING`,
          [channel, order.externalOrderId, eventKey, JSON.stringify({ variantId, quantity: actualDeducted, warehouseAllocations })]
        );
      }
      enrichedByIndex[index] = { ...item, variantId, deductedQuantity: actualDeducted, warehouseAllocations };
    }
    const enrichedItems = enrichedByIndex.filter(Boolean);
    if (anyDeducted || items.length > 0) {
      await client.query(
        `UPDATE marketplace_orders SET stock_deducted = true, items = $2::jsonb, updated_at = now() WHERE id = $1`,
        [marketplaceOrder.id, JSON.stringify(enrichedItems)]
      );
      marketplaceOrder.stock_deducted = true;
      marketplaceOrder.items = enrichedItems;
    }
  }

  // Case B (MP-RESTOCK-01 & MP-RESTOCK-02): Only auto-release stock on the FIRST pre-handover
  // cancellation when durable handover_state === 'not_handed_over' and ever_shipped_at IS NULL.
  // Repeated CANCELLED syncs (SHIPPED -> CANCELLED -> CANCELLED), returned/refunded orders,
  // or legacy 'unknown' handover orders MUST NEVER auto-restock without explicit warehouse receipt.
  const canAutoReversePreHandoverCancel = Boolean(
    autoDeductStock &&
    normStatus === 'cancelled' &&
    prevHandoverState === 'not_handed_over' &&
    !prevEverShippedAt &&
    marketplaceOrder.handover_state === 'not_handed_over' &&
    !marketplaceOrder.ever_shipped_at &&
    !['shipped', 'completed', 'returned', 'cancelled'].includes(previousStatus) &&
    marketplaceOrder.stock_deducted &&
    !marketplaceOrder.stock_reversed
  );
  if (canAutoReversePreHandoverCancel) {
    marketplaceOrder = await reverseMarketplaceOrderStock(client, {
      marketplaceOrder,
      channel,
      shopId,
      externalOrderId: order.externalOrderId,
      statusLabel: normStatus,
      manual: false,
      reversalMeta: {
        mode: 'auto_pre_handover_cancel',
        reversedAt: new Date().toISOString(),
        reversedBy: actor?.username || 'omnichannel_worker',
        originalStatus: previousStatus || normStatus,
        reason: 'marketplace_cancel_before_handover'
      },
      actor
    });
  }

  return marketplaceOrder;
}

async function reverseMarketplaceOrderStock(client, {
  marketplaceOrder,
  channel,
  shopId,
  externalOrderId,
  statusLabel,
  manual = false,
  reversalMeta = null,
  actor
}) {
  // DB-level atomic idempotency fence: claim stock_reversed = true once under row lock BEFORE mutating stock.
  const claimMeta = reversalMeta || {
    mode: manual ? 'manual_reverse_stock' : 'auto_pre_handover_cancel',
    reversedAt: new Date().toISOString(),
    reversedBy: actor?.username || 'omnichannel_worker',
    originalStatus: marketplaceOrder.status || statusLabel,
    reason: manual ? 'manual_reverse_stock' : 'marketplace_cancel_before_handover'
  };
  const claimedRes = await client.query(
    `UPDATE marketplace_orders
        SET stock_reversed = true,
            reversal_metadata = $2::jsonb,
            updated_at = now()
      WHERE id = $1
        AND stock_deducted = true
        AND stock_reversed = false
      RETURNING *`,
    [marketplaceOrder.id, JSON.stringify(claimMeta)]
  );
  if (!claimedRes.rows.length) {
    return marketplaceOrder;
  }
  const updatedOrder = claimedRes.rows[0];

  const { resolveActiveRestockWarehouse } = require('./inventory');
  const items = Array.isArray(updatedOrder.items) ? updatedOrder.items : [];
  const reverseItems = [];
  for (const item of items) {
    const variantId = item.variantId || await resolveVariantForSku(client, channel, shopId, item.externalSku);
    const qty = item.deductedQuantity !== undefined
      ? Math.max(0, Math.floor(Number(item.deductedQuantity) || 0))
      : Math.max(1, Math.floor(Number(item.quantity) || 1));
    if (variantId && qty > 0) {
      reverseItems.push({ item, variantId: String(variantId), qty });
    }
  }
  reverseItems.sort((a, b) => a.variantId.localeCompare(b.variantId));

  const seenReverseCounts = new Map();
  const redirectedWarehouses = [];
  for (let revIdx = 0; revIdx < reverseItems.length; revIdx++) {
    const { item, variantId, qty } = reverseItems[revIdx];
    const lineOccurrence = (seenReverseCounts.get(variantId) || 0) + 1;
    seenReverseCounts.set(variantId, lineOccurrence);
    const lineSuffix = lineOccurrence > 1 ? `:line${lineOccurrence}` : '';
    const varLock = (await client.query(
      `SELECT v.id, v.sku, v.name AS "variantName", p.name AS "productName"
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
       WHERE v.id = $1 FOR UPDATE OF v`,
      [variantId]
    )).rows[0];
    let reversedInWarehouses = 0;
    let totalActuallyReversed = 0;
    if (Array.isArray(item.warehouseAllocations) && item.warehouseAllocations.length > 0) {
      const sortedAllocs = [...item.warehouseAllocations]
        .filter(alloc => alloc?.warehouseId && Number(alloc.quantity) > 0)
        .sort((a, b) => String(a.warehouseId).localeCompare(String(b.warehouseId)));
      for (const alloc of sortedAllocs) {
        const target = await resolveActiveRestockWarehouse(client, alloc.warehouseId);
        const whRow = (await client.query(
          'SELECT warehouse_id, quantity FROM warehouse_stock WHERE warehouse_id = $1 AND variant_id = $2 FOR UPDATE',
          [target.warehouseId, variantId]
        )).rows[0];
        const allocQty = Number(alloc.quantity);
        const qtyBefore = Math.max(0, Number(whRow?.quantity) || 0);
        const insertedMove = varLock
          ? await recordMarketplaceMovement(client, {
            eventKey: `marketplace-reverse:${channel}:${shopId}:${externalOrderId}:${variantId}:${alloc.warehouseId}${lineSuffix}`,
            warehouseId: target.warehouseId,
            variant: varLock,
            movementType: 'sale_release',
            delta: allocQty,
            quantityBefore: qtyBefore,
            quantityAfter: qtyBefore + allocQty,
            orderId: externalOrderId,
            reason: `Hoàn tồn đơn sàn ${channel.toUpperCase()} (${statusLabel}) #${externalOrderId}` + (target.redirected ? ' (chuyển về kho đang hoạt động)' : ''),
            actor
          })
          : true;
        if (insertedMove) {
          await client.query(
            `INSERT INTO warehouse_stock (warehouse_id, variant_id, quantity, updated_at)
             VALUES ($1, $2, $3, now())
             ON CONFLICT (warehouse_id, variant_id) DO UPDATE
               SET quantity = warehouse_stock.quantity + EXCLUDED.quantity, updated_at = now()`,
            [target.warehouseId, variantId, allocQty]
          );
          totalActuallyReversed += allocQty;
        }
        reversedInWarehouses += allocQty;
        if (target.redirected) {
          redirectedWarehouses.push({ originalWarehouseId: alloc.warehouseId, targetWarehouseId: target.warehouseId, variantId, quantity: allocQty });
        }
      }
    }
    const remainderForWh = qty - reversedInWarehouses;
    if (remainderForWh > 0) {
      const existingWh = (await client.query(
        `SELECT ws.warehouse_id, ws.quantity
         FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id
         WHERE ws.variant_id = $1 AND w.active = true
         ORDER BY (w.code = 'MAIN') DESC, ws.warehouse_id ASC
         LIMIT 1
         FOR UPDATE OF ws`,
        [variantId]
      )).rows[0];
      const fallbackTargetId = existingWh?.warehouse_id || (await resolveActiveRestockWarehouse(client, null)).warehouseId;
      const lockedRem = existingWh || (await client.query(
        'SELECT warehouse_id, quantity FROM warehouse_stock WHERE warehouse_id = $1 AND variant_id = $2 FOR UPDATE',
        [fallbackTargetId, variantId]
      )).rows[0];
      const qtyBefore = Math.max(0, Number(lockedRem?.quantity) || 0);
      const insertedRem = varLock
        ? await recordMarketplaceMovement(client, {
          eventKey: `marketplace-reverse:${channel}:${shopId}:${externalOrderId}:${variantId}:${fallbackTargetId}:rem${lineSuffix}`,
          warehouseId: fallbackTargetId,
          variant: varLock,
          movementType: 'sale_release',
          delta: remainderForWh,
          quantityBefore: qtyBefore,
          quantityAfter: qtyBefore + remainderForWh,
          orderId: externalOrderId,
          reason: `Hoàn tồn đơn sàn ${channel.toUpperCase()} (${statusLabel}) #${externalOrderId}`,
          actor
        })
        : true;
      if (insertedRem) {
        await client.query(
          `INSERT INTO warehouse_stock (warehouse_id, variant_id, quantity, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (warehouse_id, variant_id) DO UPDATE
             SET quantity = warehouse_stock.quantity + EXCLUDED.quantity, updated_at = now()`,
          [fallbackTargetId, variantId, remainderForWh]
        );
        totalActuallyReversed += remainderForWh;
      }
    }
    if (totalActuallyReversed > 0) {
      await client.query(
        `UPDATE product_variants
         SET stock_quantity = stock_quantity + $2, updated_at = now()
         WHERE id = $1`,
        [variantId, totalActuallyReversed]
      );
    }

    const eventKey = `marketplace-reverse:${channel}:${shopId}:${externalOrderId}:${variantId}${lineSuffix}`;
    await client.query(
      `INSERT INTO marketplace_sync_events (channel, event_type, external_order_id, event_key, payload, processed)
       VALUES ($1, 'stock_reverse', $2, $3, $4, true)
       ON CONFLICT (event_key) DO NOTHING`,
      [channel, externalOrderId, eventKey, JSON.stringify({ variantId, quantity: totalActuallyReversed, status: statusLabel, manual })]
    );
  }

  await appendAudit(client, {
    actor: actor || { username: 'omnichannel_worker', source: 'marketplace' },
    action: 'marketplace.stock_reverse',
    entityType: 'marketplace_order',
    entityId: externalOrderId,
    metadata: {
      channel,
      shopId,
      status: updatedOrder.status,
      handoverState: updatedOrder.handover_state,
      manual,
      itemsCount: items.length,
      reversalMeta: claimMeta,
      ...(redirectedWarehouses.length ? { redirectedWarehouses } : {})
    }
  });
  return updatedOrder;
}

// -----------------------------------------------------------------------------
// 3. WEBHOOK EVENT HANDLER WITH IDEMPOTENCY
// -----------------------------------------------------------------------------
async function handleMarketplaceWebhook() {
  // Partner signatures and exact raw-body verification are not implemented.
  // Public payloads must never be treated as authoritative stock/order events.
  throw fail('Webhook sàn chưa được nghiệm thu giao thức xác thực. Dùng đồng bộ thủ công bằng token đã cấp quyền.', 501);
}

// -----------------------------------------------------------------------------
// 4. SYNC RUNNERS
// -----------------------------------------------------------------------------
async function recordSync(pool,channel,type,result,actor) {
  const summary={syncedCount:result.syncedCount||0,updatedCount:result.updatedCount||0,failedCount:result.failedCount||0,skippedCount:result.skippedCount||0};
  const errMsg = result.success===false ? (result.errorMessage || 'Một hoặc nhiều mục chưa đồng bộ; xem chi tiết kết quả.') : null;
  await pool.query(`INSERT INTO marketplace_sync_events(channel,event_type,event_key,payload,processed,error_message) VALUES($1,$2,$3,$4,$5,$6)`,[channel,type,'manual:'+randomUUID(),JSON.stringify(summary),result.success!==false,errMsg]);
  await appendAudit(pool,{actor,action:'marketplace.'+type,entityType:'marketplace',entityId:channel,metadata:summary});
}
const inFlightSyncLocks = new Set();

async function withChannelSyncLock(_pool, lockKey, fn) {
  // REM-068: Never hold a pooled PostgreSQL connection open across external marketplace HTTP requests.
  // In-process Set guards local overlap; DB mutations acquire short transactional advisory locks inside withTransaction().
  if (inFlightSyncLocks.has(lockKey)) {
    throw fail('Kênh này đang có một tiến trình đồng bộ khác đang chạy. Vui lòng chờ hoàn tất.', 409);
  }
  inFlightSyncLocks.add(lockKey);
  try {
    return await fn();
  } finally {
    inFlightSyncLocks.delete(lockKey);
  }
}

async function syncMarketplaceOrders(pool, config, channel, { fetcher = fetch, actor, autoDeductStock=false, days=3 } = {}) {
  return withChannelSyncLock(pool, `gaeru:mp-sync-orders:${channel}`, async () => {
    const record=await readRecord(pool,config,channel),creds=account.credentials(channel,record.data);
    const start=Math.floor(Date.now()/1000)-days*86400;
    let syncedCount=0;
    let anyStockChanged=false;
    try{
      const orders=await getConnector(channel).fetchOrders({...account.transportCredentials(channel,creds),timeFrom:start,createTimeFrom:start,createdAfter:new Date(start*1000).toISOString()},{fetcher});
      for(const order of orders){
        if(!order.externalOrderId||!Array.isArray(order.items)||!order.items.length)throw fail('Sàn chưa trả đầy đủ chi tiết sản phẩm của đơn. Không ghi đơn thiếu dữ liệu.',502);
        const ingested=await withTransaction(pool,client=>ingestMarketplaceOrder(client,{channel,shopId:creds.shopId,order,autoDeductStock,actor}));
        if(ingested?.stock_deducted||ingested?.stock_reversed){
          anyStockChanged=true;
        }
        syncedCount++;
      }
    }catch(err){
      if(anyStockChanged){
        try{require('./cache').invalidateTags(['products','catalog','stock'],{immediate:true});}catch{}
        try{require('./inventory-forecast').invalidateForecastCache('');}catch{}
      }
      await recordSync(pool,channel,'sync_orders',{success:false,channel,syncedCount,failedCount:1,errorMessage:err?.message||'Lỗi đồng bộ đơn hàng từ sàn.'},actor).catch(()=>{});
      throw err;
    }
    if(anyStockChanged){
      try{require('./cache').invalidateTags(['products','catalog','stock'],{immediate:true});}catch{}
      try{require('./inventory-forecast').invalidateForecastCache('');}catch{}
    }
    const result={success:true,channel,syncedCount,autoDeductStock,windowDays:days};await recordSync(pool,channel,'sync_orders',result,actor);return result;
  });
}
async function syncStockToChannel(pool, config, channel, { variantId, fetcher = fetch, actor } = {}) {
  return withChannelSyncLock(pool, `gaeru:mp-sync-stock:${channel}`, async () => {
    const record=await readRecord(pool,config,channel),creds=account.credentials(channel,record.data);
    if(!account.connection(channel,record).verified)throw fail('Kiểm tra kết nối đọc thành công với cấu hình hiện tại trước khi gửi tồn kho lên sàn.');
    const connector=getConnector(channel),base=account.transportCredentials(channel,creds);
    const variants=(await pool.query(`SELECT v.id,v.sku,v.stock_quantity AS "stockQuantity",m.id AS "mappingId",m.external_sku AS "externalSku",m.external_product_id AS "externalProductId",m.external_variant_id AS "externalVariantId"
     FROM product_variants v JOIN products p ON p.id=v.product_id LEFT JOIN marketplace_sku_mappings m ON m.variant_id=v.id AND m.channel=$1 AND m.shop_id=$3
     WHERE ($2::uuid IS NULL OR v.id=$2) AND v.active=true AND p.active=true AND p.deleted_at IS NULL ORDER BY v.sku,m.external_sku`,[channel,variantId||null,creds.shopId])).rows;
    let updatedCount=0,failedCount=0,skippedCount=0;const results=[];
    for(const v of variants){
      if(!v.mappingId||(channel!=='lazada'&&!v.externalProductId)||(channel==='tiktok'&&!v.externalVariantId)){
        skippedCount++;results.push({sku:v.sku,state:'skipped',message:'Chưa có mapping và ID sản phẩm/biến thể sàn đầy đủ.'});continue;
      }
      try{
        const safetyBuffer = Math.max(0, Number(record.data?.safetyStockBuffer ?? 2));
        const safeStock = Math.max(0, Number(v.stockQuantity) - safetyBuffer);
        const r=await connector.updateStock(channel==='shopee'?{...base,itemId:v.externalProductId,modelId:v.externalVariantId||'0',stock:safeStock}:channel==='tiktok'?{...base,productId:v.externalProductId,skuId:v.externalVariantId,availableStock:safeStock}:{...base,sku:v.externalSku,quantity:safeStock},{fetcher});
        if(r?.success!==true)throw fail('Sàn chưa xác nhận cập nhật tồn kho.',502);
        updatedCount++;results.push({sku:v.sku,state:'updated',message:'Sàn đã xác nhận cập nhật.',syncedStock:safeStock,safetyBuffer});
      }catch{failedCount++;results.push({sku:v.sku,state:'failed',message:'Sàn chưa xác nhận cập nhật. Kiểm tra token, quyền và ID mapping rồi thử lại.'});}
    }
    const result={success:failedCount===0&&skippedCount===0,channel,updatedCount,failedCount,skippedCount,results};await recordSync(pool,channel,'sync_stock',result,actor);return result;
  });
}

// -----------------------------------------------------------------------------
// 5. ROUTER FACTORY
// -----------------------------------------------------------------------------
function createOmnichannelSync(pool, config, { fetcher = fetch } = {}) {
  const adminRouter = Router();
  const publicRouter = Router();

  // Admin routes
  adminRouter.get('/marketplace/connections',requirePermission('marketplace.read'),async(req,res,next)=>{try{const connections=[];for(const channel of account.channels)connections.push(account.connection(channel,await readRecord(pool,config,channel)));res.json({connections});}catch(e){next(e);}});
  adminRouter.post('/marketplace/:channel/verify',requirePermission('marketplace.write'),requireCsrf,rateLimit({...require('./security-hardening').sharedStore(pool,config,'marketplace-verify'),windowMs:900000,limit:12,standardHeaders:'draft-8',legacyHeaders:false}),async(req,res,next)=>{
    try{
      const channel=z.enum(account.channels).parse(req.params.channel);
      if(req.admin?.role!=='owner'||req.admin?.source!=='bootstrap'||!config.accountSecurity)throw fail('Chỉ chủ doanh nghiệp được xác minh khóa kết nối.',403);
      const snapshot=await config.accountSecurity.authorize(req,async(_a,c)=>{const record=await readRecord(c,config,channel);account.credentials(channel,record.data);return record;});
      await getConnector(channel).fetchOrders({...account.transportCredentials(channel,snapshot.data),verifyOnly:true},{fetcher});
      const saved=await withTransaction(pool,async c=>{const current=await readRecord(c,config,channel);if(current.version!==snapshot.version||account.fingerprint(channel,current.data)!==account.fingerprint(channel,snapshot.data))throw fail('Cấu hình vừa thay đổi. Kiểm tra lại.');return writeRecord(c,config,channel,{...current.data,connectionVerifiedAt:new Date().toISOString(),verificationFingerprint:account.fingerprint(channel,current.data)},current.version,req.admin);});
      res.json({message:'Sàn đã xác nhận quyền đọc đơn hàng. Chưa tạo hay sửa đơn/tồn kho.',connection:account.connection(channel,saved)});
    }catch(e){if(e.status&&e.status<500)return next(e);next(fail('Chưa xác minh được quyền đọc tại sàn. Kiểm tra token, gian hàng, quyền API và hạn token.',502));}
  });
  adminRouter.get('/marketplace/catalog',requirePermission('marketplace.read'),async(req,res,next)=>{try{const q=z.string().trim().max(100).parse(req.query.q||'');const variants=(await pool.query(`SELECT v.id,v.sku,v.name AS "variantName",p.name AS "productName" FROM product_variants v JOIN products p ON p.id=v.product_id WHERE p.deleted_at IS NULL AND (v.sku ILIKE $1 OR v.name ILIKE $1 OR p.name ILIKE $1) ORDER BY p.name,v.sku LIMIT 50`,['%'+q+'%'])).rows;res.json({variants});}catch(e){next(e);}});
  adminRouter.get('/marketplace/events',requirePermission('marketplace.read'),async(req,res,next)=>{try{const channel=z.enum(account.channels).parse(req.query.channel||'shopee');const events=(await pool.query(`SELECT id,event_type,processed,error_message,created_at,payload FROM marketplace_sync_events WHERE channel=$1 AND event_type IN ('sync_orders','sync_stock') ORDER BY created_at DESC LIMIT 30`,[channel])).rows;res.json({events});}catch(e){next(e);}});
  adminRouter.delete('/marketplace/mappings/:id',requirePermission('marketplace.write'),requireCsrf,async(req,res,next)=>{try{const id=z.string().uuid().parse(req.params.id);await withTransaction(pool,async c=>{const old=(await c.query('DELETE FROM marketplace_sku_mappings WHERE id=$1 RETURNING channel,shop_id',[id])).rows[0];if(!old)throw fail('Mapping không còn tồn tại.',404);await appendAudit(c,{actor:req.admin,action:'marketplace.mapping.delete',entityType:'marketplace_mapping',entityId:id,metadata:{channel:old.channel,shopId:old.shop_id}});});res.json({success:true});}catch(e){next(e);}});

  adminRouter.post('/marketplace/:channel/sync-orders',
    requirePermission('marketplace.write'),
    requireCsrf,
    rateLimit({ ...require('./security-hardening').sharedStore(pool, config, 'marketplace-sync-orders'), windowMs: 60000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false }),
    async (req, res, next) => {
      try {
        const channel = z.enum(['shopee', 'tiktok', 'lazada']).parse(req.params.channel);
        const result = await syncMarketplaceOrders(pool, config, channel, { fetcher, actor: req.admin, autoDeductStock:z.boolean().default(false).parse(req.body?.autoDeductStock),days:z.number().int().min(1).max(3).default(3).parse(req.body?.days) });
        res.json(result);
      } catch (e) {
        next(e);
      }
    }
  );

  adminRouter.post('/marketplace/:channel/sync-stock',
    requirePermission('marketplace.write'),
    requireCsrf,
    rateLimit({ ...require('./security-hardening').sharedStore(pool, config, 'marketplace-sync-stock'), windowMs: 60000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false }),
    async (req, res, next) => {
      try {
        const channel = z.enum(['shopee', 'tiktok', 'lazada']).parse(req.params.channel);
        const { variantId } = z.object({ variantId: z.string().uuid().optional() }).parse(req.body || {});
        const result = await syncStockToChannel(pool, config, channel, { variantId, fetcher, actor: req.admin });
        res.json(result);
      } catch (e) {
        next(e);
      }
    }
  );

  adminRouter.get('/marketplace/orders',
    requirePermission('marketplace.read'),
    async (req, res, next) => {
      try {
        const channel = req.query.channel ? z.enum(['shopee', 'tiktok', 'lazada']).parse(req.query.channel) : null;
        const status = req.query.status ? z.enum(['pending', 'confirmed', 'processing', 'shipped', 'completed', 'cancelled', 'returned']).parse(req.query.status) : null;
        const page = parseStrictPositiveInt(req.query.page, { defaultValue: 1, min: 1, max: 10000, message: 'Số trang đơn sàn không hợp lệ.' });
        const limit = 25;
        const offset = (page - 1) * limit;

        const result = await pool.query(
          `SELECT * FROM marketplace_orders
           WHERE ($1::text IS NULL OR channel = $1)
             AND ($2::text IS NULL OR status = $2)
           ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
          [channel, status, limit, offset]
        );

        const countRes = await pool.query(
          `SELECT count(*)::int AS total FROM marketplace_orders
           WHERE ($1::text IS NULL OR channel = $1)
             AND ($2::text IS NULL OR status = $2)`,
          [channel, status]
        );

        res.json({
          orders: result.rows,
          pagination: {
            page,
            pageSize: limit,
            total: countRes.rows[0].total,
            pageCount: Math.ceil(countRes.rows[0].total / limit)
          }
        });
      } catch (e) {
        next(e);
      }
    }
  );

  adminRouter.post('/marketplace/orders/:id/reverse-stock',
    requirePermission('marketplace.write'),
    requireCsrf,
    async (req, res, next) => {
      try {
        const orderId = z.string().uuid().parse(req.params.id);
        const result = await withTransaction(pool, async client => {
          const peekRes = await client.query(
            'SELECT id, channel, shop_id, external_order_id FROM marketplace_orders WHERE id = $1',
            [orderId]
          );
          if (!peekRes.rows.length) throw fail('Không tìm thấy đơn hàng sàn.', 404);
          const peek = peekRes.rows[0];
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [`marketplace-order:${peek.channel}:${peek.shop_id}:${peek.external_order_id}`]
          );
          const orderRes = await client.query('SELECT * FROM marketplace_orders WHERE id = $1 FOR UPDATE', [orderId]);
          if (!orderRes.rows.length) throw fail('Không tìm thấy đơn hàng sàn.', 404);
          const order = orderRes.rows[0];
          if (!order.stock_deducted) throw fail('Đơn hàng sàn chưa từng trừ tồn kho nội bộ.', 409);
          if (order.stock_reversed) throw fail('Đơn hàng sàn đã được hoàn tồn kho trước đó.', 409);
          const customReason = typeof req.body?.reason === 'string' && req.body.reason.trim()
            ? req.body.reason.trim().slice(0, 300)
            : 'manual_reverse_stock';
          const receiptRef = typeof req.body?.receiptRef === 'string' && req.body.receiptRef.trim()
            ? req.body.receiptRef.trim().slice(0, 120)
            : null;
          // MP-RESTOCK-01: Preserve original marketplace order status; do NOT overwrite to 'cancelled'.
          return await reverseMarketplaceOrderStock(client, {
            marketplaceOrder: order,
            channel: order.channel,
            shopId: order.shop_id,
            externalOrderId: order.external_order_id,
            statusLabel: order.status,
            manual: true,
            reversalMeta: {
              reversedAt: new Date().toISOString(),
              reversedBy: req.admin?.username || 'admin',
              originalStatus: order.status,
              reason: customReason,
              ...(receiptRef ? { receiptRef } : {})
            },
            actor: req.admin
          });
        });
        try { require('./cache').flushAllCache(); } catch {}
        res.json({ success: true, message: 'Đã hoàn trả tồn kho đơn sàn thành công.', order: result });
      } catch (e) {
        next(e);
      }
    }
  );

  adminRouter.get('/marketplace/mappings',
    requirePermission('marketplace.read'),
    async (req, res, next) => {
      try {
        const channel = req.query.channel ? z.enum(['shopee', 'tiktok', 'lazada']).parse(req.query.channel) : null;
        const result = await pool.query(
          `SELECT m.*, v.sku AS "internalSku", v.name AS "variantName", p.name AS "productName"
           FROM marketplace_sku_mappings m
           JOIN product_variants v ON v.id = m.variant_id
           JOIN products p ON p.id = v.product_id
           WHERE ($1::text IS NULL OR m.channel = $1)
           ORDER BY m.created_at DESC`,
          [channel]
        );
        res.json({ mappings: result.rows });
      } catch (e) {
        next(e);
      }
    }
  );

  adminRouter.post('/marketplace/mappings',
    requirePermission('marketplace.write'),
    requireCsrf,
    async (req, res, next) => {
      try {
        const schema = z.object({
          channel: z.enum(['shopee', 'tiktok', 'lazada']),
          shopId: z.string().trim().min(1).max(100),
          externalSku: z.string().trim().min(1).max(100),
          variantId: z.string().uuid(),
          externalProductId:z.string().trim().regex(/^[a-zA-Z0-9_-]{0,100}$/).default(''),
          externalVariantId:z.string().trim().regex(/^[a-zA-Z0-9_-]{0,100}$/).default('')
        }).strict();
        const parsed = schema.parse(req.body);

        if(parsed.channel==='shopee'&&((parsed.externalProductId&&!/^\d+$/.test(parsed.externalProductId))||(parsed.externalVariantId&&!/^\d+$/.test(parsed.externalVariantId))))throw fail('Shopee Item ID và Model ID phải là số.');
        const inserted=await withTransaction(pool,async client=>{
          const exists=(await client.query('SELECT v.id FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=$1 AND p.deleted_at IS NULL',[parsed.variantId])).rows[0];if(!exists)throw fail('Không tìm thấy biến thể nội bộ.',404);
          const result=await client.query(`INSERT INTO marketplace_sku_mappings(channel,shop_id,external_sku,variant_id,external_product_id,external_variant_id) VALUES($1,$2,$3,$4,$5,$6)
           ON CONFLICT(channel,shop_id,external_sku) DO UPDATE SET variant_id=$4,external_product_id=$5,external_variant_id=$6,updated_at=now() RETURNING *`,[parsed.channel,parsed.shopId,parsed.externalSku,parsed.variantId,parsed.externalProductId,parsed.externalVariantId]);
          await appendAudit(client,{actor:req.admin,action:'marketplace.mapping.save',entityType:'marketplace_mapping',entityId:result.rows[0].id,metadata:{channel:parsed.channel,shopId:parsed.shopId,variantId:parsed.variantId}});return result;
        });
        res.json({ success: true, mapping: inserted.rows[0] });
      } catch (e) {
        next(e);
      }
    }
  );

  // Public webhook route
  publicRouter.post('/marketplace/:channel/webhook',
    rateLimit({ windowMs: 60000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false }),
    async (req, res, next) => {
      try {
        const channel = z.enum(['shopee', 'tiktok', 'lazada']).parse(req.params.channel);
        const result = await handleMarketplaceWebhook(pool, config, channel, req.body || {}, {
          headers: req.headers,
          fetcher
        });
        res.json(result);
      } catch (e) {
        next(e);
      }
    }
  );

  return {
    admin: adminRouter,
    publicApi: publicRouter,
    resolveVariantForSku,
    ingestMarketplaceOrder,
    handleMarketplaceWebhook,
    syncMarketplaceOrders,
    syncStockToChannel
  };
}

module.exports = {
  createOmnichannelSync,
  resolveVariantForSku,
  ingestMarketplaceOrder,
  handleMarketplaceWebhook,
  syncMarketplaceOrders,
  syncStockToChannel
};
