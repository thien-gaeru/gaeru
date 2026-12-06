'use strict';

const { z } = require('zod');
const { withTransaction } = require('./db');
const { assertUuid, parseOptionalUuid, parseStrictPositiveInt } = require('./lib/input-validation');

/**
 * Memory cache for Inventory Forecast calculations with TTL
 */
class ForecastCache {
  constructor(defaultTtlMs = 300_000, maxEntries = 100) {
    this.cache = new Map();
    this.defaultTtlMs = defaultTtlMs;
    this.maxEntries = Math.max(10, Number(maxEntries) || 100);
  }

  get(key) {
    const item = this.cache.get(key);
    if (!item) return null;
    if (Date.now() > item.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return item.data;
  }

  set(key, data, ttlMs = this.defaultTtlMs) {
    if (this.cache.has(key)) this.cache.delete(key);
    if (this.cache.size >= this.maxEntries) {
      const now = Date.now();
      for (const [k, v] of this.cache.entries()) {
        if (now > v.expiresAt) this.cache.delete(k);
      }
      while (this.cache.size >= this.maxEntries) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) break;
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      data,
      cachedAt: new Date().toISOString(),
      expiresAt: Date.now() + ttlMs
    });
  }

  invalidate(prefix = '') {
    if (!prefix) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.includes(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  clear() {
    this.cache.clear();
  }

  size() {
    return this.cache.size;
  }
}

const globalForecastCache = new ForecastCache(300_000); // 5 mins default

function invalidateForecastCache(prefix = '', { broadcast = true } = {}) {
  const norm = String(prefix || '').trim();
  if (norm) globalForecastCache.invalidate(norm);
  else globalForecastCache.clear();
  if (broadcast && typeof process.send === 'function') {
    try { process.send({ type: 'FORECAST_CACHE_INVALIDATE', prefix: norm, timestamp: Date.now() }); } catch (_) {}
  }
}

const FORECAST_IPC_KEY = Symbol.for('gaeru.forecast.ipc');
if (!global[FORECAST_IPC_KEY] && typeof process.on === 'function') {
  global[FORECAST_IPC_KEY] = true;
  process.on('message', (msg) => {
    if (msg?.type === 'FORECAST_CACHE_INVALIDATE') {
      invalidateForecastCache(msg.prefix || '', { broadcast: false });
    }
  });
}

function round(val, decimals = 2) {
  if (val === null || val === undefined || isNaN(val)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

const reorderSettingsSchema = z.object({
  warehouseId: z.string().uuid(),
  variantId: z.string().uuid(),
  leadTimeDays: z.number().int().min(1).max(365).default(7),
  safetyStockDays: z.number().int().min(0).max(365).default(7),
  manualSafetyStock: z.number().int().min(0).nullable().optional(),
  manualReorderPoint: z.number().int().min(0).nullable().optional(),
  minOrderQuantity: z.number().int().min(1).max(1_000_000).default(1),
  targetStockDays: z.number().int().min(1).max(365).default(30)
});

function computeWarehouseReorderMetrics({ currentStock, incomingStock, dailyVelocity, settings = {} }) {
  const safeCurrentStock = Number(currentStock) || 0;
  const safeIncomingStock = Number(incomingStock) || 0;
  const availableStock = safeCurrentStock + safeIncomingStock;
  const leadTimeDays = settings.leadTimeDays ?? 7;
  const safetyStockDays = settings.safetyStockDays ?? 7;
  const minOrderQuantity = settings.minOrderQuantity ?? 1;
  const targetStockDays = settings.targetStockDays ?? 30;

  const leadTimeDemand = round(dailyVelocity * leadTimeDays, 2);
  const calculatedSafetyStock = Math.ceil(dailyVelocity * safetyStockDays);
  const safetyStock = settings.manualSafetyStock != null
    ? Number(settings.manualSafetyStock)
    : calculatedSafetyStock;
  const calculatedRop = Math.ceil(leadTimeDemand) + safetyStock;
  const reorderPoint = settings.manualReorderPoint != null
    ? Number(settings.manualReorderPoint)
    : calculatedRop;
  const daysOfSupply = dailyVelocity > 0
    ? round(safeCurrentStock / dailyVelocity, 1)
    : null;

  return {
    currentStock: safeCurrentStock,
    incomingStock: safeIncomingStock,
    availableStock,
    leadTimeDays,
    safetyStockDays,
    minOrderQuantity,
    targetStockDays,
    leadTimeDemand,
    safetyStock,
    reorderPoint,
    daysOfSupply
  };
}

/**
 * Query sales velocity per warehouse and variant over a given period in days.
 */
async function getSalesVelocityMap(pool, days = 30, warehouseId = null) {
  const periodDays = Math.max(1, parseInt(days, 10) || 30);
  const params = [periodDays];
  let whFilterOsa = '';
  let whFilterIm = '';

  if (warehouseId) {
    params.push(warehouseId);
    whFilterOsa = `AND osa.warehouse_id = $2`;
    whFilterIm = `AND im.warehouse_id = $2`;
  }

  // Aggregate sales from order_stock_allocations and inventory_movements
  const query = `
    WITH osa_sales AS (
      SELECT
        osa.warehouse_id,
        osa.variant_id,
        COALESCE(SUM(osa.quantity), 0)::integer AS sold_units
      FROM order_stock_allocations osa
      JOIN orders o ON o.id = osa.order_id
      WHERE COALESCE(o.is_test, false) = false
        AND o.status NOT IN ('cancelled', 'refunded')
        AND osa.released_at IS NULL
        AND o.return_completed_at IS NULL
        AND o.created_at >= now() - ($1 || ' days')::interval
        ${whFilterOsa}
      GROUP BY osa.warehouse_id, osa.variant_id
    ),
    im_sales AS (
      SELECT
        im.warehouse_id,
        im.variant_id,
        GREATEST(0, COALESCE(SUM(
          CASE
            WHEN im.movement_type = 'sale_reservation' THEN ABS(im.delta)
            WHEN im.movement_type IN ('sale_release', 'legacy_sale_release') THEN -ABS(im.delta)
            ELSE 0
          END
        ), 0))::integer AS sold_units
      FROM inventory_movements im
      WHERE im.movement_type IN ('sale_reservation', 'sale_release', 'legacy_sale_release')
        AND im.created_at >= now() - ($1 || ' days')::interval
        ${whFilterIm}
      GROUP BY im.warehouse_id, im.variant_id
    )
    SELECT
      COALESCE(o.warehouse_id, m.warehouse_id) AS "warehouseId",
      COALESCE(o.variant_id, m.variant_id) AS "variantId",
      GREATEST(COALESCE(o.sold_units, 0), COALESCE(m.sold_units, 0)) AS "soldUnits"
    FROM osa_sales o
    FULL OUTER JOIN im_sales m
      ON o.warehouse_id = m.warehouse_id AND o.variant_id = m.variant_id
  `;

  const rows = (await pool.query(query, params)).rows;
  const map = new Map();
  for (const row of rows) {
    const key = `${row.warehouseId}:${row.variantId}`;
    const sold = Number(row.soldUnits) || 0;
    const velocity = round(sold / periodDays, 2);
    map.set(key, { soldUnits: sold, velocity });
  }
  return map;
}

/**
 * Query incoming stock from open purchase orders
 */
async function getIncomingStockMap(pool, warehouseId = null) {
  const params = [];
  let whFilter = '';
  if (warehouseId) {
    params.push(warehouseId);
    whFilter = 'AND po.warehouse_id = $1';
  }

  const query = `
    SELECT
      po.warehouse_id AS "warehouseId",
      poi.variant_id AS "variantId",
      COALESCE(SUM(GREATEST(0, poi.quantity - COALESCE(poi.received_quantity, 0))), 0)::integer AS "incomingUnits"
    FROM purchase_order_items poi
    JOIN purchase_orders po ON po.id = poi.purchase_order_id
    WHERE po.status IN ('submitted', 'approved', 'partially_received')
      ${whFilter}
    GROUP BY po.warehouse_id, poi.variant_id
  `;

  const rows = (await pool.query(query, params)).rows;
  const map = new Map();
  for (const row of rows) {
    map.set(`${row.warehouseId}:${row.variantId}`, Number(row.incomingUnits) || 0);
  }
  return map;
}

/**
 * Query inventory reorder settings for warehouses and variants
 */
async function getReorderSettingsMap(pool, warehouseId = null) {
  const params = [];
  let whFilter = '';
  if (warehouseId) {
    params.push(warehouseId);
    whFilter = 'WHERE warehouse_id = $1';
  }

  const query = `
    SELECT
      warehouse_id AS "warehouseId",
      variant_id AS "variantId",
      lead_time_days AS "leadTimeDays",
      safety_stock_days AS "safetyStockDays",
      manual_safety_stock AS "manualSafetyStock",
      manual_reorder_point AS "manualReorderPoint",
      min_order_quantity AS "minOrderQuantity",
      target_stock_days AS "targetStockDays",
      updated_at AS "updatedAt"
    FROM inventory_reorder_settings
    ${whFilter}
  `;

  try {
    const rows = (await pool.query(query, params)).rows;
    const map = new Map();
    for (const r of rows) {
      map.set(`${r.warehouseId}:${r.variantId}`, r);
    }
    return map;
  } catch (err) {
    // REM-070: Only tolerate missing-table (42P01) in unmigrated test harnesses; never swallow transient DB errors into cache
    if (err && err.code === '42P01') {
      return new Map();
    }
    throw err;
  }
}

/**
 * Calculate full inventory forecast & reorder points
 */
async function calculateInventoryForecast(pool, {
  warehouseId = null,
  days = 30,
  search = '',
  status = null,
  useCache = true
} = {}) {
  warehouseId = parseOptionalUuid(warehouseId, 'Mã kho hàng không hợp lệ.');
  const periodDays = parseStrictPositiveInt(days, { defaultValue: 30, min: 1, max: 365, message: 'Số ngày dự báo không hợp lệ.' });
  const cacheKey = `forecast:${warehouseId || 'all'}:${periodDays}:${search || ''}:${status || 'all'}`;

  if (useCache) {
    const cached = globalForecastCache.get(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }
  }

  // 1. Fetch active warehouses
  const whQuery = warehouseId
    ? `SELECT id, code, name, active FROM warehouses WHERE id = $1 AND active = true`
    : `SELECT id, code, name, active FROM warehouses WHERE active = true ORDER BY (code = 'MAIN') DESC, name ASC`;
  const whParams = warehouseId ? [warehouseId] : [];
  const warehouses = (await pool.query(whQuery, whParams)).rows;
  if (!warehouses.length && warehouseId) {
    throw Object.assign(new Error('Kho không tồn tại hoặc đã ngừng hoạt động.'), { status: 404 });
  }

  // 2. Fetch variants and current stock across these warehouses
  const variantParams = [];
  let whFilter = '';
  if (warehouseId) {
    variantParams.push(warehouseId);
    whFilter = `AND w.id = $${variantParams.length}`;
  }
  let searchCondition = '';
  if (search && search.trim()) {
    variantParams.push(`%${search.trim().toLowerCase()}%`);
    searchCondition = `AND (lower(p.name) LIKE $${variantParams.length} OR lower(v.name) LIKE $${variantParams.length} OR lower(v.sku) LIKE $${variantParams.length})`;
  }

  const stockQuery = `
    SELECT
      v.id AS "variantId",
      v.sku,
      v.name AS "variantName",
      v.price_vnd AS "priceVnd",
      v.cost_price_vnd AS "costPriceVnd",
      v.image_url AS "imageUrl",
      p.id AS "productId",
      p.name AS "productName",
      p.category,
      w.id AS "warehouseId",
      w.code AS "warehouseCode",
      w.name AS "warehouseName",
      COALESCE(ws.quantity, 0) AS "currentStock"
    FROM product_variants v
    JOIN products p ON p.id = v.product_id
    CROSS JOIN warehouses w
    LEFT JOIN warehouse_stock ws ON ws.warehouse_id = w.id AND ws.variant_id = v.id
    WHERE w.active = true AND v.active = true AND p.deleted_at IS NULL
      ${whFilter}
      ${searchCondition}
    ORDER BY p.name ASC, v.name ASC, w.name ASC
  `;

  const stockRows = (await pool.query(stockQuery, variantParams)).rows;

  // 3. Fetch velocity, incoming stock, and reorder settings maps in parallel
  const [velocityMap, incomingMap, settingsMap] = await Promise.all([
    getSalesVelocityMap(pool, periodDays, warehouseId),
    getIncomingStockMap(pool, warehouseId),
    getReorderSettingsMap(pool, warehouseId)
  ]);

  // 4. Compute forecast metrics per variant / warehouse
  let totalSkus = 0;
  let outOfStockCount = 0;
  let criticalCount = 0;
  let reorderNeededCount = 0;
  let optimalCount = 0;
  let overstockedCount = 0;
  let totalSuggestedUnits = 0;
  let estimatedTotalCostVnd = 0;
  let totalVelocity = 0;

  const items = [];

  for (const row of stockRows) {
    const key = `${row.warehouseId}:${row.variantId}`;
    const velocityData = velocityMap.get(key) || { soldUnits: 0, velocity: 0 };
    const incomingUnits = incomingMap.get(key) || 0;
    const settings = settingsMap.get(key) || {};

    const dailyVelocity = velocityData.velocity;
    const soldUnits = velocityData.soldUnits;
    const {
      currentStock,
      availableStock,
      leadTimeDays,
      safetyStockDays,
      minOrderQuantity,
      targetStockDays,
      safetyStock,
      reorderPoint,
      daysOfSupply
    } = computeWarehouseReorderMetrics({
      currentStock: row.currentStock,
      incomingStock: incomingUnits,
      dailyVelocity,
      settings
    });

    // Status evaluation
    let alertStatus = 'optimal';
    if (currentStock <= 0) {
      alertStatus = 'out_of_stock';
    } else if (currentStock <= Math.ceil(reorderPoint * 0.4) || (daysOfSupply !== null && daysOfSupply <= 3)) {
      alertStatus = 'critical';
    } else if (currentStock <= reorderPoint) {
      alertStatus = 'reorder_needed';
    } else if (availableStock <= reorderPoint) {
      alertStatus = 'low_stock';
    } else if ((daysOfSupply !== null && daysOfSupply > 90) || (currentStock > Math.max(reorderPoint * 3, 50))) {
      alertStatus = 'overstocked';
    } else {
      alertStatus = 'optimal';
    }

    // Suggested order quantity
    let suggestedOrderQuantity = 0;
    if (availableStock <= reorderPoint) {
      const targetStock = Math.ceil(dailyVelocity * targetStockDays) + safetyStock;
      const needed = targetStock - availableStock;
      suggestedOrderQuantity = Math.max(minOrderQuantity, Math.max(needed, reorderPoint - availableStock + 1));
    }

    // Estimated reorder cost
    const unitCost = Number(row.costPriceVnd) || Math.round(Number(row.priceVnd) * 0.6) || 0;
    const estimatedCostVnd = suggestedOrderQuantity * unitCost;

    const item = {
      variantId: row.variantId,
      sku: row.sku,
      variantName: row.variantName,
      productId: row.productId,
      productName: row.productName,
      category: row.category,
      imageUrl: row.imageUrl,
      warehouseId: row.warehouseId,
      warehouseCode: row.warehouseCode,
      warehouseName: row.warehouseName,
      priceVnd: Number(row.priceVnd),
      costPriceVnd: unitCost,
      periodDays,
      soldUnits,
      salesVelocity: dailyVelocity,
      currentStock,
      incomingStock: incomingUnits,
      availableStock,
      leadTimeDays,
      safetyStockDays,
      safetyStock,
      reorderPoint,
      daysOfSupply,
      status: alertStatus,
      suggestedOrderQuantity,
      estimatedCostVnd,
      hasCustomSettings: Boolean(
        settings.leadTimeDays != null ||
        settings.safetyStockDays != null ||
        settings.manualSafetyStock != null ||
        settings.manualReorderPoint != null
      ),
      settings: {
        leadTimeDays,
        safetyStockDays,
        manualSafetyStock: settings.manualSafetyStock ?? null,
        manualReorderPoint: settings.manualReorderPoint ?? null,
        minOrderQuantity,
        targetStockDays
      }
    };

    // Filter by status if specified
    if (status && status !== 'all') {
      if (status === 'reorder_needed' && !['out_of_stock', 'critical', 'reorder_needed'].includes(alertStatus)) {
        continue;
      } else if (status !== 'reorder_needed' && alertStatus !== status) {
        continue;
      }
    }

    // Tally metrics
    totalSkus++;
    totalVelocity += dailyVelocity;
    if (alertStatus === 'out_of_stock') outOfStockCount++;
    else if (alertStatus === 'critical') criticalCount++;
    else if (alertStatus === 'reorder_needed' || alertStatus === 'low_stock') reorderNeededCount++;
    else if (alertStatus === 'optimal') optimalCount++;
    else if (alertStatus === 'overstocked') overstockedCount++;

    totalSuggestedUnits += suggestedOrderQuantity;
    estimatedTotalCostVnd += estimatedCostVnd;

    items.push(item);
  }

  const result = {
    periodDays,
    warehouseId: warehouseId || null,
    metrics: {
      totalSkus,
      outOfStockCount,
      criticalCount,
      reorderNeededCount: reorderNeededCount + outOfStockCount + criticalCount,
      optimalCount,
      overstockedCount,
      totalSuggestedUnits,
      estimatedTotalCostVnd,
      averageSalesVelocity: round(totalSkus ? totalVelocity / totalSkus : 0, 2)
    },
    warehouses,
    items,
    cached: false,
    generatedAt: new Date().toISOString()
  };

  // Cache result for 5 minutes
  globalForecastCache.set(cacheKey, result);

  return result;
}

/**
 * Get multi-period forecast detail for a single variant across all warehouses
 */
async function getVariantForecastDetail(pool, variantId, { days = 30 } = {}) {
  variantId = assertUuid(variantId, 'Mã phiên bản sản phẩm không hợp lệ.');
  const variant = (await pool.query(
    `SELECT v.id, v.sku, v.name AS "variantName", v.price_vnd AS "priceVnd", v.cost_price_vnd AS "costPriceVnd",
            v.image_url AS "imageUrl", p.id AS "productId", p.name AS "productName", p.category
     FROM product_variants v
     JOIN products p ON p.id = v.product_id
     WHERE v.id = $1 AND p.deleted_at IS NULL`,
    [variantId]
  )).rows[0];

  if (!variant) {
    throw Object.assign(new Error('Không tìm thấy phiên bản sản phẩm.'), { status: 404 });
  }

  const periods = [7, 14, 30, 90];
  const velocityByPeriod = {};
  let velocityMap30 = new Map();

  for (const p of periods) {
    const vMap = await getSalesVelocityMap(pool, p);
    if (p === 30) velocityMap30 = vMap;
    let totalSold = 0;
    for (const [key, val] of vMap.entries()) {
      if (key.endsWith(`:${variantId}`)) {
        totalSold += val.soldUnits;
      }
    }
    velocityByPeriod[`${p}d`] = {
      periodDays: p,
      soldUnits: totalSold,
      velocity: round(totalSold / p, 2)
    };
  }

  // Current stock per warehouse
  const whStock = (await pool.query(
    `SELECT w.id AS "warehouseId", w.code AS "warehouseCode", w.name AS "warehouseName",
            COALESCE(ws.quantity, 0) AS "currentStock",
            irs.lead_time_days AS "leadTimeDays",
            irs.safety_stock_days AS "safetyStockDays",
            irs.manual_reorder_point AS "manualReorderPoint",
            irs.manual_safety_stock AS "manualSafetyStock",
            irs.min_order_quantity AS "minOrderQuantity",
            irs.target_stock_days AS "targetStockDays"
     FROM warehouses w
     LEFT JOIN warehouse_stock ws ON ws.warehouse_id = w.id AND ws.variant_id = $1
     LEFT JOIN inventory_reorder_settings irs ON irs.warehouse_id = w.id AND irs.variant_id = $1
     WHERE w.active = true
     ORDER BY (w.code = 'MAIN') DESC, w.name ASC`,
    [variantId]
  )).rows;

  const incomingMap = await getIncomingStockMap(pool);

  const warehousesBreakdown = whStock.map(wh => {
    const key = `${wh.warehouseId}:${variantId}`;
    const incomingStock = incomingMap.get(key) || 0;
    const whVelocityData = velocityMap30.get(key) || { soldUnits: 0, velocity: 0 };
    const whVelocity30 = whVelocityData.velocity;
    const metrics = computeWarehouseReorderMetrics({
      currentStock: wh.currentStock,
      incomingStock,
      dailyVelocity: whVelocity30,
      settings: wh
    });

    return {
      warehouseId: wh.warehouseId,
      warehouseCode: wh.warehouseCode,
      warehouseName: wh.warehouseName,
      currentStock: metrics.currentStock,
      incomingStock: metrics.incomingStock,
      availableStock: metrics.availableStock,
      soldUnits: whVelocityData.soldUnits,
      salesVelocity: whVelocity30,
      safetyStock: metrics.safetyStock,
      reorderPoint: metrics.reorderPoint,
      leadTimeDays: metrics.leadTimeDays,
      safetyStockDays: metrics.safetyStockDays,
      manualReorderPoint: wh.manualReorderPoint,
      manualSafetyStock: wh.manualSafetyStock,
      daysOfSupply: metrics.daysOfSupply
    };
  });

  return {
    variant: {
      id: variant.id,
      sku: variant.sku,
      variantName: variant.variantName,
      productId: variant.productId,
      productName: variant.productName,
      category: variant.category,
      imageUrl: variant.imageUrl,
      priceVnd: Number(variant.priceVnd),
      costPriceVnd: Number(variant.costPriceVnd) || Math.round(Number(variant.priceVnd) * 0.6)
    },
    velocityByPeriod,
    warehousesBreakdown
  };
}

/**
 * Configure ROP and Lead time parameters for a variant in a warehouse
 */
async function upsertReorderSettings(pool, data) {
  const parsed = reorderSettingsSchema.parse(data);

  const query = `
    INSERT INTO inventory_reorder_settings (
      warehouse_id, variant_id, lead_time_days, safety_stock_days,
      manual_safety_stock, manual_reorder_point, min_order_quantity, target_stock_days, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
    ON CONFLICT (warehouse_id, variant_id)
    DO UPDATE SET
      lead_time_days = EXCLUDED.lead_time_days,
      safety_stock_days = EXCLUDED.safety_stock_days,
      manual_safety_stock = EXCLUDED.manual_safety_stock,
      manual_reorder_point = EXCLUDED.manual_reorder_point,
      min_order_quantity = EXCLUDED.min_order_quantity,
      target_stock_days = EXCLUDED.target_stock_days,
      updated_at = now()
    RETURNING
      id, warehouse_id AS "warehouseId", variant_id AS "variantId",
      lead_time_days AS "leadTimeDays", safety_stock_days AS "safetyStockDays",
      manual_safety_stock AS "manualSafetyStock", manual_reorder_point AS "manualReorderPoint",
      min_order_quantity AS "minOrderQuantity", target_stock_days AS "targetStockDays",
      updated_at AS "updatedAt"
  `;

  const values = [
    parsed.warehouseId,
    parsed.variantId,
    parsed.leadTimeDays,
    parsed.safetyStockDays,
    parsed.manualSafetyStock ?? null,
    parsed.manualReorderPoint ?? null,
    parsed.minOrderQuantity,
    parsed.targetStockDays
  ];

  const result = (await pool.query(query, values)).rows[0];

  // Invalidate cache for this warehouse across workers
  invalidateForecastCache(parsed.warehouseId);
  invalidateForecastCache('all');

  return result;
}

/**
 * Batch create a purchase order directly from forecast ROP recommendations
 */
async function createPurchaseOrderFromForecast(pool, {
  supplierId,
  warehouseId,
  items,
  reference = '',
  note = '',
  requestKey = null,
  allowPartial = false,
  actor
}) {
  if (!supplierId || !warehouseId) {
    throw Object.assign(new Error('Vui lòng chọn nhà cung cấp và kho nhận hàng.'), { status: 400 });
  }
  supplierId = assertUuid(supplierId, 'Mã nhà cung cấp không hợp lệ.');
  warehouseId = assertUuid(warehouseId, 'Mã kho nhận hàng không hợp lệ.');
  if (!Array.isArray(items) || !items.length || items.length > 500) {
    throw Object.assign(new Error('Danh sách đặt hàng không được để trống (tối đa 500 dòng).'), { status: 400 });
  }
  if (reference !== undefined && reference !== null && typeof reference !== 'string') {
    throw Object.assign(new Error('Mã tham chiếu đơn mua hàng phải là chuỗi văn bản.'), { status: 400 });
  }
  if (note !== undefined && note !== null && typeof note !== 'string') {
    throw Object.assign(new Error('Ghi chú đơn mua hàng phải là chuỗi văn bản.'), { status: 400 });
  }
  let cleanRequestKey = null;
  if (requestKey !== undefined && requestKey !== null && requestKey !== '') {
    if (typeof requestKey !== 'string') {
      throw Object.assign(new Error('Mã chống trùng đơn mua hàng (requestKey) không hợp lệ.'), { status: 400 });
    }
    cleanRequestKey = requestKey.trim();
    if (!cleanRequestKey || cleanRequestKey.length > 128) {
      throw Object.assign(new Error('Mã chống trùng đơn mua hàng (requestKey) phải từ 1 đến 128 ký tự.'), { status: 400 });
    }
  }
  const cleanReference = String(reference || '').trim().slice(0, 200);
  const cleanNote = (String(note || '').trim() || 'Tự động tạo từ dự báo tồn kho & ROP').slice(0, 1000);

  // Deduplicate & validate items BEFORE opening DB transaction (COM-08: prevent 500/22P02 & overflow)
  const MAX_QTY = 1_000_000;
  const MAX_COST_VND = 9_000_000_000_000;
  const mergedMap = new Map();
  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') {
      throw Object.assign(new Error('Mục sản phẩm đặt hàng không hợp lệ.'), { status: 400 });
    }
    const variantId = assertUuid(rawItem.variantId, 'Mã phiên bản sản phẩm không hợp lệ.');
    const qty = Number(rawItem.quantity);
    if (!Number.isSafeInteger(qty) || qty <= 0 || qty > MAX_QTY) {
      throw Object.assign(new Error('Số lượng đặt hàng phải là số nguyên dương từ 1 đến 1.000.000.'), { status: 400 });
    }
    let parsedUnitCost = undefined;
    if (rawItem.unitCostVnd !== undefined && rawItem.unitCostVnd !== null && rawItem.unitCostVnd !== '') {
      const c = Number(rawItem.unitCostVnd);
      if (!Number.isSafeInteger(c) || c < 0 || c > MAX_COST_VND) {
        throw Object.assign(new Error('Đơn giá nhập dự kiến không hợp lệ hoặc vượt giới hạn cho phép.'), { status: 400 });
      }
      parsedUnitCost = c;
    }
    const prev = mergedMap.get(variantId);
    if (prev) {
      if (prev.quantity + qty > MAX_QTY) {
        throw Object.assign(new Error('Tổng số lượng của một phiên bản vượt giới hạn 1.000.000.'), { status: 400 });
      }
      prev.quantity += qty;
      if (parsedUnitCost !== undefined) prev.unitCostVnd = parsedUnitCost;
    } else {
      mergedMap.set(variantId, {
        variantId,
        quantity: qty,
        unitCostVnd: parsedUnitCost
      });
    }
  }
  if (!mergedMap.size) {
    throw Object.assign(new Error('Danh sách đặt hàng không có sản phẩm hợp lệ.'), { status: 400 });
  }

  const requestHash = cleanRequestKey
    ? require('node:crypto')
        .createHash('sha256')
        .update(JSON.stringify({
          supplierId,
          warehouseId,
          reference: cleanReference,
          note: cleanNote,
          allowPartial: Boolean(allowPartial),
          items: [...mergedMap.values()].sort((a, b) => a.variantId.localeCompare(b.variantId))
        }))
        .digest('hex')
    : null;

  const created = await withTransaction(pool, async (client) => {
    if (cleanRequestKey) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`gaeru:purchase-order-req:${cleanRequestKey}`]);
      const existingPo = (await client.query(
        `SELECT id, number, status, total_vnd AS "totalVnd", created_at AS "createdAt", request_hash AS "requestHash"
         FROM purchase_orders WHERE request_key = $1`,
        [cleanRequestKey]
      )).rows[0];
      if (existingPo) {
        if (existingPo.requestHash && existingPo.requestHash !== requestHash) {
          throw Object.assign(new Error('Mã yêu cầu lập đơn mua hàng đã được sử dụng cho nội dung khác.'), { status: 409 });
        }
        const countRes = (await client.query(
          'SELECT COUNT(*)::integer AS cnt FROM purchase_order_items WHERE purchase_order_id = $1',
          [existingPo.id]
        )).rows[0];
        return {
          purchaseOrder: {
            id: existingPo.id,
            number: existingPo.number,
            status: existingPo.status,
            totalVnd: Number(existingPo.totalVnd),
            createdAt: existingPo.createdAt
          },
          itemsCount: Number(countRes?.cnt || 0),
          totalVnd: Number(existingPo.totalVnd),
          replayed: true,
          message: `Đơn mua hàng ${existingPo.number} đã được tạo trước đó cho yêu cầu này.`
        };
      }
    }

    // 1. Verify supplier
    const supplier = (await client.query(
      `SELECT id, name FROM suppliers WHERE id = $1 AND active = true`,
      [supplierId]
    )).rows[0];
    if (!supplier) throw Object.assign(new Error('Nhà cung cấp không tồn tại hoặc đã ngừng giao dịch.'), { status: 404 });

    // 2. Verify warehouse
    const warehouse = (await client.query(
      `SELECT id, name FROM warehouses WHERE id = $1 AND active = true`,
      [warehouseId]
    )).rows[0];
    if (!warehouse) throw Object.assign(new Error('Kho hàng không tồn tại hoặc đã ngừng hoạt động.'), { status: 404 });

    // 3. Resolve ALL requested variants & validate totals BEFORE allocating a PO number (#11)
    let totalVnd = 0;
    const validatedItems = [];
    const missingVariantIds = [];

    for (const item of mergedMap.values()) {
      const variant = (await client.query(
        `SELECT v.id, v.sku, v.name AS "variantName", v.cost_price_vnd AS "costPriceVnd",
                v.price_vnd AS "priceVnd", p.name AS "productName"
         FROM product_variants v
         JOIN products p ON p.id = v.product_id
         WHERE v.id = $1 AND p.deleted_at IS NULL`,
        [item.variantId]
      )).rows[0];

      if (!variant) {
        missingVariantIds.push(item.variantId);
        continue;
      }

      const qty = item.quantity;
      const unitCost = item.unitCostVnd !== undefined
        ? item.unitCostVnd
        : (Number(variant.costPriceVnd) || Math.round(Number(variant.priceVnd) * 0.6) || 0);
      const lineTotal = qty * unitCost;
      if (!Number.isSafeInteger(lineTotal) || lineTotal < 0 || lineTotal > MAX_COST_VND || totalVnd + lineTotal > MAX_COST_VND) {
        throw Object.assign(new Error('Tổng giá trị đơn mua hàng vượt giới hạn xử lý an toàn.'), { status: 400 });
      }
      totalVnd += lineTotal;

      validatedItems.push({
        variantId: variant.id,
        sku: variant.sku,
        productName: variant.productName,
        variantName: variant.variantName,
        quantity: qty,
        unitCostVnd: unitCost,
        totalVnd: lineTotal
      });
    }

    if (missingVariantIds.length > 0 && allowPartial !== true) {
      throw Object.assign(
        new Error(`Có ${missingVariantIds.length} phiên bản sản phẩm không còn tồn tại hoặc đã bị xóa. Vui lòng kiểm tra lại danh sách trước khi lập đơn mua.`),
        { status: 400, missingVariantIds }
      );
    }

    if (!validatedItems.length) {
      throw Object.assign(new Error('Không có sản phẩm hợp lệ để lập đơn mua.'), { status: 400, missingVariantIds });
    }

    // 4. Serialize PO number generation across concurrent transactions ONLY after all items pass validation
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gaeru:purchase-order-number'))");
    const countResult = (await client.query(`SELECT COUNT(*)::integer AS total FROM purchase_orders`)).rows[0];
    let nextNum = (Number(countResult?.total) || 0) + 1;
    const currentYear = new Date().getFullYear();
    let poNumber = `PO-${currentYear}-${String(nextNum).padStart(5, '0')}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      const dup = await client.query('SELECT 1 FROM purchase_orders WHERE number = $1 LIMIT 1', [poNumber]);
      if (!dup.rows.length) break;
      nextNum += 1;
      poNumber = attempt >= 18
        ? `PO-${currentYear}-${require('node:crypto').randomBytes(4).toString('hex').toUpperCase()}`
        : `PO-${currentYear}-${String(nextNum).padStart(5, '0')}`;
    }

    // 5. Insert purchase order (populate submitted_by metadata + optional idempotency request_key)
    const rawActorId = typeof actor?.id === 'string' ? actor.id.trim() : '';
    const actorId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawActorId) ? rawActorId : null;
    const actorUsername = String(actor?.username || 'system');
    const po = (await client.query(
      `INSERT INTO purchase_orders (
         number, supplier_id, warehouse_id, supplier_name, reference, note,
         status, total_vnd, created_by, created_by_username, submitted_by, submitted_by_username,
         request_key, request_hash
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'submitted', $7, $8, $9, $8, $9, $10, $11)
       RETURNING id, number, status, total_vnd AS "totalVnd", created_at AS "createdAt"`,
      [
        poNumber, supplierId, warehouseId, supplier.name, cleanReference,
        cleanNote, totalVnd, actorId, actorUsername, cleanRequestKey, requestHash
      ]
    )).rows[0];

    // 6. Insert items
    for (const it of validatedItems) {
      await client.query(
        `INSERT INTO purchase_order_items (
           purchase_order_id, variant_id, sku, product_name, variant_name,
           quantity, received_quantity, unit_cost_vnd, line_total_vnd
         )
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8)`,
        [po.id, it.variantId, it.sku, it.productName, it.variantName, it.quantity, it.unitCostVnd, it.totalVnd]
      );
    }

    const { appendAudit } = require('./audit');
    await appendAudit(client, {
      actor: actor || { username: actorUsername, source: 'system' },
      action: 'purchase_order.create_from_forecast',
      entityType: 'purchase_order',
      entityId: po.id,
      after: { number: po.number, supplierId, warehouseId, totalVnd, itemsCount: validatedItems.length }
    });

    return {
      purchaseOrder: po,
      itemsCount: validatedItems.length,
      totalVnd,
      message: `Đã tạo đơn mua hàng ${po.number} thành công từ gợi ý ROP.`
    };
  });

  // Invalidate cache across workers ONLY AFTER transaction commits
  invalidateForecastCache(warehouseId);
  invalidateForecastCache('all');
  return created;
}

/**
 * Express router for Inventory Forecast API
 */
function createInventoryForecastApi(pool) {
  const { Router } = require('express');
  const { requireCsrf } = require('./security');
  const router = Router();

  function requirePerm(permission) {
    return (req, res, next) => {
      const permissions = req.admin?.permissions || [];
      if (req.admin?.role === 'owner' || req.admin?.role === 'admin' || permissions.includes(permission) || permissions.includes('all')) {
        return next();
      }
      res.status(403).json({ error: 'Bạn không có quyền thực hiện nghiệp vụ này.' });
    };
  }

  // GET /api/gaeru_ceo/inventory/forecast
  router.get(['/forecast', '/inventory/forecast'], requirePerm('inventory.read'), async (req, res, next) => {
    try {
      const warehouseId = parseOptionalUuid(req.query.warehouseId, 'Mã kho hàng không hợp lệ.');
      const days = parseStrictPositiveInt(req.query.days, { defaultValue: 30, min: 1, max: 365, message: 'Số ngày dự báo không hợp lệ.' });
      const search = req.query.search || '';
      const status = req.query.status || null;
      const refresh = req.query.refresh === 'true' || req.query.refresh === '1';

      const forecast = await calculateInventoryForecast(pool, {
        warehouseId,
        days,
        search,
        status,
        useCache: !refresh
      });

      res.set('Cache-Control', 'no-store').json(forecast);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // GET /api/gaeru_ceo/inventory/forecast/variant/:variantId
  router.get(['/forecast/variant/:variantId', '/inventory/forecast/variant/:variantId'], requirePerm('inventory.read'), async (req, res, next) => {
    try {
      const detail = await getVariantForecastDetail(pool, req.params.variantId);
      res.set('Cache-Control', 'no-store').json(detail);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // PUT /api/gaeru_ceo/inventory/forecast/settings
  router.put(['/forecast/settings', '/inventory/forecast/settings'], requirePerm('inventory.approve'), requireCsrf, async (req, res, next) => {
    try {
      const saved = await upsertReorderSettings(pool, req.body);
      res.json({ success: true, settings: saved });
    } catch (err) {
      if (err.name === 'ZodError') {
        return res.status(400).json({ error: 'Dữ liệu cấu hình ROP không hợp lệ.', details: err.issues || err.errors });
      }
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // POST /api/gaeru_ceo/inventory/forecast/create-po
  router.post(['/forecast/create-po', '/inventory/forecast/create-po'], requirePerm('purchases.write'), requireCsrf, async (req, res, next) => {
    try {
      const result = await createPurchaseOrderFromForecast(pool, {
        supplierId: req.body.supplierId,
        warehouseId: req.body.warehouseId,
        items: req.body.items,
        reference: req.body.reference || '',
        note: req.body.note || '',
        requestKey: req.body.requestKey || req.get('Idempotency-Key') || null,
        allowPartial: req.body.allowPartial === true,
        actor: req.admin
      });
      res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({
          error: err.message,
          ...(Array.isArray(err.missingVariantIds) ? { missingVariantIds: err.missingVariantIds } : {})
        });
      }
      next(err);
    }
  });

  // POST /api/gaeru_ceo/inventory/forecast/clear-cache
  router.post(['/forecast/clear-cache', '/inventory/forecast/clear-cache'], requirePerm('inventory.read'), requireCsrf, (_req, res) => {
    invalidateForecastCache('');
    res.json({ success: true, message: 'Đã xóa bộ nhớ đệm dự báo kho.' });
  });

  return router;
}

module.exports = {
  ForecastCache,
  globalForecastCache,
  invalidateForecastCache,
  round,
  getSalesVelocityMap,
  getIncomingStockMap,
  getReorderSettingsMap,
  calculateInventoryForecast,
  getVariantForecastDetail,
  upsertReorderSettings,
  createPurchaseOrderFromForecast,
  createInventoryForecastApi
};
