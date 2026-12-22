const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const multer = require("multer");
const { Router } = require("express");
const { rateLimit } = require("express-rate-limit");
const { z } = require("zod");
const { requireAdmin, requireCsrf } = require("./security");
const { requirePermission } = require("./staff-access");
const { withTransaction } = require("./db");
const { checkoutAttemptKey, attemptOwner, lockCheckoutAttempt, openCheckoutAttempt, readCheckoutAttempt, attemptReceipt, closeCheckoutAttempt } = require("./checkout-attempts");
const { verifyVnpayQuery } = require("./vnpay");
const { activeChannelIds } = require("./payment-channels");
const { decoratePublicProductImages } = require("./lib/public-image-urls");
const { checkCustomerPhoneStatus, checkCustomerRegEmailStatus, phoneInvalidAtAfterReactivation } = require("./customer-lifecycle");
const { getFreshData, stockMap, isValidOrderQuantity, reserveStock, releaseStock, seedStock, flushAllCache, invalidateTags } = require("./cache");

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function consumeCustomerCart(client,customerId,items,source) {
  if (!customerId || source === "direct") return;
  if (!source) {
    // Preserve existing API clients' post-order behavior while bumping cart_revision (REM-070).
    await client.query("DELETE FROM customer_cart_items WHERE customer_id = $1 AND variant_id = ANY($2::uuid[])",[customerId,items.map(i=>i.id)]);
  } else {
    await client.query("SELECT id FROM customers WHERE id=$1 FOR UPDATE",[customerId]);
    const ids=items.map(i=>i.id), quantities=items.map(i=>i.quantity);
    await client.query(`WITH purchased AS (SELECT * FROM unnest($2::uuid[], $3::int[]) AS p(id,qty)),
      removed AS (DELETE FROM customer_cart_items c USING purchased p WHERE c.customer_id=$1 AND c.variant_id=p.id AND c.quantity<=p.qty)
      UPDATE customer_cart_items c SET quantity=c.quantity-p.qty,updated_at=now() FROM purchased p
      WHERE c.customer_id=$1 AND c.variant_id=p.id AND c.quantity>p.qty`,[customerId,ids,quantities]);
  }
  await client.query("UPDATE customers SET cart_revision=cart_revision+1 WHERE id=$1",[customerId]);
}

const orderSchema = z.object({
  customer: z.object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().email().max(254).transform(value=>value.toLowerCase()),
    phone: z.string().trim().regex(/^[+0-9().\s-]{8,30}$/),
    address: z.string().trim().min(5).max(250),
    city: z.string().trim().min(2).max(120),
    note: z.string().trim().max(1000).default("")
  }),
  cartSource:z.enum(["cart","direct"]).optional(),
  shippingCarrierId:z.enum(['viettel','spx']).optional(),
  expectedShippingFeeVnd:z.number().int().min(0).max(1000000000).optional(),
  expectedSubtotalVnd:z.number().int().min(0).max(2000000000).optional(),
  expectedBundleDiscountVnd:z.number().int().min(0).max(2000000000).optional(),
  expectedVoucherDiscountVnd:z.number().int().min(0).max(2000000000).optional(),
  expectedLoyaltyDiscountVnd:z.number().int().min(0).max(2000000000).optional(),
  expectedTotalVnd:z.number().int().min(0).max(2000000000).optional(),
  isTest: z.boolean().optional(),
  voucherCode: z.string().trim().toUpperCase().max(40).optional(),
  loyaltyPointsToRedeem: z.number().int().min(0).max(2000000000).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/).optional(),
  paymentMethod: z.enum(activeChannelIds),
  items: z.array(z.object({
    variantId: z.string().uuid(),
    quantity: z.number().int().min(1).max(99),
    expectedPriceVnd: z.number().int().min(0).max(2000000000).optional()
  })).min(1).max(30)
});

const {transitions} = require('./order-workflow');

async function tryMarkCartRecovered(client, payload) {
  await client.query("SAVEPOINT sp_mark_cart_recovered");
  try {
    await require("./abandoned-cart").markCartRecovered(client, payload);
    await client.query("RELEASE SAVEPOINT sp_mark_cart_recovered");
  } catch (_) {
    await client.query("ROLLBACK TO SAVEPOINT sp_mark_cart_recovered").catch(() => {});
  }
}

async function releaseCheckoutIntentOnClient(client, intentId, nextStatus = "released", auditMeta = null) {
  let intent = null;
  await client.query("SAVEPOINT sp_intent_hold_cols");
  try {
    intent = (await client.query(
      `SELECT id, status, provider, order_number AS "orderNumber",
              provider_request_id AS "providerRequestId", amount_vnd AS "amountVnd",
              customer_id AS "customerId", held_loyalty_points AS "heldLoyaltyPoints",
              held_loyalty_expires_at AS "heldLoyaltyExpiresAt"
       FROM checkout_payment_intents WHERE id = $1 FOR UPDATE`,
      [intentId]
    )).rows[0];
    await client.query("RELEASE SAVEPOINT sp_intent_hold_cols");
  } catch (colErr) {
    await client.query("ROLLBACK TO SAVEPOINT sp_intent_hold_cols");
    if (colErr?.code !== "42703") throw colErr;
    intent = (await client.query(
      `SELECT id, status, provider, order_number AS "orderNumber",
              provider_request_id AS "providerRequestId", amount_vnd AS "amountVnd"
       FROM checkout_payment_intents WHERE id = $1 FOR UPDATE`,
      [intentId]
    )).rows[0];
  }
  if (!intent || intent.status !== "pending_provider") return;

  if (intent.customerId && Number(intent.heldLoyaltyPoints) > 0) {
    const heldPts = Number(intent.heldLoyaltyPoints);
    await client.query("SELECT id FROM customers WHERE id = $1 FOR UPDATE", [intent.customerId]);
    const loyRow = (await client.query(
      `SELECT customer_id AS "customerId", points_balance AS "pointsBalance",
              expires_at AS "expiresAt"
         FROM customer_loyalty WHERE customer_id = $1 FOR UPDATE`,
      [intent.customerId]
    )).rows[0];
    const afterSweep = loyRow
      ? await require("./loyalty-api").expireLockedLoyaltyIfDue(client, loyRow)
      : null;
    const expMs = intent.heldLoyaltyExpiresAt ? new Date(intent.heldLoyaltyExpiresAt).getTime() : NaN;
    const loyOrigExpMs = loyRow?.expiresAt ? new Date(loyRow.expiresAt).getTime() : NaN;
    const isPastOriginalExpiry = (Number.isFinite(expMs) && expMs <= Date.now())
      || (!intent.heldLoyaltyExpiresAt && Number.isFinite(loyOrigExpMs) && loyOrigExpMs <= Date.now());
    if (!isPastOriginalExpiry) {
      await client.query(
        `UPDATE customer_loyalty
         SET points_balance = points_balance + $2,
             expires_at = COALESCE(expires_at, $3::timestamptz),
             updated_at = now()
         WHERE customer_id = $1`,
        [intent.customerId, heldPts, intent.heldLoyaltyExpiresAt || null]
      );
    } else {
      const liveBal = Math.max(0, Number(afterSweep?.pointsBalance || 0));
      await client.query(
        `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key)
         VALUES ($1, NULL, 'expire', $2, $3, $4, $5)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          intent.customerId,
          -heldPts,
          liveBal,
          `Thu hồi GAERU Xu hết hạn khi hủy/hết hạn phiên thanh toán ${intent.orderNumber || intent.id}`,
          `expire-intent-hold:${intent.id}`
        ]
      );
    }
  }

  const holdsRes = await client.query(
    `SELECT id, variant_id AS "variantId", warehouse_id AS "warehouseId", quantity
     FROM checkout_stock_holds
     WHERE intent_id = $1 AND released_at IS NULL
     ORDER BY variant_id, warehouse_id
     FOR UPDATE`,
    [intentId]
  );

  const byVariant = new Map();
  for (const h of holdsRes.rows) {
    if (!byVariant.has(h.variantId)) byVariant.set(h.variantId, []);
    byVariant.get(h.variantId).push(h);
  }

  for (const [variantId, holds] of [...byVariant.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const varMeta = (await client.query(
      `SELECT v.id, v.sku, v.name AS "variantName", p.name AS "productName"
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
       WHERE v.id = $1 FOR UPDATE OF v`,
      [variantId]
    )).rows[0];
    const heldWhIds = [...new Set(holds.map((h) => h.warehouseId).filter(Boolean))].sort();
    const whBeforeMap = new Map();
    if (heldWhIds.length) {
      const wsRows = (await client.query(
        "SELECT warehouse_id, quantity FROM warehouse_stock WHERE variant_id = $1 AND warehouse_id = ANY($2::uuid[]) ORDER BY warehouse_id FOR UPDATE",
        [variantId, heldWhIds]
      )).rows;
      for (const r of wsRows) whBeforeMap.set(r.warehouse_id, Number(r.quantity || 0));
    }
    let totalReleased = 0;
    for (const h of holds) {
      if (h.warehouseId) {
        const beforeQty = whBeforeMap.has(h.warehouseId) ? whBeforeMap.get(h.warehouseId) : 0;
        const afterQty = beforeQty + h.quantity;
        await client.query(
          "UPDATE warehouse_stock SET quantity = $3, updated_at = now() WHERE warehouse_id = $1 AND variant_id = $2",
          [h.warehouseId, variantId, afterQty]
        );
        whBeforeMap.set(h.warehouseId, afterQty);
        if (varMeta) {
          await client.query(
            `INSERT INTO inventory_movements (event_key, warehouse_id, variant_id, sku, product_name, variant_name,
              movement_type, delta, quantity_before, quantity_after, reference_type, reference_id, reason, actor_id, actor_username)
             VALUES ($1, $2, $3, $4, $5, $6, 'sale_release', $7, $8, $9, 'checkout_intent', $10, $11, NULL, 'system')
             ON CONFLICT (event_key) DO NOTHING`,
            [
              `release-hold:${intentId}:${variantId}:${h.warehouseId}:${h.id}`,
              h.warehouseId,
              variantId,
              varMeta.sku,
              varMeta.productName,
              varMeta.variantName,
              h.quantity,
              beforeQty,
              afterQty,
              String(intentId),
              `Hoàn tồn do hủy/hết hạn phiên thanh toán ${intent.orderNumber || intentId}`
            ]
          );
        }
      }
      await client.query("UPDATE checkout_stock_holds SET released_at = now() WHERE id = $1", [h.id]);
      totalReleased += h.quantity;
    }
    if (totalReleased > 0) {
      await client.query(
        "UPDATE product_variants SET stock_quantity = stock_quantity + $2, updated_at = now() WHERE id = $1",
        [variantId, totalReleased]
      );
    }
  }

  await client.query(
    "UPDATE checkout_payment_intents SET status = $2, updated_at = now() WHERE id = $1",
    [intentId, nextStatus]
  );
  if (nextStatus === "ambiguous" || (nextStatus === "released" && auditMeta?.code === "PAYMENT_PROVIDER_REJECTED")) {
    try {
      await require("./audit").appendAudit(client, {
        actor: { username: intent.provider || "payment_gateway", source: "payment_gateway" },
        action: nextStatus === "ambiguous"
          ? `payment.${intent.provider || "gateway"}.intent_ambiguous`
          : `payment.${intent.provider || "gateway"}.create_rejected`,
        entityType: "checkout_payment_intent",
        entityId: String(intentId),
        metadata: {
          orderNumber: intent.orderNumber,
          providerRequestId: intent.providerRequestId,
          amountVnd: intent.amountVnd,
          ...(auditMeta || {})
        }
      });
    } catch (_) {}
  }
}

async function releaseCheckoutIntent(poolInstance, intentId, nextStatus = "released", auditMeta = null) {
  if (!intentId) return;
  await withTransaction(poolInstance, (client) => releaseCheckoutIntentOnClient(client, intentId, nextStatus, auditMeta));
}

async function releaseExpiredCheckoutIntents(poolInstance) {
  if (typeof poolInstance?.query !== "function") return;
  let lockClient = null;
  let lockAcquired = false;
  try {
    if (typeof poolInstance.connect === "function") {
      try {
        lockClient = await poolInstance.connect();
        const lockRes = await lockClient.query(
          "SELECT pg_try_advisory_lock(hashtext('gaeru:release-expired-intents')) AS acquired"
        );
        if (lockRes?.rows?.[0]?.acquired === false) return;
        lockAcquired = lockRes?.rows?.[0]?.acquired === true;
      } catch (_) {}
    }
    const qClient = lockClient || poolInstance;
    let releasedCount = 0;
    for (let batch = 0; batch < 25; batch++) {
      const expired = await qClient.query(
        "SELECT id FROM checkout_payment_intents WHERE status = 'pending_provider' AND expires_at <= now() LIMIT 20"
      );
      if (!expired.rows.length) break;
      for (const row of expired.rows) {
        if (lockClient) {
          try {
            await lockClient.query("BEGIN");
            await releaseCheckoutIntentOnClient(lockClient, row.id, "expired");
            await lockClient.query("COMMIT");
            releasedCount++;
          } catch (_) {
            await lockClient.query("ROLLBACK").catch(() => {});
          }
        } else {
          await releaseCheckoutIntent(poolInstance, row.id, "expired").then(() => { releasedCount++; }).catch(() => {});
        }
      }
      if (expired.rows.length < 20) break;
    }
    if (releasedCount > 0) {
      try { invalidateTags(['product:list', 'catalog', 'search-index', 'stock'], { immediate: true }); } catch (_) {}
    }
    try {
      await qClient.query(
        `DELETE FROM order_idempotency_keys WHERE ctid IN (
          SELECT k.ctid FROM order_idempotency_keys k WHERE k.expires_at <= now()
          AND (k.status = 'completed' OR NOT EXISTS (
            SELECT 1 FROM checkout_attempt_ledger l WHERE l.attempt_key = k.idempotency_key
              AND l.owner_key = gaeru_checkout_canonical_owner(k.scope_key) AND l.state = 'claimed'))
          ORDER BY k.expires_at LIMIT 200 FOR UPDATE OF k SKIP LOCKED)`
      );
    } catch (_) {}
  } catch (_) {
  } finally {
    if (lockAcquired && lockClient) {
      await lockClient.query("SELECT pg_advisory_unlock(hashtext('gaeru:release-expired-intents'))").catch(() => {});
    }
    try { lockClient?.release?.(); } catch (_) {}
  }
}

const sharedPublicCatalogCache = new WeakMap();
let sharedCatalogRevision = 0;
try {
  const { cacheEvents } = require("./cache");
  cacheEvents.on("invalidated", (payload) => {
    const tags = payload?.tags;
    if (!Array.isArray(tags) || tags.length === 0 || tags.some((t) => t === "*" || ["catalog", "stock", "promotion", "promotions", "product", "products"].includes(t) || String(t).startsWith("product:"))) {
      sharedCatalogRevision++;
    }
  });
} catch (_) {}

function earliestPromotionExpiryMs(products) {
  let earliest = Infinity;
  for (const p of (products || [])) {
    for (const v of (p?.variants || [])) {
      const endsAt = v?.promotion?.endsAt;
      if (endsAt) {
        const ts = new Date(endsAt).getTime();
        if (Number.isFinite(ts) && ts < earliest) earliest = ts;
      }
    }
  }
  return earliest;
}

async function loadProducts(pool, { includeDrafts = false, deleted = false, search = "" } = {}) {
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.NODE_TEST_CONTEXT);
  const useSharedCache = !includeDrafts && !deleted && !search.trim() && !isTest && pool && typeof pool === "object";
  if (useSharedCache) {
    const entry = sharedPublicCatalogCache.get(pool);
    const now = Date.now();
    if (entry && entry.revision === sharedCatalogRevision && entry.data && now < entry.expiresAt) {
      return entry.data;
    }
    if (entry && entry.inFlight && entry.inFlightRevision === sharedCatalogRevision) {
      return entry.inFlight;
    }
    const rev = sharedCatalogRevision;
    const promise = (async () => {
      try {
        const rows = await queryProductsUncached(pool, { includeDrafts: false, deleted: false, search: "" });
        if (rev === sharedCatalogRevision) {
          const builtAt = Date.now();
          const promoEnd = earliestPromotionExpiryMs(rows);
          const expiresAt = Math.min(builtAt + 3000, promoEnd);
          sharedPublicCatalogCache.set(pool, { revision: rev, data: rows, expiresAt, inFlight: null, inFlightRevision: rev });
        }
        return rows;
      } catch (err) {
        const cur = sharedPublicCatalogCache.get(pool);
        if (cur && cur.inFlight === promise) cur.inFlight = null;
        throw err;
      }
    })();
    sharedPublicCatalogCache.set(pool, {
      revision: entry?.revision ?? -1,
      data: entry?.data ?? null,
      expiresAt: entry?.expiresAt ?? 0,
      inFlight: promise,
      inFlightRevision: rev
    });
    return promise;
  }
  return queryProductsUncached(pool, { includeDrafts, deleted, search });
}

async function queryProductsUncached(pool, { includeDrafts = false, deleted = false, search = "", ids = null } = {}) {
  const visibility = includeDrafts ? (deleted ? "WHERE p.deleted_at IS NOT NULL" : "WHERE p.deleted_at IS NULL") : "WHERE p.active = true AND p.deleted_at IS NULL";
  const query = `
    SELECT p.id, p.slug, p.name, p.category,
      gaeru_catalog_warranty_months(p.category, p.slug) AS "warrantyMonths",
      p.descriptor, p.description, p.card_title AS "cardTitle", p.card_summary AS "cardSummary",
      p.image_url AS "imageUrl", p.image_alt AS "imageAlt", p.active, p.edit_version AS version, p.deleted_at AS "deletedAt",
      p.sort_order AS "sortOrder", COALESCE(p.shopee_url, '') AS "shopeeUrl", COALESCE(p.tiktok_shop_url, '') AS "tiktokShopUrl",
      COALESCE(m.description_media,'[]'::jsonb) AS "descriptionMedia",COALESCE(m.gallery,'[]'::jsonb) AS gallery,COALESCE(m.option_groups,'[]'::jsonb) AS "optionGroups",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', v.id, 'sku', v.sku, 'name', v.name, 'options', v.options,
          'priceVnd', v.price_vnd, 'stockQuantity', v.stock_quantity, 'active', v.active, 'imageUrl', v.image_url
        ) ORDER BY v.name)
        FROM product_variants v
        WHERE v.product_id = p.id ${includeDrafts ? "" : "AND v.active = true"}
      ), '[]'::jsonb) AS variants
    FROM products p LEFT JOIN product_presentations m ON m.product_id=p.id
    ${visibility} ${ids ? "AND p.id=ANY($1::uuid[])" : ""}
    ORDER BY p.sort_order, p.name, p.id`;
  const result = await pool.query(query, ids ? [ids] : []);
  const { normalizeBrandText } = require("./primary-domain");
  const { resolveVariantDisplayName } = require("./lib/variant-label");
  for (const p of result.rows) {
    p.name = normalizeBrandText(p.name);
    p.descriptor = normalizeBrandText(p.descriptor);
    p.description = normalizeBrandText(p.description);
    p.cardTitle = normalizeBrandText(p.cardTitle);
    p.cardSummary = normalizeBrandText(p.cardSummary);
    const normalizedAlt = String(normalizeBrandText(p.imageAlt) || '').trim();
    p.imageAlt = (!normalizedAlt || /^(?:new|image|img|photo|untitled)$/i.test(normalizedAlt)) ? p.name : normalizedAlt;
    if (Array.isArray(p.variants)) {
      for (const v of p.variants) {
        if (v && typeof v === 'object') v.name = resolveVariantDisplayName(v);
      }
    }
  }
  if(!includeDrafts){const priced=await require("./product-promotions").applyPromotions(pool,result.rows.flatMap(p=>p.variants));const byId=new Map(priced.map(v=>[v.id,v]));for(const p of result.rows)p.variants=p.variants.map(v=>byId.get(v.id));}
  const needle = search.trim().toLocaleLowerCase("vi");
  if (!needle) return result.rows;
  return result.rows.filter((product) =>
    `${product.name} ${product.slug} ${product.description} ${product.category} ${product.descriptor} ${product.variants.map((variant) => `${variant.name} ${variant.sku}`).join(" ")}`
      .toLocaleLowerCase("vi").includes(needle)
  );
}

async function lockVariantWithProduct(client, variantId) {
  const parentResult = await client.query(
    `SELECT p.id, p.active FROM products p
     JOIN product_variants v ON v.product_id = p.id
     WHERE v.id=$1 AND p.deleted_at IS NULL FOR UPDATE OF p`,
    [variantId]
  );
  const product = parentResult.rows[0];
  if (!product) return null;
  const variantResult = await client.query(
    'SELECT id, active, stock_quantity AS "stockQuantity" FROM product_variants WHERE id=$1 AND product_id=$2 FOR UPDATE',
    [variantId, product.id]
  );
  const variant = variantResult.rows[0];
  return variant ? { product, variant } : null;
}

async function requireAnotherActiveVariant(client, product, variant) {
  if (!product.active || !variant.active) return;
  const result = await client.query(
    "SELECT COUNT(*)::int AS count FROM product_variants WHERE product_id=$1 AND active=true AND id<>$2",
    [product.id, variant.id]
  );
  if (!result.rows[0]?.count) {
    const error = new Error("Sản phẩm đang hiển thị cần ít nhất một phiên bản đang bán. Hãy tạm ẩn sản phẩm trước khi ẩn hoặc xóa phiên bản cuối cùng.");
    error.status = 409;
    throw error;
  }
}

async function getSettings(pool, keys) {
  const result = await pool.query(
    "SELECT setting_key, setting_value FROM store_settings WHERE setting_key = ANY($1::text[])",
    [keys]
  );
  return Object.fromEntries(result.rows.map((row) => [row.setting_key, row.setting_value]));
}

function createStoreApi(pool, { ordersEnabled = false, getOrdersEnabled = null, vnpayConfig = null, getVnpayConfig = null, paymentChannels = null, getPaymentChannels = null, paymentFetcher = fetch, publicBaseUrl = "https://gaeru.com", inventory = null, finance = null, audit = async () => {}, shippingChoices = false, checkoutAccounts = false, config = null, misaFetcher = fetch } = {}) {
  const router = Router();
  const { sharedStore } = require("./security-hardening");
  const orderRateOptions = {
    windowMs: 15 * 60 * 1000,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Quá nhiều yêu cầu đặt hàng. Vui lòng thử lại sau." }
  };
  const orderLimit = rateLimit({ ...orderRateOptions, ...sharedStore(pool, config || {}, "store-order-submit"), limit: 10 });
  const attemptLimit = rateLimit({ ...orderRateOptions, ...sharedStore(pool, config || {}, "store-checkout-attempt"), limit: 20 });
  const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
      if (["image/png", "image/jpeg", "image/webp"].includes(file.mimetype)) return callback(null, true);
      callback(new Error("Chỉ chấp nhận ảnh PNG, JPEG hoặc WebP."));
    }
  });
  const parseImageUpload = (req, res, next) => {
    imageUpload.single("image")(req, res, (error) => {
      if (error) return res.status(400).json({ error: error.message });
      next();
    });
  };

  let cachedStoreConfig = null;
  let cachedStoreConfigTime = 0;
  let inFlightStoreConfigPromise = null;
  let cachedPublicSettings = null;
  let cachedPublicSettingsTime = 0;
  let inFlightPublicSettingsPromise = null;
  const STORE_CONFIG_CACHE_TTL_MS = (process.env.NODE_ENV === 'test' || config?.NODE_ENV === 'test') ? 0 : 5000;

  async function resolvePublicSettingsSnapshot() {
    const now = Date.now();
    if (cachedPublicSettings && (now - cachedPublicSettingsTime) < STORE_CONFIG_CACHE_TTL_MS) {
      return cachedPublicSettings;
    }
    if (inFlightPublicSettingsPromise) {
      return inFlightPublicSettingsPromise;
    }
    inFlightPublicSettingsPromise = (async () => {
      try {
        const [settings, carriers] = await Promise.all([
          getSettings(pool, ["shipping_note", "shipping_rates", "ga_measurement_id"]),
          shippingChoices ? require("./shipping-choice").availableCarriers(pool) : Promise.resolve(null)
        ]);
        const snapshot = {
          settings,
          shippingCarriers: carriers ? carriers.map(({ id, name }) => ({ id, name })) : null
        };
        cachedPublicSettings = snapshot;
        cachedPublicSettingsTime = Date.now();
        return snapshot;
      } finally {
        inFlightPublicSettingsPromise = null;
      }
    })();
    return inFlightPublicSettingsPromise;
  }

  async function resolveStorePaymentConfig() {
    const now = Date.now();
    if (cachedStoreConfig && (now - cachedStoreConfigTime) < STORE_CONFIG_CACHE_TTL_MS) {
      return cachedStoreConfig;
    }
    if (inFlightStoreConfigPromise) {
      return inFlightStoreConfigPromise;
    }
    inFlightStoreConfigPromise = (async () => {
      try {
        const resolvedOrdersEnabled = getOrdersEnabled ? await getOrdersEnabled() : ordersEnabled;
        const resolvedVnpayConfig = getVnpayConfig ? await getVnpayConfig() : vnpayConfig;
        const resolvedPaymentChannels = getPaymentChannels ? await getPaymentChannels() : paymentChannels;
        const resolvedVnpayCallbackConfig = resolvedPaymentChannels?.callbackConfigs?.vnpay || resolvedVnpayConfig;
        cachedStoreConfig = {
          ordersEnabled: resolvedOrdersEnabled,
          paymentChannels: resolvedPaymentChannels,
          vnpayCallbackConfig: resolvedVnpayCallbackConfig
        };
        cachedStoreConfigTime = Date.now();
        return cachedStoreConfig;
      } finally {
        inFlightStoreConfigPromise = null;
      }
    })();
    return inFlightStoreConfigPromise;
  }

  function invalidateStoreConfigCache() {
    cachedStoreConfig = null;
    cachedStoreConfigTime = 0;
    inFlightStoreConfigPromise = null;
    cachedPublicSettings = null;
    cachedPublicSettingsTime = 0;
    inFlightPublicSettingsPromise = null;
  }

  // GAERU F-09, DB-01 & DB-02: Singleflight read-through cache with revision counter and stockMap TTL
  let catalogRevision = 0;
  let cachedCatalogProducts = null;
  let cachedCatalogProductsTime = 0;
  let inFlightCatalogPromise = null;
  const CATALOG_CACHE_TTL_MS = (process.env.NODE_ENV === 'test' || config?.NODE_ENV === 'test') ? 0 : 3000;
  const { LRUCache } = require('lru-cache');
  const stockTimestampMap = new LRUCache({ max: 512 });
  const STOCK_MAP_TTL_MS = (process.env.NODE_ENV === 'test' || config?.NODE_ENV === 'test') ? 60000 : 5000;

  const semanticSearchCache = new Map();

  function invalidateCatalogCache() {
    catalogRevision++;
    cachedCatalogProducts = null;
    cachedCatalogProductsTime = 0;
    inFlightCatalogPromise = null;
    semanticSearchCache.clear();
  }
  try {
    const { cacheEvents } = require('./cache');
    cacheEvents.on('invalidated', (payload) => {
      const tags = payload?.tags;
      if (!Array.isArray(tags) || tags.length === 0 || tags.some(t => t === '*' || ['catalog', 'stock', 'promotion', 'promotions', 'product', 'products'].includes(t) || String(t).startsWith('product:'))) {
        invalidateCatalogCache();
      }
      if (!Array.isArray(tags) || tags.length === 0 || tags.some(t => t === '*' || ['store-config', 'settings', 'payment-channels', 'shipping'].includes(t))) {
        invalidateStoreConfigCache();
      }
    });
  } catch (_) {}

  async function getCachedCatalogProducts() {
    const now = Date.now();
    if (cachedCatalogProducts && (now - cachedCatalogProductsTime) < CATALOG_CACHE_TTL_MS) {
      return cachedCatalogProducts;
    }
    if (inFlightCatalogPromise) {
      return inFlightCatalogPromise;
    }
    const currentRevision = catalogRevision;
    inFlightCatalogPromise = (async () => {
      try {
        const products = await loadProducts(pool);
        // Only publish if revision did not change during in-flight fetch (DB-01)
        if (currentRevision === catalogRevision) {
          cachedCatalogProducts = products;
          cachedCatalogProductsTime = Date.now();
          products?.forEach(p => p.variants?.forEach(v => {
            const qty = Number(v.stockQuantity ?? v.stock ?? 0);
            if (v.sku) {
              stockMap.set(v.sku, qty);
              stockTimestampMap.set(v.sku, Date.now());
            }
            if (v.id) {
              stockMap.set(v.id, qty);
              stockTimestampMap.set(v.id, Date.now());
            }
          }));
        }
        return products;
      } finally {
        if (currentRevision === catalogRevision) {
          inFlightCatalogPromise = null;
        }
      }
    })();
    return inFlightCatalogPromise;
  }

  router.use(async (req, res, next) => {
    const p = req.path || '';
    const isCatalogOnly = /^\/products(?:\/|$)/.test(p) || p === '/search-index.json' || p === '/search/semantic' || /^\/stock(?:\/|$)/.test(p) || /^\/categories(?:\/|$)/.test(p) || /^\/editorial(?:\/|$)/.test(p);
    if (isCatalogOnly) {
      return next();
    }
    try {
      const cfg = await resolveStorePaymentConfig();
      req.ordersEnabled = cfg.ordersEnabled;
      req.paymentChannels = cfg.paymentChannels;
      req.vnpayCallbackConfig = cfg.vnpayCallbackConfig;
      next();
    } catch (error) {
      next(error);
    }
  });
  router.get("/products", async (req, res, next) => {
    try {
      const search = String(req.query.q || "").trim();
      const products = search ? await loadProducts(pool, { search }) : await getCachedCatalogProducts();
      if (search) {
        products?.forEach(p => p.variants?.forEach(v => {
          const qty = Number(v.stockQuantity ?? v.stock ?? 0);
          if (v.sku) stockMap.set(v.sku, qty);
          if (v.id) stockMap.set(v.id, qty);
        }));
      }
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.setHeader('Cloudflare-CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.json(decoratePublicProductImages({ products }));
    } catch (err) {
      next(err);
    }
  });

  router.get("/products/:slug", async (req, res, next) => {
    try {
      const products = await getCachedCatalogProducts();
      const targetSlug = req.params.slug;
      const product = products.find((item) => item.slug === targetSlug || item.slug === targetSlug.replace(/^gaeru-/, '') || item.slug === 'gaeru-' + targetSlug);
      if (!product) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.setHeader('Cloudflare-CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.json(decoratePublicProductImages({ product }));
    } catch (err) {
      next(err);
    }
  });

  router.get("/products/:slug/bundles", async (req, res, next) => {
    try {
      const bundles = await require("./product-bundles").getApplicableBundles(pool, { slug: req.params.slug });
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.json({ bundles });
    } catch (err) {
      next(err);
    }
  });

  const CATEGORY_SEARCH_KEYWORDS = {
    audio: ["micro", "microphone", "mic", "thu âm", "micro không dây", "mic cài áo"],
    video: ["gimbal", "quay video", "chống rung", "theo dõi ai", "livestream", "vlog"],
    accessory: ["phụ kiện", "gậy selfie", "gậy chụp hình", "tripod", "chân đỡ", "vlog", "livestream"]
  };

  router.get("/search-index.json", async (req, res, next) => {
    try {
      const index = await getFreshData('data:search-index', async () => {
        const all = await getFreshData('data:catalog', () => loadProducts(pool));
        return (all || []).map(p => ({
          name: p.name,
          slug: p.slug,
          sku: p.variants?.[0]?.sku || p.sku || '',
          variants: (p.variants || []).filter(v => v.active).map(v => ({
            name: v.name,
            sku: v.sku,
            options: v.options,
            inStock: Number(v.stockQuantity ?? v.stock ?? 0) > 0
          })),
          desc: p.cardSummary || p.descriptor || p.description || '',
          price: p.variants?.[0]?.priceVnd || p.priceVnd || 0,
          originalPrice: p.variants?.[0]?.originalPriceVnd || p.originalPriceVnd || 0,
          imageUrl: p.imageUrl || '',
          category: p.category || '',
          inStock: p.variants?.some(v => (v.stockQuantity ?? v.stock ?? 0) > 0) ?? true,
          tags: [...new Set([
            p.name,
            p.cardTitle,
            p.slug,
            p.category,
            p.descriptor,
            ...(CATEGORY_SEARCH_KEYWORDS[p.category] || []),
            ...(p.variants || []).map(v => v.sku)
          ].filter(Boolean))]
        }));
      });
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.setHeader('Cloudflare-CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.json(index);
    } catch (err) {
      next(err);
    }
  });

  // Tier 3.1: Hybrid Lexical + GPU AI Semantic Storefront Search (Products + News Guides)
  const semanticSearchLimit = rateLimit({
    ...sharedStore(pool, config || {}, "semantic-search"),
    windowMs: 60 * 1000,
    limit: (config?.NODE_ENV === "test" || process.env.NODE_ENV === "test") ? 600 : 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Quá nhiều yêu cầu tìm kiếm. Vui lòng thử lại sau." }
  });
  router.get("/search/semantic", semanticSearchLimit, async (req, res, next) => {
    try {
      const rawQ = String(req.query.q || '').trim().slice(0, 160);
      const limit = Math.max(1, Math.min(8, parseInt(String(req.query.limit || '4'), 10) || 4));
      if (rawQ.length < 2) {
        return res.json({ query: rawQ, semantic: false, products: [], articles: [] });
      }
      const { normalizeVi, expandQueryVi, tokenizeMeaningful, tokenOverlapScore } = require('./lib/ai-nlu');
      const { embedText, cosineSimilarity, isGpuAiEnabled } = require('./lib/gpu-ai-client');
      const { ensureEmbeddings } = require('./lib/embedding-store');

      const cacheKey = `${normalizeVi(rawQ)}::${limit}`;
      const cached = semanticSearchCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.setHeader('Cache-Control', 'public, max-age=30');
        return res.json(cached.value);
      }

      const [catalog, newsRows] = await Promise.all([
        getFreshData('data:catalog', () => loadProducts(pool)),
        typeof pool?.query === 'function'
          ? pool.query("SELECT slug, title, excerpt FROM news_posts WHERE status='published' ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT 60").then(r => r.rows || []).catch(() => [])
          : Promise.resolve([])
      ]);

      const expandedQ = expandQueryVi(rawQ);
      const qTokens = tokenizeMeaningful(expandedQ);
      let qVec = null;
      let prodVecs = new Map();
      let newsVecs = new Map();

      if (isGpuAiEnabled()) {
        const prodItems = (catalog || []).map(p => ({
          key: String(p.slug),
          text: `${p.name || ''}. ${p.category || ''}. ${p.descriptor || ''}. ${p.cardSummary || p.description || ''}`.replace(/\s+/g, ' ').trim()
        }));
        const newsItems = newsRows.map(n => ({
          key: String(n.slug),
          text: `${n.title || ''}. ${n.excerpt || ''}`.replace(/\s+/g, ' ').trim()
        }));
        const [qv, pv, nv] = await Promise.all([
          embedText(rawQ).catch(() => null),
          ensureEmbeddings(pool, 'products', prodItems).catch(() => new Map()),
          ensureEmbeddings(pool, 'news', newsItems).catch(() => new Map())
        ]);
        qVec = qv;
        prodVecs = pv;
        newsVecs = nv;
      }

      const normRawQ = normalizeVi(rawQ)
        .replace(/\bmicro[\s-]*usb\b/g, 'microusb')
        .replace(/\b(?:usb|type)[\s-]*c\b/g, 'usbc')
        .replace(/\busb[\s-]*a\b/g, 'usba')
        .replace(/\b3[\s.]*5\s*mm\b/g, '35mm')
        .replace(/\b(?:mic|microphone)\b/g, 'micro');
      const cleanedForMic = normRawQ.replace(/\biphone\s*(?:1[0-9]|[78]|x[rs]?|se)\b/g, ' ');
      const micCountMatch = /\b(?:bo\s+)?([12])\s+micro\b|\bmicro\s+([12])\s+bo\b|\b([12])\s+bo\s+micro\b|\bbo\s+micro\s+([12])\b/.exec(cleanedForMic);
      const requiredMicCount = micCountMatch ? Number(micCountMatch[1] || micCountMatch[2] || micCountMatch[3] || micCountMatch[4]) : null;
      const isIphoneQuery = /\biphone\b/.test(normRawQ);
      const isIphone15Plus = /\biphone\s*(?:15|16|17|18|19)\b/.test(normRawQ);
      const isIphoneLightning = /\biphone\s*(?:14|13|12|11|x|xr|xs|se|8|7)\b/.test(normRawQ);
      const hasExplicitVideo = /\b(?:gimbal|p01|theo doi chu the|xoay 360|chong rung|quay video|quay phim)\b/.test(normRawQ);
      const hasExplicitAccessory = /\b(?:tripod|p185|gay selfie|gay chup|chan do|chan dung|chan may|gia do|remote|phu kien)\b/.test(normRawQ);
      const hasExplicitNonAudio = hasExplicitVideo || hasExplicitAccessory;
      const asksForMic = /\b(?:micro|thu am|dau thu|cai ao|loc am|chong on|dau chuyen|adapter|bo chuyen|k9|m3|g1|g4|g5|g6)\b/.test(normRawQ) || requiredMicCount !== null;
      const explicitQueryPorts = ['usbc', 'lightning', 'microusb', 'usba', '35mm'].filter(tok => new RegExp(`\\b${tok}\\b`).test(normRawQ));
      const micQueryPorts = [...explicitQueryPorts];
      if (isIphone15Plus && !micQueryPorts.includes('usbc')) micQueryPorts.push('usbc');
      if (isIphoneLightning && !micQueryPorts.includes('lightning')) micQueryPorts.push('lightning');
      const nonDeviceQTokens = isIphoneQuery
        ? qTokens.filter(tok => !/^(?:iphone|14|15|16|17|18|19|13|12|11|10|x|xr|xs|se|8|7|pro|max|plus|mini|cho|dung|cua|va|voi|tren)$/.test(tok))
        : qTokens;

      const extractSemVariantMic = (v, isMicProd, fallbackMic) => {
        const vt = normalizeVi(`${v.name || ''} ${Object.values(v.options || {}).join(' ')}`).replace(/\b(?:mic|microphone)\b/g, 'micro');
        const m = /\b(?:bo\s+)?([12])\s+micro\b|\bmicro\s+([12])\s+bo\b|\b([12])\s+bo\s+micro\b/.exec(vt);
        if (m) return Number(m[1] || m[2] || m[3]);
        if (isMicProd && v.sku) {
          const sm = /([12])m(?:$|[^a-z0-9])/i.exec(String(v.sku).trim());
          if (sm) return Number(sm[1]);
        }
        return fallbackMic;
      };
      const collectSemPorts = (seg, isAdapterSide) => {
        const out = [];
        if (/\busbc\b/.test(seg)) out.push('usbc');
        if (/\blightning\b/.test(seg)) out.push('lightning');
        if (/\bmicrousb\b/.test(seg)) out.push('microusb');
        if (/\busba\b/.test(seg) || (isAdapterSide && /\busb\b/.test(seg))) out.push('usba');
        if (/\b35mm\b/.test(seg)) out.push('35mm');
        return out;
      };

      const scoredProducts = (catalog || []).map(p => {
        const isAdapter = /\b(?:dau[\s-]*chuyen|adapter|bo[\s-]*chuyen)\b/i.test(`${p.slug || ''} ${normalizeVi(p.name || '')}`);
        const isMic = p.category === 'audio' && !isAdapter;
        const variants = (p.variants || []).filter(v => v && v.active !== false);
        const variantConnText = normalizeVi(variants.map(v => `${v.name || ''} ${Object.values(v.options || {}).join(' ')}`).join(' '));
        const hay = `${p.name || ''} ${p.slug || ''} ${p.category || ''} ${p.descriptor || ''} ${p.cardSummary || ''} ${(CATEGORY_SEARCH_KEYWORDS[p.category] || []).join(' ')} ${variantConnText}`;
        const hayTokens = tokenizeMeaningful(hay);
        const isNonAudioClampDevice = (p.category === 'video' || p.category === 'accessory') && !isMic && !isAdapter;
        const baseLex = tokenOverlapScore(qTokens, hayTokens);
        const clampLex = (isIphoneQuery && isNonAudioClampDevice && nonDeviceQTokens.length > 0)
          ? tokenOverlapScore(nonDeviceQTokens, hayTokens)
          : 0;
        const lex = Math.max(baseLex, clampLex);
        const pVec = prodVecs.get(String(p.slug));
        const sem = (qVec && pVec) ? Math.max(0, cosineSimilarity(qVec, pVec)) : 0;
        let score = (sem >= 0.24) ? (lex * 0.55 + sem * 0.85) : lex;
        if (asksForMic && !hasExplicitNonAudio) {
          if (isMic) score += 0.25;
          else if (isAdapter) score -= 0.35;
        } else if (hasExplicitVideo && p.category === 'video') {
          score += 0.2;
        } else if (hasExplicitAccessory && p.category === 'accessory') {
          score += 0.2;
        }
        const anyExplicitMic = variants.some(v => extractSemVariantMic(v, isMic, null) !== null);
        let fallbackMic = null;
        if (isMic && !anyExplicitMic) {
          const pNorm = normalizeVi(`${p.name || ''} ${p.description || ''} ${p.cardSummary || ''} ${p.descriptor || ''}`).replace(/\b(?:mic|microphone)\b/g, 'micro');
          const has1 = /\b(?:bo\s+)?1\s+micro\b|\bmicro\s+1\s+bo\b/.test(pNorm);
          const has2 = /\b(?:bo\s+)?2\s+micro\b|\bmicro\s+2\s+bo\b/.test(pNorm);
          if (has2 && !has1) fallbackMic = 2;
          else if (has1 && !has2) fallbackMic = 1;
        }
        const variantMetas = variants.map(v => {
          const connOpts = Object.entries(v.options || {})
            .filter(([k]) => /\b(?:cong|chan|phan loai)\b/.test(normalizeVi(k)))
            .map(([, val]) => val);
          const vNormName = normalizeVi(v.name || '');
          const audioName = p.category === 'audio' && !/\b(?:sac|remote)\b/.test(vNormName) ? (v.name || '') : '';
          const connText = normalizeVi(`${audioName} ${connOpts.join(' ')}`)
            .replace(/\bmicro[\s-]*usb\b/g, 'microusb')
            .replace(/\b(?:usb|type)[\s-]*c\b/g, 'usbc')
            .replace(/\busb[\s-]*a\b/g, 'usba')
            .replace(/\b3[\s.]*5\s*mm\b/g, '35mm');
          const parts = connText ? connText.split(/\b(?:chuyen|adapter|sang)\b/) : [''];
          const nativePorts = isAdapter ? [] : collectSemPorts(parts[0], false);
          const adapterPorts = collectSemPorts(isAdapter ? connText : parts.slice(1).join(' '), true);
          return {
            nativePorts,
            adapterPorts,
            micCount: extractSemVariantMic(v, isMic, fallbackMic)
          };
        });
        const matchesHardOnSameVariant = (vMeta, requiredPortList, allowAdapterForPort = true) => {
          if (requiredMicCount !== null && vMeta.micCount !== requiredMicCount) return false;
          for (const port of requiredPortList) {
            const ok = vMeta.nativePorts.includes(port) || (allowAdapterForPort && vMeta.adapterPorts.includes(port));
            if (!ok) return false;
          }
          return true;
        };
        if (isIphoneQuery && asksForMic && !hasExplicitNonAudio && !isMic) {
          score = 0;
        } else if (isIphoneQuery && !asksForMic && hasExplicitNonAudio && isMic) {
          // Explicit gimbal/tripod iPhone query should not rank unrelated mics above clamp devices.
          score = 0;
        } else if (isIphoneQuery && isMic) {
          const matchedVars = variantMetas.filter(m => {
            if (!isIphone15Plus && !isIphoneLightning) {
              if (!m.nativePorts.includes('lightning') && !m.nativePorts.includes('usbc') && !m.adapterPorts.includes('lightning')) return false;
            }
            return matchesHardOnSameVariant(m, micQueryPorts, !isIphone15Plus);
          });
          if (!matchedVars.length) {
            score = 0;
          } else {
            const hasNativeL = matchedVars.some(m => m.nativePorts.includes('lightning'));
            const hasAdapterL = matchedVars.some(m => m.adapterPorts.includes('lightning'));
            const hasNativeC = matchedVars.some(m => m.nativePorts.includes('usbc'));
            if (isIphone15Plus) score = hasNativeC ? Math.max(score, 0.9) : 0;
            else if (isIphoneLightning) score = hasNativeL ? Math.max(score, 0.95) : hasAdapterL ? Math.max(score, 0.65) : 0;
            else if (hasNativeL && hasNativeC) score = Math.max(score, 0.95);
            else if (hasNativeC || hasNativeL) score = Math.max(score, 0.75);
          }
        } else if (!isNonAudioClampDevice && (explicitQueryPorts.length > 0 || requiredMicCount !== null)) {
          const matchedVars = variantMetas.filter(m => matchesHardOnSameVariant(m, explicitQueryPorts, true));
          if (!matchedVars.length) score = 0;
        } else if (isNonAudioClampDevice && !hasExplicitNonAudio && (explicitQueryPorts.length > 0 || requiredMicCount !== null)) {
          // Pure connector/mic-count queries (e.g. "USB-C", "bộ 2 micro") must not leak clamp devices via charging port.
          const matchedVars = variantMetas.filter(m => matchesHardOnSameVariant(m, explicitQueryPorts, true));
          if (!matchedVars.length) score = 0;
        }
        return { p, lex, sem, score };
      }).filter(x => x.score >= 0.20 && (x.lex >= 0.20 || x.sem >= 0.28 || x.score >= 0.65))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ p, sem, score }) => ({
          name: p.name,
          slug: p.slug,
          desc: p.cardSummary || p.descriptor || '',
          price: p.variants?.[0]?.priceVnd || p.priceVnd || 0,
          imageUrl: p.imageUrl || '',
          category: p.category || '',
          inStock: p.variants?.some(v => (v.stockQuantity ?? v.stock ?? 0) > 0) ?? true,
          score: Number(score.toFixed(4)),
          semanticScore: Number(sem.toFixed(4))
        }));

      const scoredArticles = newsRows.map(n => {
        const lex = tokenOverlapScore(qTokens, tokenizeMeaningful(`${n.title || ''} ${n.excerpt || ''}`));
        const nVec = newsVecs.get(String(n.slug));
        const sem = (qVec && nVec) ? Math.max(0, cosineSimilarity(qVec, nVec)) : 0;
        const score = (sem >= 0.28) ? (lex * 0.50 + sem * 0.85) : lex;
        return { n, lex, sem, score };
      }).filter(x => x.lex >= 0.28 || x.sem >= 0.34)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)
        .map(({ n, sem, score }) => ({
          slug: n.slug,
          url: `/tin-tuc/${encodeURIComponent(n.slug)}`,
          title: n.title,
          excerpt: String(n.excerpt || '').slice(0, 140),
          score: Number(score.toFixed(4)),
          semanticScore: Number(sem.toFixed(4))
        }));

      const payload = {
        query: rawQ,
        semantic: Boolean(qVec),
        products: scoredProducts,
        articles: scoredArticles
      };
      if (semanticSearchCache.size >= 256) {
        const firstKey = semanticSearchCache.keys().next().value;
        if (firstKey !== undefined) semanticSearchCache.delete(firstKey);
      }
      semanticSearchCache.set(cacheKey, { value: payload, expiresAt: Date.now() + 60000 });
      res.setHeader('Cache-Control', 'public, max-age=30');
      res.json(payload);
    } catch (err) {
      next(err);
    }
  });

  router.get("/stock/:sku", async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const sku = String(req.params.sku || '').trim();
      if (!sku) return res.status(400).json({ error: "Thiếu mã SKU." });
      const now = Date.now();
      const lastStockTime = stockTimestampMap.get(sku) || 0;
      if (stockMap.has(sku) && (now - lastStockTime < STOCK_MAP_TTL_MS)) {
        const stock = stockMap.get(sku);
        return res.json({ sku, stock, inStock: stock > 0 });
      }
      if (typeof pool?.query === 'function') {
        const result = await pool.query(
          `SELECT v.id, v.sku, v.stock_quantity AS "stockQuantity"
           FROM product_variants v
           JOIN products p ON p.id = v.product_id
           WHERE (v.sku = $1 OR v.id::text = $1)
             AND v.active = true AND p.active = true AND p.deleted_at IS NULL
           LIMIT 1`,
          [sku]
        );
        const row = result.rows[0];
        if (row) {
          const stock = Math.max(0, Number(row.stockQuantity) || 0);
          seedStock(row.sku, stock);
          seedStock(row.id, stock);
          stockTimestampMap.set(row.sku, now);
          stockTimestampMap.set(row.id, now);
          return res.json({ sku: row.sku, stock, inStock: stock > 0 });
        }
      }
      res.json({ sku, stock: 0, inStock: false, found: false });
    } catch (err) {
      next(err);
    }
  });

  router.post("/checkout", (req, res) => {
    const { qty } = req.body || {};
    if (qty !== undefined && !isValidOrderQuantity(qty)) {
      return res.status(400).json({ error: "Số lượng sản phẩm phải là số nguyên từ 1 đến 99." });
    }
    res.status(410).json({
      error: "Endpoint đặt hàng cũ đã ngừng hoạt động để bảo vệ tồn kho. Vui lòng sử dụng POST /api/orders."
    });
  });

  router.get("/settings/public", async (req, res, next) => {
    try {
      const { settings, shippingCarriers } = await resolvePublicSettingsSnapshot();
      const gaMeasurementId = settings.ga_measurement_id !== undefined
        ? (typeof settings.ga_measurement_id === "string" ? settings.ga_measurement_id.trim() : "")
        : (config?.GA_MEASUREMENT_ID || "").trim();
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.setHeader('Cloudflare-CDN-Cache-Control', 'public, max-age=5, stale-while-revalidate=15');
      res.json({
        ...(shippingChoices ? { shippingCarriers: shippingCarriers || [] } : {}),
        shippingNote: settings.shipping_note || "",
        shippingRates: settings.shipping_rates || {},
        paymentMethods: (req.paymentChannels?.methods || ["cod"]).filter(method => activeChannelIds.includes(method)),
        ...(req.paymentChannels?.bankTransfer ? { bankTransfer: req.paymentChannels.bankTransfer } : {}),
        ...(req.paymentChannels?.cod ? { cod: req.paymentChannels.cod } : {}),
        ...(req.paymentChannels?.momo ? { momo: req.paymentChannels.momo } : {}),
        ordersEnabled: req.ordersEnabled,
        gaMeasurementId
      });
    } catch (err) {
      next(err);
    }
  });

  const signOptionalGuestTrackingToken = (orderNumber) => {
    const { signGuestTrackingToken } = require("./shipping-management");
    const secret = String(config?.SESSION_SECRET || process.env.SESSION_SECRET || "").trim();
    const isProd = config?.NODE_ENV === "production" || process.env.NODE_ENV === "production";
    if (!secret && !isProd) return "";
    return signGuestTrackingToken(config, orderNumber);
  };

  router.get("/payments/vnpay/return", (req, res) => {
    if (!req.vnpayCallbackConfig) return res.sendStatus(404);
    const { valid, parameters } = verifyVnpayQuery(req.query, req.vnpayCallbackConfig.hashSecret);
    if (!valid || parameters.vnp_TmnCode !== req.vnpayCallbackConfig.tmnCode) {
      return res.redirect("/ket-qua-thanh-toan?result=invalid");
    }
    const successful = parameters.vnp_ResponseCode === "00" && parameters.vnp_TransactionStatus === "00";
    const vnpOrder = parameters.vnp_TxnRef || "";
    const token = vnpOrder ? signOptionalGuestTrackingToken(vnpOrder) : "";
    const query = new URLSearchParams({
      result: successful ? "processing" : "failed",
      provider: "vnpay",
      order: vnpOrder,
      code: parameters.vnp_ResponseCode || "",
      ...(token ? { token } : {})
    });
    res.redirect(`/ket-qua-thanh-toan?${query}`);
  });

  router.get("/payments/vnpay/ipn", async (req, res, next) => {
    if (!req.vnpayCallbackConfig) return res.status(404).json({ RspCode: "99", Message: "Provider unavailable" });
    try {
      const { valid, parameters } = verifyVnpayQuery(req.query, req.vnpayCallbackConfig.hashSecret);
      if (!valid || parameters.vnp_TmnCode !== req.vnpayCallbackConfig.tmnCode) {
        return res.json({ RspCode: "97", Message: "Invalid signature" });
      }
      // VNPAY 2.1 IPN callbacks omit the checkout-only vnp_Command parameter.
      if (parameters.vnp_Command !== undefined && parameters.vnp_Command !== "pay") {
        return res.json({ RspCode: "99", Message: "Unsupported command" });
      }

      const result = await withTransaction(pool, async (client) => {
        const attemptResult = await client.query(
          `SELECT p.id, p.amount_vnd AS "amountVnd", p.status AS "attemptStatus",
            o.id AS "orderId", o.status AS "orderStatus", o.total_vnd AS "totalVnd", o.payment_status AS "paymentStatus",
            o.return_completed_at AS "returnCompletedAt"
           FROM payment_attempts p JOIN orders o ON o.id = p.order_id
           WHERE p.transaction_ref = $1 AND p.provider = 'vnpay'
           FOR UPDATE OF p, o`,
          [parameters.vnp_TxnRef]
        );
        const attempt = attemptResult.rows[0];
        if (!attempt) return { code: "01", message: "Order not found" };
        const amount = Number(parameters.vnp_Amount);
        if (!Number.isSafeInteger(amount) || amount !== attempt.amountVnd * 100 || attempt.totalVnd !== attempt.amountVnd) {
          return { code: "04", message: "Invalid amount" };
        }
        if (attempt.attemptStatus === "paid" || attempt.paymentStatus === "paid") {
          return { code: "02", message: "Order already confirmed" };
        }
        if (attempt.returnCompletedAt) {
          return { code: "02", message: "Order already returned" };
        }

        const successful = parameters.vnp_ResponseCode === "00" && parameters.vnp_TransactionStatus === "00";
        await client.query(
          `UPDATE payment_attempts SET status=$2, provider_transaction_id=$3, response_code=$4, updated_at=now()
           WHERE id=$1`,
          [attempt.id, successful ? "paid" : "failed", parameters.vnp_TransactionNo || null, parameters.vnp_ResponseCode || null]
        );
        if (successful) {
          const ledger = finance || require("./finance-api");
          await ledger.recordFullOrderPayment(client, {
            order: { id: attempt.orderId, order_number: parameters.vnp_TxnRef, payment_method: "vnpay", total_vnd: attempt.totalVnd },
            actor: { username: "vnpay", source: "payment_gateway" }
          });
          await client.query("UPDATE orders SET payment_status='paid', status=CASE WHEN status IN ('pending','confirmed') THEN 'processing' ELSE status END, confirmed_at=CASE WHEN status IN ('pending','confirmed','processing','shipped','completed') THEN COALESCE(confirmed_at, now()) ELSE confirmed_at END, updated_at=now() WHERE id=$1", [attempt.orderId]);
          if (attempt.orderStatus === "cancelled") {
            await client.query(
              "INSERT INTO order_reviews (order_id, reason) VALUES ($1, 'late_payment_on_cancelled_order') ON CONFLICT (order_id) DO UPDATE SET reason = 'late_payment_on_cancelled_order', resolved_at = NULL, updated_at = now()",
              [attempt.orderId]
            );
          } else {
            try {
              await client.query(
                "UPDATE order_reviews SET resolved_at = COALESCE(resolved_at, now()), resolution = COALESCE(NULLIF(resolution, ''), 'Tự động xác nhận qua giao dịch thanh toán VNPAY'), updated_at = now() WHERE order_id = $1 AND resolved_at IS NULL",
                [attempt.orderId]
              );
            } catch (_) {}
            await client.query("SAVEPOINT sp_vnpay_ipn_email");
            try {
              await client.query(
                "INSERT INTO order_email_outbox(order_id, kind) VALUES ($1, 'payment_confirmed') ON CONFLICT (order_id, kind) DO NOTHING",
                [attempt.orderId]
              );
              await client.query("RELEASE SAVEPOINT sp_vnpay_ipn_email");
            } catch (_) {
              await client.query("ROLLBACK TO SAVEPOINT sp_vnpay_ipn_email").catch(() => {});
            }
          }
        }
        await audit(client, { actor: { username: "vnpay", source: "payment_gateway" }, action: "payment.vnpay.callback", entityType: "order", entityId: attempt.orderId, metadata: { successful, amountVnd: attempt.amountVnd, responseCode: parameters.vnp_ResponseCode || null } });
        if(req.paymentChannels?.versions)await require('./payment-channels').recordGatewayEvidence(client,'vnpay',req.paymentChannels.versions.vnpay,{enabled:req.paymentChannels.methods.includes('vnpay')});
        return { code: "00", message: "Confirm Success", orderId: attempt.orderId, orderNumber: parameters.vnp_TxnRef, successful, orderStatus: attempt.orderStatus };
      });
      if (result.code === "00" && result.successful) {
        try { invalidateTags(['orders', ...(result.orderId ? [`order:${result.orderId}`] : [])]); } catch (_) {}
        try { require("./realtime-sse").publishAdminEvent("order:update", { orderId: result.orderId, orderNumber: result.orderNumber, paymentStatus: "paid", provider: "vnpay" }); } catch (_) {}
        if (result.orderStatus !== "cancelled") {
          try { require("./order-email").nudgeOrderEmailWorker(); } catch (_) {}
        }
        try {
          require("./admin-notifications").notifyAdminPushBackground(pool, config, {
            requiredPermissions: ["orders.read"],
            title: "Đã nhận thanh toán · " + result.orderNumber,
            body: "Đơn " + result.orderNumber + " đã thanh toán thành công qua VNPAY.",
            target: "orders",
            tag: "order-paid-" + result.orderNumber,
            url: "/gaeru_ceo#orders"
          });
        } catch (_) {}
      }
      res.json({ RspCode: result.code, Message: result.message });
    } catch (error) {
      next(error);
    }
  });

  router.get("/payments/order-status", async (req, res, next) => {
    try {
      const orderNumber = require("./payment-channels").extractOrderNumber(req.query.order);
      if (!orderNumber) return res.status(400).json({ error: "Thiếu mã đơn hàng." });

      const { verifyGuestTrackingToken } = require("./shipping-management");
      const guestToken = String(req.query?.token || req.headers["x-tracking-token"] || req.headers["x-order-token"] || "").trim();
      const hasValidToken = guestToken ? verifyGuestTrackingToken(config, orderNumber, guestToken) : false;
      let adminPrincipal = req.session?.admin
        ? await require("./staff-access").resolveAdminSession(req, pool, config)
        : null;
      if (adminPrincipal && config && require("./security-hardening").required(config)) {
        const needsEnrollment = await require("./security-hardening").enrollment(config, req, adminPrincipal);
        if (needsEnrollment || req.session?.adminMfaVerified !== true) {
          adminPrincipal = null;
        }
      }
      const isAuthorizedAdmin = Boolean(
        adminPrincipal &&
        (adminPrincipal.role === "owner" ||
         adminPrincipal.source === "bootstrap" ||
         (Array.isArray(adminPrincipal.permissions) && adminPrincipal.permissions.includes("orders.read")))
      );
      const isPlacedOrderSession = Array.isArray(req.session?.placedOrders) && req.session.placedOrders.includes(orderNumber);
      const sessionCustomerId = req.session?.customer?.id || null;

      // GAERU-FIND-P06-001: Reject unauthenticated requests before DB existence lookup to prevent 401 vs 404 order oracle
      if (!hasValidToken && !isAuthorizedAdmin && !isPlacedOrderSession && !sessionCustomerId) {
        return res.status(401).json({ error: "Yêu cầu mã xác thực đơn hàng hoặc phiên đăng nhập hợp lệ." });
      }

      const row = (await pool.query(
        `SELECT id, order_number AS "orderNumber", customer_id AS "customerId", status, payment_method AS "paymentMethod",
          payment_status AS "paymentStatus", total_vnd AS "totalVnd",
          shipping_fee_vnd AS "shippingFeeVnd", subtotal_vnd AS "subtotalVnd",
          updated_at AS "updatedAt"
         FROM orders WHERE order_number = $1`,
        [orderNumber]
      )).rows[0];

      const isSessionOwner = Boolean(
        (sessionCustomerId && row && row.customerId === sessionCustomerId) ||
        isPlacedOrderSession ||
        isAuthorizedAdmin
      );

      if (!hasValidToken && !isSessionOwner) {
        return res.status(401).json({ error: "Yêu cầu mã xác thực đơn hàng hoặc phiên đăng nhập hợp lệ." });
      }
      if (!row) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });

      const items = (await pool.query(
        `SELECT sku, product_name AS "name", variant_name AS "variantName",
          quantity, unit_price_vnd AS "priceVnd", line_total_vnd AS "totalVnd"
         FROM order_items WHERE order_id = $1 ORDER BY id`,
        [row.id]
      )).rows;
      const { id, customerId, ...orderData } = row;
      orderData.items = items;
      res.json({ order: orderData });
    } catch (error) {
      next(error);
    }
  });

  router.get("/payments/:provider/return", async (req,res,next)=>{
    const provider=String(req.params.provider||'');if(!['momo','zalopay'].includes(provider))return next();
    const channelConfig=req.paymentChannels?.callbackConfigs?.[provider]||req.paymentChannels?.configs?.[provider];
    if(!channelConfig)return res.sendStatus(404);
    const verified=require('./payment-return').verifyGatewayReturn(provider,req.query,channelConfig);
    const candidate=verified.valid?verified.orderNumber:(req.query.orderId||req.query.apptransid||req.query.app_trans_id||req.query.order||'');
    const order=typeof candidate==='string'&&candidate.length<=120?require('./payment-channels').extractOrderNumber(candidate):'';
    if(!verified.valid&&req.query&&Object.keys(req.query).length>0){
      try{
        const log=req.log||require('./lib/logger').createLogger();
        log.warn('payment.return.rejected',{
          provider,
          reason:verified.reason||'invalid',
          orderRef:/^[A-Za-z0-9._-]{1,64}$/.test(order)?order:null,
          queryKeys:Object.keys(req.query).slice(0,20)
        });
      }catch(_){}
    }
    // Browser-controlled navigation is display only. IPN/query is authoritative.
    const pToken = verified.valid && verified.orderNumber ? signOptionalGuestTrackingToken(verified.orderNumber) : "";
    const query=new URLSearchParams({
      result:verified.valid?(verified.successful||verified.pending?'processing':'failed'):'pending',
      provider,
      order,
      code:verified.valid?verified.responseCode||'':'',
      ...(pToken ? { token: pToken } : {})
    });
    res.redirect('/ket-qua-thanh-toan?'+query);
  });

  const handleGatewayIpn=async(req,res,next)=>{
    const provider=String(req.params.provider||'');if(!['momo','zalopay','bank_transfer'].includes(provider))return next();
    try{
      const channelConfig=req.paymentChannels?.callbackConfigs?.[provider]||req.paymentChannels?.configs?.[provider];
      if(!channelConfig)return res.status(404).json({code:'99',message:'Provider unavailable'});
      // Official wallet notifications are server POST JSON, never query aliases.
      if(req.method!=='POST')return res.status(405).end();
      const verified=require('./payment-channels').verifyGatewayPayload(provider,req.body||{},channelConfig,{headers:req.headers,rawBody:req.rawBody});
      if(!verified.valid){
        try{
          const bodyObj=req.body&&typeof req.body==='object'&&!Array.isArray(req.body)?req.body:{};
          const rawOrder=typeof bodyObj.orderId==='string'?bodyObj.orderId.trim():'';
          const safeOrderRef=/^[A-Za-z0-9._-]{1,64}$/.test(rawOrder)?rawOrder:null;
          const rawCode=bodyObj.resultCode;
          const safeResultCode=(typeof rawCode==='number'&&Number.isInteger(rawCode))||(typeof rawCode==='string'&&/^-?\d{1,10}$/.test(rawCode))?String(rawCode):null;
          const log=req.log||require('./lib/logger').createLogger();
          log.warn('payment.ipn.rejected',{
            provider,
            reason:verified.reason||'invalid',
            orderRef:safeOrderRef,
            resultCode:safeResultCode,
            hasSignature:Boolean(bodyObj.signature||bodyObj.mac||req.headers?.['x-signature']),
            bodyKeys:Object.keys(bodyObj).slice(0,20)
          });
        }catch(_){}
        return res.status(400).json({code:'97',return_code:-1,resultCode:97,message:'Invalid callback',reason:verified.reason});
      }
      if(provider==='bank_transfer'){
        const rawTxns=verified.matchedTransactions?.length?verified.matchedTransactions:[verified];
        const txns=[...rawTxns].sort((a,b)=>String(a?.orderNumber||'').localeCompare(String(b?.orderNumber||'')));
        const results=await withTransaction(pool,async client=>{
          const items=[];
          for(const item of txns){
            const outcome=await require('./payment-channels').reconcilePrepaidOrder(client,{provider:'bank_transfer',orderNumber:item.orderNumber,amountVnd:item.amountVnd,successful:item.successful,providerTransactionId:item.providerTransactionId,responseCode:item.responseCode,finance,audit});
            if(outcome.matched&&req.paymentChannels?.versions)await require('./payment-channels').recordGatewayEvidence(client,'bank_transfer',req.paymentChannels.versions.bank_transfer,{enabled:req.paymentChannels.methods.includes('bank_transfer')});
            items.push(outcome);
          }
          return items;
        });
        const matchedItems=results.filter(r=>r.matched);
        for (const m of matchedItems) {
          if (m.code === '00' && m.successful) {
            try { invalidateTags(['orders', ...(m.orderId ? [`order:${m.orderId}`] : [])]); } catch (_) {}
            try { require('./realtime-sse').publishAdminEvent('order:update', { orderId: m.orderId, orderNumber: m.orderNumber, paymentStatus: m.paymentStatus, status: m.orderStatus, provider: 'bank_transfer' }); } catch (_) {}
            if (!m.alreadyConfirmed) {
              try { require('./order-email').nudgeOrderEmailWorker(); } catch (_) {}
              try {
                require('./admin-notifications').notifyAdminPushBackground(pool, config, {
                  requiredPermissions: ['orders.read'],
                  title: 'Đã nhận thanh toán · ' + m.orderNumber,
                  body: 'Đơn ' + m.orderNumber + ' đã thanh toán thành công qua Chuyển khoản ngân hàng.',
                  target: 'orders',
                  tag: 'order-paid-' + m.orderNumber,
                  url: '/gaeru_ceo#orders'
                });
              } catch (_) {}
            }
          }
        }
        const primary=matchedItems[0]||results[0]||{code:'01',matched:false,message:'Order not found'};
        return res.json({error:matchedItems.length?0:1,success:matchedItems.length>0,code:primary.code,message:primary.message,orderNumber:primary.orderNumber||verified.orderNumber,matchedCount:matchedItems.length,results});
      }
      const outcome=await withTransaction(pool,async client=>{
        const row=(await client.query('SELECT provider_request_id FROM payment_attempts WHERE (transaction_ref=$1 OR replace(transaction_ref,\'-\',\'\')=replace($1,\'-\',\'\')) AND provider=$2',[verified.orderNumber,provider])).rows[0];
        if(!row){
          if(verified.successful||verified.pending){
            await audit(client,{
              actor:{username:provider,source:'payment_gateway'},
              action:`payment.${provider}.unmatched_callback`,
              entityType:'payment_callback',
              entityId:verified.orderNumber,
              metadata:{
                orderNumber:verified.orderNumber,
                requestId:verified.requestId||verified.providerOrderId||null,
                providerTransactionId:verified.providerTransactionId||null,
                amountVnd:verified.amountVnd,
                responseCode:verified.responseCode||null,
                successful:Boolean(verified.successful),
                pending:Boolean(verified.pending)
              }
            });
          }
          return {code:'01',matched:false,message:'Order not found'};
        }
        if(row.provider_request_id&&row.provider_request_id!==(provider==='momo'?verified.requestId:verified.providerOrderId)){
          if(verified.successful||verified.pending){
            await audit(client,{
              actor:{username:provider,source:'payment_gateway'},
              action:`payment.${provider}.mismatched_callback`,
              entityType:'payment_callback',
              entityId:verified.orderNumber,
              metadata:{
                orderNumber:verified.orderNumber,
                expectedRequestId:row.provider_request_id,
                receivedRequestId:provider==='momo'?verified.requestId:verified.providerOrderId,
                providerTransactionId:verified.providerTransactionId||null,
                amountVnd:verified.amountVnd,
                responseCode:verified.responseCode||null,
                successful:Boolean(verified.successful)
              }
            });
          }
          return {code:'97',matched:false,message:'Provider request mismatch'};
        }
        const outcome=await require('./payment-channels').reconcilePrepaidOrder(client,{provider,orderNumber:verified.orderNumber,amountVnd:verified.amountVnd,successful:verified.successful,pending:verified.pending,providerTransactionId:verified.providerTransactionId,responseCode:verified.responseCode,providerMeta:verified.providerMeta||null,finance,audit});
        if(outcome.matched&&req.paymentChannels?.versions)await require('./payment-channels').recordGatewayEvidence(client,provider,req.paymentChannels.versions[provider],{enabled:req.paymentChannels.methods.includes(provider)});
        return outcome;
      });
      if (!outcome.matched && verified.successful) {
        try {
          require('./realtime-sse').publishAdminEvent('payment:alert', {
            provider,
            code: outcome.code,
            orderNumber: verified.orderNumber,
            amountVnd: verified.amountVnd,
            providerTransactionId: verified.providerTransactionId || null
          });
        } catch (_) {}
        try {
          require('./admin-notifications').notifyAdminPushBackground(pool, config, {
            requiredPermissions: ['orders.read'],
            title: 'Cảnh báo đối soát ' + (provider === 'momo' ? 'MoMo' : provider.toUpperCase()),
            body: 'Nhận IPN hợp lệ cho mã ' + verified.orderNumber + ' nhưng chưa khớp đơn hệ thống. Cần đối chiếu ngay.',
            target: 'orders',
            tag: 'payment-alert-' + verified.orderNumber,
            url: '/gaeru_ceo#orders'
          });
        } catch (_) {}
      }
      if (outcome.code === '00' && outcome.successful) {
        try { invalidateTags(['orders', ...(outcome.orderId ? [`order:${outcome.orderId}`] : [])]); } catch (_) {}
        try { require('./realtime-sse').publishAdminEvent('order:update', { orderId: outcome.orderId, orderNumber: outcome.orderNumber, paymentStatus: outcome.paymentStatus, status: outcome.orderStatus, provider }); } catch (_) {}
        if (!outcome.alreadyConfirmed) {
          try { require('./order-email').nudgeOrderEmailWorker(); } catch (_) {}
          try {
            require('./admin-notifications').notifyAdminPushBackground(pool, config, {
              requiredPermissions: ['orders.read'],
              title: 'Đã nhận thanh toán · ' + outcome.orderNumber,
              body: 'Đơn ' + outcome.orderNumber + ' đã thanh toán thành công qua ' + (provider === 'momo' ? 'MoMo' : provider === 'zalopay' ? 'ZaloPay' : provider.toUpperCase()) + '.',
              target: 'orders',
              tag: 'order-paid-' + outcome.orderNumber,
              url: '/gaeru_ceo#orders'
            });
          } catch (_) {}
        }
      }
      if(provider==='zalopay')return res.json({return_code:outcome.code==='00'||outcome.code==='02'?1:0,return_message:outcome.message,orderStatus:outcome.orderStatus,paymentStatus:outcome.paymentStatus});
      if(provider==='momo')return outcome.matched?res.status(204).end():res.status(409).json({resultCode:Number(outcome.code)||99,message:outcome.message});
      return res.json({code:outcome.code,message:outcome.message});
    }catch(error){next(error);}
  };
  router.get('/payments/:provider/ipn',handleGatewayIpn);
  router.post('/payments/:provider/ipn',handleGatewayIpn);
  router.post('/payments/bank_transfer/webhook',(req,res,next)=>{req.params.provider='bank_transfer';return handleGatewayIpn(req,res,next);});

  function vietnamYyyyMmDd(timeMs = Date.now()) {
    return new Date(timeMs + 7 * 60 * 60 * 1000).toISOString().slice(0, 10).replaceAll("-", "");
  }

  function validateFinalTotalForPayment(paymentMethod, finalTotal, channels) {
    if (!Number.isSafeInteger(finalTotal) || finalTotal < 0 || finalTotal > 2_000_000_000) {
      throw Object.assign(new Error("Tổng giá trị đơn hàng vượt giới hạn cho phép."), { status: 400 });
    }
    if (paymentMethod !== "cod" && finalTotal < 1000) {
      throw Object.assign(
        new Error("Tổng thanh toán trực tuyến sau ưu đãi cần đạt tối thiểu 1.000 ₫ theo quy định cổng ngân hàng. Vui lòng chọn COD hoặc giảm số Xu sử dụng."),
        { status: 400 }
      );
    }
    if (paymentMethod === "cod" && channels?.cod?.maxAmountVnd && finalTotal > channels.cod.maxAmountVnd) {
      throw Object.assign(
        new Error(`Đơn hàng vượt hạn mức thu hộ COD (${new Intl.NumberFormat("vi-VN").format(channels.cod.maxAmountVnd)} ₫). Vui lòng chọn phương thức thanh toán trước.`),
        { status: 400 }
      );
    }
    if (paymentMethod === "momo" && finalTotal > 50_000_000) {
      throw Object.assign(new Error("MoMo chỉ hỗ trợ tối đa 50.000.000 ₫ cho mỗi giao dịch."), { status: 400 });
    }
  }

  // releaseCheckoutIntent & releaseExpiredCheckoutIntents defined at module scope above.

  async function prepareCartAndDiscounts(client, { parsedData, sortedEntries, sessionCustomerId, paymentChannelsObj, lockVoucher }) {
    let activeCustomerId = null;
    if (sessionCustomerId) {
      const activeCust = (await client.query(
        "SELECT id FROM customers WHERE id = $1 AND active = true AND deleted_at IS NULL FOR UPDATE",
        [sessionCustomerId]
      )).rows[0];
      activeCustomerId = activeCust?.id || null;
    }

    let prepared = [];
    for (const [variantId, quantity] of sortedEntries) {
      if (!isValidOrderQuantity(quantity)) {
        throw Object.assign(new Error("Số lượng sản phẩm phải là số nguyên từ 1 đến 99."), { status: 400 });
      }
      const result = await client.query(
        `SELECT v.id, v.sku, v.name AS "variantName", v.options, v.price_vnd AS "priceVnd",
          v.stock_quantity AS "stockQuantity", p.name AS "productName"
         FROM product_variants v JOIN products p ON p.id = v.product_id
         WHERE v.id = $1 AND v.active = true AND p.active = true AND p.deleted_at IS NULL
         FOR UPDATE OF v`,
        [variantId]
      );
      const variant = result.rows[0];
      if (!variant) {
        throw Object.assign(new Error("Một phiên bản trong giỏ hàng không còn được bán."), { status: 409 });
      }
      const { resolveVariantDisplayName } = require("./lib/variant-label");
      variant.variantName = resolveVariantDisplayName({ name: variant.variantName, options: variant.options });
      if (variant.stockQuantity < quantity) {
        throw Object.assign(
          new Error(`${variant.productName} (${variant.variantName}) hiện chỉ còn ${variant.stockQuantity} sản phẩm.`),
          { status: 409 }
        );
      }
      prepared.push({ ...variant, quantity });
    }

    prepared = await require("./product-promotions").applyPromotions(client, prepared);
    for (const item of prepared) {
      const orig = (parsedData.items || []).find((i) => i.variantId === item.id);
      if (orig?.expectedPriceVnd !== undefined && orig.expectedPriceVnd !== item.priceVnd) {
        throw Object.assign(
          new Error(`Giá sản phẩm "${item.productName} (${item.variantName})" đã thay đổi từ ${new Intl.NumberFormat('vi-VN').format(orig.expectedPriceVnd)} ₫ thành ${new Intl.NumberFormat('vi-VN').format(item.priceVnd)} ₫. Vui lòng tải lại giỏ hàng để cập nhật.`),
          { status: 409, code: 'PRICE_CHANGED', variantId: item.id, oldPriceVnd: orig.expectedPriceVnd, newPriceVnd: item.priceVnd }
        );
      }
    }
    const subtotal = prepared.reduce((sum, item) => sum + item.priceVnd * item.quantity, 0);
    if (!Number.isSafeInteger(subtotal) || subtotal > 2_000_000_000) {
      throw Object.assign(new Error("Tổng giá trị đơn hàng vượt giới hạn cho phép."), { status: 400 });
    }
    if (parsedData.expectedSubtotalVnd !== undefined && parsedData.expectedSubtotalVnd !== subtotal) {
      throw Object.assign(
        new Error("Giá hoặc chương trình đã thay đổi. Tải lại trang để xác nhận giá mới trước khi đặt hàng."),
        {
          status: 409,
          code: "PRICE_CHANGED",
          pricing: {
            previous: { subtotalVnd: parsedData.expectedSubtotalVnd, totalVnd: parsedData.expectedTotalVnd },
            current: { subtotalVnd: subtotal }
          }
        }
      );
    }

    const shippingResult = await client.query(
      "SELECT setting_value FROM store_settings WHERE setting_key = 'shipping_rates' FOR SHARE"
    );
    const shippingRates = shippingResult.rows[0]?.setting_value || {};
    const computedShippingFee = require("../checkout-flow").shippingFee(shippingRates, parsedData.customer.city);
    if (computedShippingFee === undefined) {
      throw Object.assign(
        new Error("Tỉnh/thành phố giao hàng hiện chưa được hỗ trợ hoặc chưa có phí vận chuyển."),
        { status: 409 }
      );
    }
    const shippingFee = computedShippingFee;
    const shippingSelection = shippingChoices
      ? await require("./shipping-choice").validateSelection(client, parsedData.shippingCarrierId)
      : null;
    if (parsedData.expectedShippingFeeVnd !== undefined && parsedData.expectedShippingFeeVnd !== shippingFee) {
      throw Object.assign(
        new Error("Phí vận chuyển đã thay đổi. Tải lại trang trước khi đặt hàng."),
        {
          status: 409,
          code: "PRICE_CHANGED",
          pricing: {
            previous: { shippingFeeVnd: parsedData.expectedShippingFeeVnd, totalVnd: parsedData.expectedTotalVnd },
            current: { subtotalVnd: subtotal, shippingFeeVnd: shippingFee }
          }
        }
      );
    }

    // Sequential discount waterfall (GAERU-006): Combo -> Voucher -> GAERU Xu (capped at remaining payable product subtotal)
    const bundleCalc = await require("./product-bundles").calculateCartBundleDiscount(client, prepared);
    const bundleDiscountVnd = Math.min(subtotal, Math.max(0, bundleCalc.bundleDiscountVnd || 0));
    const remainingAfterBundle = Math.max(0, subtotal - bundleDiscountVnd);

    const rawPromotion = parsedData.voucherCode
      ? await require("./marketing").eligible(client, parsedData.voucherCode, activeCustomerId, subtotal, lockVoucher)
      : null;
    const voucherDiscountVnd = rawPromotion ? Math.min(rawPromotion.discountVnd, remainingAfterBundle) : 0;
    if (rawPromotion && voucherDiscountVnd < 1) {
      throw Object.assign(new Error("Đơn hàng đã được giảm tối đa từ combo; không thể áp dụng thêm voucher."), { status: 409 });
    }
    const promotion = rawPromotion ? { ...rawPromotion, discountVnd: voucherDiscountVnd } : null;
    const remainingProductSubtotal = Math.max(0, remainingAfterBundle - voucherDiscountVnd);

    const requestedPoints = parsedData.loyaltyPointsToRedeem || 0;
    let effectivePointsToRedeem = 0;
    if (requestedPoints > 0) {
      if (!activeCustomerId) {
        throw Object.assign(new Error("Khách hàng cần đăng nhập để sử dụng GAERU Xu."), { status: 401 });
      }
      const maxByRatio = Math.max(0, Math.floor(subtotal * 0.5));
      if (requestedPoints > maxByRatio) {
        throw Object.assign(
          new Error(`Số Xu sử dụng vượt quá giới hạn cho phép (${new Intl.NumberFormat("vi-VN").format(maxByRatio)} Xu cho đơn này).`),
          { status: 409 }
        );
      }
      effectivePointsToRedeem = Math.min(requestedPoints, maxByRatio, remainingProductSubtotal);
      if (effectivePointsToRedeem > 0) {
        const { getOrCreateLoyalty } = require("./loyalty-api");
        const loyalty = await getOrCreateLoyalty(client, activeCustomerId);
        if (loyalty.pointsBalance < effectivePointsToRedeem) {
          throw Object.assign(
            new Error(`Số dư GAERU Xu không đủ (Hiện có: ${loyalty.pointsBalance} Xu, yêu cầu: ${effectivePointsToRedeem} Xu).`),
            { status: 409 }
          );
        }
      }
    }

    const totalDiscountVnd = bundleDiscountVnd + voucherDiscountVnd + effectivePointsToRedeem;
    const finalTotal = subtotal + shippingFee - totalDiscountVnd;

    // CHECKOUT-PRICE-01: Reject before holding stock/Xu/voucher or calling payment gateways
    // if server-recalculated discounts or final payable total differ from what the customer confirmed.
    const bundleMismatch = parsedData.expectedBundleDiscountVnd !== undefined && parsedData.expectedBundleDiscountVnd !== bundleDiscountVnd;
    const voucherMismatch = parsedData.expectedVoucherDiscountVnd !== undefined && parsedData.expectedVoucherDiscountVnd !== voucherDiscountVnd;
    const loyaltyMismatch = parsedData.expectedLoyaltyDiscountVnd !== undefined && parsedData.expectedLoyaltyDiscountVnd !== effectivePointsToRedeem;
    const totalMismatch = parsedData.expectedTotalVnd !== undefined && parsedData.expectedTotalVnd !== finalTotal;
    if (bundleMismatch || voucherMismatch || loyaltyMismatch || totalMismatch) {
      const fmtVnd = (n) => `${new Intl.NumberFormat("vi-VN").format(Number(n) || 0)} ₫`;
      const message = parsedData.expectedTotalVnd !== undefined && parsedData.expectedTotalVnd !== finalTotal
        ? `Ưu đãi hoặc tổng thanh toán đã thay đổi từ ${fmtVnd(parsedData.expectedTotalVnd)} thành ${fmtVnd(finalTotal)}. Vui lòng kiểm tra lại và xác nhận trước khi đặt hàng.`
        : `Chi tiết ưu đãi đơn hàng đã thay đổi (tổng thanh toán hiện tại: ${fmtVnd(finalTotal)}). Vui lòng kiểm tra lại và xác nhận trước khi đặt hàng.`;
      throw Object.assign(new Error(message), {
        status: 409,
        code: "PRICE_CHANGED",
        pricing: {
          previous: {
            ...(parsedData.expectedSubtotalVnd !== undefined ? { subtotalVnd: parsedData.expectedSubtotalVnd } : {}),
            ...(parsedData.expectedShippingFeeVnd !== undefined ? { shippingFeeVnd: parsedData.expectedShippingFeeVnd } : {}),
            ...(parsedData.expectedBundleDiscountVnd !== undefined ? { bundleDiscountVnd: parsedData.expectedBundleDiscountVnd } : {}),
            ...(parsedData.expectedVoucherDiscountVnd !== undefined ? { voucherDiscountVnd: parsedData.expectedVoucherDiscountVnd } : {}),
            ...(parsedData.expectedLoyaltyDiscountVnd !== undefined ? { loyaltyDiscountVnd: parsedData.expectedLoyaltyDiscountVnd } : {}),
            ...(parsedData.expectedTotalVnd !== undefined ? { totalVnd: parsedData.expectedTotalVnd } : {})
          },
          current: {
            subtotalVnd: subtotal,
            shippingFeeVnd: shippingFee,
            bundleDiscountVnd,
            voucherDiscountVnd,
            loyaltyDiscountVnd: effectivePointsToRedeem,
            totalDiscountVnd,
            totalVnd: finalTotal
          }
        }
      });
    }

    validateFinalTotalForPayment(parsedData.paymentMethod, finalTotal, paymentChannelsObj);

    return {
      activeCustomerId,
      prepared,
      subtotal,
      shippingFee,
      shippingSelection,
      bundleDiscountVnd,
      promotion,
      voucherDiscountVnd,
      remainingProductSubtotal,
      effectivePointsToRedeem,
      totalDiscountVnd,
      finalTotal
    };
  }

  const attemptReviewMessage = "Chưa xác minh được lượt đặt trước. Vui lòng tải lại trang, tra cứu đơn hoặc liên hệ GAERU trước khi gửi lại.";
  function checkoutAttemptRoute(handler) {
    return async (req, res, next) => {
      res.set("Cache-Control", "no-store");
      const key = req.get("X-Idempotency-Key");
      const owner = attemptOwner(req);
      if (!owner || req.get("X-Checkout-Customer") !== (req.session?.customer?.id || "guest")) {
        return res.status(409).json({ error: "Phiên đặt hàng đã thay đổi. Vui lòng tải lại trang." });
      }
      if (!checkoutAttemptKey.test(key || "")) return res.status(400).json({ error: "Mã lần đặt hàng không hợp lệ." });
      try {
        const result = await withTransaction(pool, async client => {
          await lockCheckoutAttempt(client, owner, key);
          return handler(client, owner, key);
        });
        res.json(result);
      } catch (error) { next(error); }
    };
  }

  router.post("/orders/checkout-attempt/open", attemptLimit, requireCsrf, checkoutAttemptRoute(openCheckoutAttempt));
  router.post("/orders/checkout-attempt/close", attemptLimit, requireCsrf, checkoutAttemptRoute(closeCheckoutAttempt));

  router.get("/orders/checkout-attempt", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const key = req.get("X-Idempotency-Key");
    const owner = attemptOwner(req);
    if (!checkoutAttemptKey.test(key || "")) return res.status(400).json({ error: "Mã lần đặt hàng không hợp lệ." });
    if (!owner) return res.json({ status: "needs_review" });
    try {
      res.json(attemptReceipt(await readCheckoutAttempt(pool, owner, key)));
    } catch (error) { next(error); }
  });

  router.post("/orders", (req, res, next) => {
    if (!req.ordersEnabled) {
      return res.status(503).json({ error: "GAERU đang tạm dừng tiếp nhận đơn hàng trực tuyến." });
    }
    next();
  }, orderLimit, requireCsrf, async (req, res, next) => {
    const expectedCustomer=req.get("X-Checkout-Customer");
    if(expectedCustomer!==undefined && expectedCustomer!==(req.session?.customer?.id || "guest")){
      return res.status(409).json({error:"Phiên đặt hàng đã thay đổi. Vui lòng tải lại trang trước khi tiếp tục.", orderNotCreated: true});
    }
    let idempotencyClaimed = false;
    let scopeKey = null;
    let idempotencyKey = null;
    let idempotencyRequestHash = null;
    let idempotencyClaimToken = null;
    let trackedAttemptOwner = null;
    let providerDispatched = false;
    let providerDeclined = false;
    try {
      if (Array.isArray(req.body?.items) && req.body.items.some((item) => !isValidOrderQuantity(item?.quantity))) {
        return res.status(400).json({ error: "Số lượng sản phẩm phải là số nguyên từ 1 đến 99." });
      }
      const parsed = orderSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Thông tin đặt hàng chưa hợp lệ.", details: parsed.error.issues });
      }

      if (parsed.data.isTest === true) {
        return res.status(403).json({
          code: "TEST_ORDER_DISABLED",
          error: "Hệ thống không còn hỗ trợ tạo đơn hàng TEST. Vui lòng kiểm thử trên môi trường staging hoặc cơ sở dữ liệu kiểm thử riêng."
        });
      }

      if (req.paymentChannels && !req.paymentChannels.methods.includes(parsed.data.paymentMethod)) {
        return res.status(503).json({ error: "Phương thức thanh toán đã chọn hiện chưa khả dụng." });
      }
      if (!req.paymentChannels && ["bank_transfer", "momo"].includes(parsed.data.paymentMethod)) {
        return res.status(503).json({ error: "Kênh thanh toán chưa được cấu hình trên máy chủ." });
      }
      const buildShippingQuoteSnapshot = (calcObj) => ({
        routeCity: parsed.data.customer.city,
        routeAddress: parsed.data.customer.address,
        carrierId: calcObj.shippingSelection?.id || null,
        carrierFeeVnd: null,
        subsidyVnd: 0,
        customerFeeVnd: calcObj.shippingFee,
        quoteVersion: "flat-rates-v1",
        quotedAt: new Date().toISOString()
      });
      const persistOrderOperationalMeta = async (client, orderId, calcObj) => {
        const snapshot = buildShippingQuoteSnapshot(calcObj);
        await client.query("SAVEPOINT sp_order_ops_meta");
        try {
          await client.query(
            `UPDATE orders
             SET carrier_shipping_fee_vnd = $2,
                 shipping_subsidy_vnd = $3,
                 shipping_quote_snapshot = $4::jsonb
             WHERE id = $1`,
            [orderId, snapshot.carrierFeeVnd, snapshot.subsidyVnd, JSON.stringify(snapshot)]
          );
          await client.query("RELEASE SAVEPOINT sp_order_ops_meta");
        } catch (metaErr) {
          await client.query("ROLLBACK TO SAVEPOINT sp_order_ops_meta");
          if (metaErr?.code !== "42703") throw metaErr;
        }
      };

      const uniqueItems = new Map();
      for (const item of parsed.data.items) {
        if (!isValidOrderQuantity(item.quantity)) {
          return res.status(400).json({ error: "Số lượng sản phẩm phải là số nguyên từ 1 đến 99." });
        }
        uniqueItems.set(item.variantId, (uniqueItems.get(item.variantId) || 0) + item.quantity);
      }
      const sortedEntries = [...uniqueItems.entries()].sort(([a], [b]) => a.localeCompare(b));
      if (sortedEntries.some(([, quantity]) => !isValidOrderQuantity(quantity))) {
        return res.status(400).json({ error: "Mỗi phiên bản chỉ được đặt tối đa 99 sản phẩm." });
      }

      // GAERU-009: X-Idempotency-Key deduplication scoped to actor/session + cart payload hash
      const headerIdemKey = req.get("X-Idempotency-Key");
      const rawIdemKey = headerIdemKey !== undefined ? headerIdemKey : parsed.data.idempotencyKey;
      if (rawIdemKey !== undefined) {
        const trimmedKey = typeof rawIdemKey === "string" ? rawIdemKey.trim() : "";
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(trimmedKey)) {
          return res.status(400).json({ error: "X-Idempotency-Key không hợp lệ (1-128 ký tự ASCII an toàn)." });
        }
        idempotencyKey = trimmedKey;
        if (checkoutAttemptKey.test(idempotencyKey)) {
          trackedAttemptOwner = attemptOwner(req);
          if (!trackedAttemptOwner) return res.status(409).json({ error: attemptReviewMessage, code: "ORDER_ATTEMPT_REVIEW" });
        }
        scopeKey = req.session?.customer?.id
          ? `customer:${req.session.customer.id}`
          : `session:${req.sessionID || "guest"}:${parsed.data.customer.email}`;
        const requestHash = createHash("sha256").update(JSON.stringify({
          customer: parsed.data.customer,
          ...(parsed.data.cartSource ? {cartSource:parsed.data.cartSource} : {}),
          paymentMethod: parsed.data.paymentMethod,
          shippingCarrierId: parsed.data.shippingCarrierId || null,
          voucherCode: parsed.data.voucherCode || null,
          loyaltyPointsToRedeem: parsed.data.loyaltyPointsToRedeem || 0,
          items: sortedEntries
        })).digest("hex");
        idempotencyRequestHash = requestHash;
        idempotencyClaimToken = randomUUID();

        const claimOutcome = await withTransaction(pool, async (client) => {
          if (trackedAttemptOwner) {
            await lockCheckoutAttempt(client, trackedAttemptOwner, idempotencyKey);
            const attempt = await readCheckoutAttempt(client, trackedAttemptOwner, idempotencyKey);
            if (attempt.state === "claimed") return { existing: { requestHash: attempt.requestHash } };
            if (attempt.state !== "issued") return { attempt };
          }
          const ins = await client.query(
            `INSERT INTO order_idempotency_keys (scope_key, idempotency_key, request_hash, claim_token, status)
             VALUES ($1, $2, $3, $4, 'in_progress')
             ON CONFLICT (scope_key, idempotency_key) DO UPDATE
               SET request_hash = EXCLUDED.request_hash,
                   claim_token = EXCLUDED.claim_token,
                   status = 'in_progress',
                   order_id = NULL,
                   response_status = NULL,
                   response_body = NULL,
                   created_at = now(),
                   updated_at = now(),
                   expires_at = now() + interval '24 hours'
               WHERE order_idempotency_keys.expires_at <= now()
             RETURNING status`,
            [scopeKey, idempotencyKey, requestHash, idempotencyClaimToken]
          );
          if (ins.rowCount > 0) return { claimed: true };
          const existing = (await client.query(
            `SELECT request_hash AS "requestHash", status, response_status AS "responseStatus", response_body AS "responseBody"
             FROM order_idempotency_keys WHERE scope_key = $1 AND idempotency_key = $2 AND expires_at > now()`,
            [scopeKey, idempotencyKey]
          )).rows[0];
          return { claimed: false, existing };
        });

        if (claimOutcome.attempt) {
          const attempt = claimOutcome.attempt;
          if (attempt.state === "abandoned") {
            return res.status(409).json({ error: "Lượt đặt hàng đã được đóng. Vui lòng bắt đầu lượt mới.",
              code: "ORDER_ATTEMPT_ABANDONED", orderNotCreated: true });
          }
          if (attempt.state === "needs_review") {
            return res.status(409).json({ error: attemptReviewMessage, code: "ORDER_ATTEMPT_REVIEW" });
          }
          if (attempt.requestHash !== requestHash) {
            return res.status(409).json({ error: "Mã lượt đã được sử dụng cho nội dung đơn hàng khác." });
          }
          if (attempt.state === "completed") {
            if (attempt.live && attempt.responseBody) return res.status(attempt.responseStatus || 201).json(attempt.responseBody);
            return res.json(attemptReceipt(attempt));
          }
        }
        if (!claimOutcome.claimed) {
          let existing = claimOutcome.existing;
          if (existing && existing.requestHash !== requestHash) {
            return res.status(409).json({ error: "X-Idempotency-Key đã được sử dụng cho một nội dung đơn hàng khác." });
          }
          if (existing?.status === "completed" && existing.responseBody) {
            return res.status(existing.responseStatus || 201).json(existing.responseBody);
          }
          // Concurrent duplicate request while first request is in flight: wait with capped backoff
          const deadline = Date.now() + 31_000;
          let pollDelayMs = 40;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, Math.min(pollDelayMs, Math.max(10, deadline - Date.now()))));
            pollDelayMs = Math.min(250, Math.round(pollDelayMs * 1.5));
            if (trackedAttemptOwner) {
              const current = await readCheckoutAttempt(pool, trackedAttemptOwner, idempotencyKey);
              if (current.requestHash === requestHash && current.state === "claimed") continue;
              if (current.requestHash === requestHash && current.state === "completed") {
                if (current.live && current.responseBody) return res.status(current.responseStatus || 201).json(current.responseBody);
                return res.json(attemptReceipt(current));
              }
              return res.status(409).json({ error: attemptReviewMessage, code: "ORDER_ATTEMPT_REVIEW" });
            }
            const polled = (await pool.query(
              `SELECT request_hash AS "requestHash", status, response_status AS "responseStatus", response_body AS "responseBody"
               FROM order_idempotency_keys WHERE scope_key = $1 AND idempotency_key = $2`,
              [scopeKey, idempotencyKey]
            )).rows[0];
            if (!polled) {
              return res.status(409).json({ error: "Yêu cầu đặt hàng đồng thời trước đó không thành công. Vui lòng thử lại." });
            }
            if (polled.requestHash !== requestHash) {
              return res.status(409).json({ error: "X-Idempotency-Key đã được thay thế bởi một nội dung đơn hàng khác." });
            }
            if (polled.status === "completed" && polled.responseBody) {
              return res.status(polled.responseStatus || 201).json(polled.responseBody);
            }
          }
          return res.status(409).json({ error: "Yêu cầu đặt hàng với cùng X-Idempotency-Key đang được xử lý.",
            ...(trackedAttemptOwner ? { code: "ORDER_ATTEMPT_IN_PROGRESS" } : {}) });
        }
        idempotencyClaimed = true;
      }

      const checkoutResponse = (result) => {
        if (!result.trackingToken && result.order?.orderNumber) {
          const signedToken = signOptionalGuestTrackingToken(result.order.orderNumber);
          if (signedToken) result.trackingToken = signedToken;
        }
        return {
          order: result.order,
          paymentUrl: result.paymentUrl,
          ...(result.trackingToken ? { trackingToken: result.trackingToken } : {}),
          ...(result.bankTransfer ? { bankTransfer: result.bankTransfer } : {}),
          message: parsed.data.paymentMethod === "cod"
            ? "Đã tiếp nhận đơn hàng COD. GAERU sẽ xác nhận đơn và thu tiền khi giao hàng."
            : parsed.data.paymentMethod === "bank_transfer"
              ? "Đã tiếp nhận đơn chuyển khoản. Sau khi giao dịch được xác nhận khớp số tiền và mã đơn, đơn hàng sẽ tự động chuyển sang trạng thái Chờ gửi hàng."
              : `Đã tạo phiên thanh toán ${parsed.data.paymentMethod.toUpperCase()}. Sau khi thanh toán thành công, đơn hàng sẽ tự động duyệt sang trạng thái Chờ gửi hàng.`
        };
      };
      async function completeCheckout(client, result) {
        if (idempotencyClaimed && scopeKey && idempotencyKey) {
          const completedClaim = await client.query(
            `UPDATE order_idempotency_keys
             SET status = 'completed', order_id = $3, response_status = 201, response_body = $4::jsonb, updated_at = now()
             WHERE scope_key = $1 AND idempotency_key = $2 AND status = 'in_progress' AND request_hash = $5 AND claim_token = $6
             RETURNING order_id`,
            [scopeKey, idempotencyKey, result.order.id, JSON.stringify(checkoutResponse(result)), idempotencyRequestHash, idempotencyClaimToken]
          );
          if (completedClaim.rowCount !== 1) throw Object.assign(Error('Yêu cầu đặt hàng đã thay đổi hoặc hết hạn. Vui lòng kiểm tra đơn trước khi thử lại.'), { status: 409, ambiguousOrderState: true });
        }
        return result;
      }

      let order;
      if (parsed.data.paymentMethod === "momo") {
        // GAERU-010: 3-Phase Non-Blocking Gateway Checkout
        await releaseExpiredCheckoutIntents(pool);

        // Phase 1: Validate, temporarily hold stock with TTL, and COMMIT immediately (releasing all row locks!)
        const phase1 = await withTransaction(pool, async (client) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["gaeru:payment-config:" + parsed.data.paymentMethod]);
          if (getPaymentChannels) req.paymentChannels = await getPaymentChannels(client);
          if (!req.paymentChannels?.methods.includes(parsed.data.paymentMethod)) {
            throw Object.assign(new Error("Kênh thanh toán vừa ngừng khả dụng."), { status: 409 });
          }
          const channelConfig = req.paymentChannels?.configs?.[parsed.data.paymentMethod];
          if (!channelConfig) {
            throw Object.assign(new Error("Kênh thanh toán vừa ngừng khả dụng. Vui lòng chọn phương thức khác."), { status: 409 });
          }

          const calc = await prepareCartAndDiscounts(client, {
            parsedData: parsed.data,
            sortedEntries,
            sessionCustomerId: req.session?.customer?.id,
            paymentChannelsObj: req.paymentChannels,
            lockVoucher: true
          });

          const intentNow = Date.now();
          if (calc.finalTotal < 1000 || calc.finalTotal > 50000000) {
            throw Object.assign(new Error('MoMo hỗ trợ thanh toán từ 1.000 ₫ đến 50.000.000 ₫. Vui lòng chọn phương thức khác.'), { status: 400 });
          }
          const orderNumber = `GR-${vietnamYyyyMmDd(intentNow)}-${require("node:crypto").randomBytes(5).toString("hex").toUpperCase()}`;
          const providerRequestId = orderNumber;

          let heldLoyaltyPoints = 0;
          let heldLoyaltyExpiresAt = null;
          if (calc.activeCustomerId && calc.effectivePointsToRedeem > 0) {
            const curLoy = (await client.query(
              "SELECT points_balance, expires_at FROM customer_loyalty WHERE customer_id = $1 FOR UPDATE",
              [calc.activeCustomerId]
            )).rows[0];
            const { getPendingRefundLockedEarnPoints } = require("./loyalty-api");
            const refundLocked = await getPendingRefundLockedEarnPoints(client, calc.activeCustomerId);
            const spendablePts = Math.max(0, Number(curLoy?.points_balance || 0) - refundLocked);
            if (!curLoy || spendablePts < calc.effectivePointsToRedeem) {
              throw Object.assign(new Error(
                refundLocked > 0
                  ? `Số dư GAERU Xu khả dụng không đủ (${spendablePts} Xu khả dụng, ${refundLocked} Xu đang tạm khóa chờ đối soát hoàn tiền MoMo).`
                  : "Số dư GAERU Xu vừa thay đổi. Vui lòng thử lại."
              ), { status: 409 });
            }
            heldLoyaltyPoints = calc.effectivePointsToRedeem;
            heldLoyaltyExpiresAt = curLoy.expires_at || null;
            await client.query(
              "UPDATE customer_loyalty SET points_balance = points_balance - $2, updated_at = now() WHERE customer_id = $1",
              [calc.activeCustomerId, heldLoyaltyPoints]
            );
          }

          let intentIns;
          await client.query("SAVEPOINT sp_ins_intent_holds");
          try {
            intentIns = await client.query(
              `INSERT INTO checkout_payment_intents (order_number, provider, provider_request_id, amount_vnd, status, expires_at, customer_id, held_voucher_id, held_loyalty_points, held_loyalty_expires_at)
               VALUES ($1, $2, $3, $4, 'pending_provider', now() + interval '15 minutes', $5, $6, $7, $8)
               RETURNING id`,
              [orderNumber, parsed.data.paymentMethod, providerRequestId, calc.finalTotal, calc.activeCustomerId || null, calc.promotion?.voucher?.id || null, heldLoyaltyPoints, heldLoyaltyExpiresAt]
            );
            await client.query("RELEASE SAVEPOINT sp_ins_intent_holds");
          } catch (insColErr) {
            await client.query("ROLLBACK TO SAVEPOINT sp_ins_intent_holds");
            if (insColErr?.code !== "42703") throw insColErr;
            if (heldLoyaltyPoints > 0 && calc.activeCustomerId) {
              await client.query(
                "UPDATE customer_loyalty SET points_balance = points_balance + $2, updated_at = now() WHERE customer_id = $1",
                [calc.activeCustomerId, heldLoyaltyPoints]
              );
              heldLoyaltyPoints = 0;
            }
            intentIns = await client.query(
              `INSERT INTO checkout_payment_intents (order_number, provider, provider_request_id, amount_vnd, status, expires_at)
               VALUES ($1, $2, $3, $4, 'pending_provider', now() + interval '15 minutes')
               RETURNING id`,
              [orderNumber, parsed.data.paymentMethod, providerRequestId, calc.finalTotal]
            );
          }
          const intentId = intentIns.rows[0].id;
          if (trackedAttemptOwner) {
            const linked = await client.query(`UPDATE checkout_attempt_ledger SET payment_intent_id=$3
              WHERE owner_key=$1 AND attempt_key=$2 AND state='claimed' AND request_hash=$4`,
            [trackedAttemptOwner.key, idempotencyKey, intentId, idempotencyRequestHash]);
            if (linked.rowCount !== 1) throw Error("Checkout payment attempt lost ownership");
          }
          const holds = [];

          for (const item of calc.prepared) {
            if (inventory) {
              const balancesRes = await client.query(
                `SELECT s.warehouse_id AS "warehouseId", s.quantity, w.active, w.code
                 FROM warehouse_stock s
                 JOIN warehouses w ON w.id = s.warehouse_id
                 WHERE s.variant_id = $1
                 ORDER BY s.warehouse_id
                 FOR UPDATE OF s`,
                [item.id]
              );
              const balances = balancesRes.rows;
              const sumBalances = balances.reduce((s, r) => s + r.quantity, 0);
              if (sumBalances !== item.stockQuantity) {
                throw Object.assign(new Error("Tồn kho tổng chưa khớp các kho. Cần đối soát trước khi thay đổi."), { status: 409 });
              }
              const activeBalances = balances.filter((r) => r.active).sort((a, b) => Number(b.code === "MAIN") - Number(a.code === "MAIN"));
              const activeAvailable = activeBalances.reduce((s, r) => s + r.quantity, 0);
              if (activeAvailable < item.quantity) {
                throw Object.assign(new Error("Tồn kho khả dụng không đủ để đặt hàng."), { status: 409 });
              }
              let remaining = item.quantity;
              for (const b of activeBalances) {
                const amount = Math.min(remaining, b.quantity);
                if (amount > 0) {
                  const after = b.quantity - amount;
                  await client.query(
                    "UPDATE warehouse_stock SET quantity = $3, updated_at = now() WHERE warehouse_id = $1 AND variant_id = $2",
                    [b.warehouseId, item.id, after]
                  );
                  await client.query(
                    `INSERT INTO checkout_stock_holds (intent_id, variant_id, warehouse_id, quantity)
                     VALUES ($1, $2, $3, $4)`,
                    [intentId, item.id, b.warehouseId, amount]
                  );
                  // COM-06: Record inventory_movements chronologically in Phase 1 at exact stock deduction time
                  await client.query(
                    `INSERT INTO inventory_movements (event_key, warehouse_id, variant_id, sku, product_name, variant_name,
                      movement_type, delta, quantity_before, quantity_after, reference_type, reference_id, reason, actor_id, actor_username)
                     VALUES ($1, $2, $3, $4, $5, $6, 'sale_reservation', $7, $8, $9, 'checkout_intent', $10, $11, NULL, 'customer')`,
                    [
                      `hold:${intentId}:${item.id}:${b.warehouseId}`,
                      b.warehouseId,
                      item.id,
                      item.sku,
                      item.productName,
                      item.variantName,
                      -amount,
                      b.quantity,
                      after,
                      String(intentId),
                      `Giữ tồn khả dụng cho phiên thanh toán ${orderNumber}`
                    ]
                  );
                  holds.push({
                    variantId: item.id,
                    warehouseId: b.warehouseId,
                    quantity: amount,
                    before: b.quantity,
                    after,
                    sku: item.sku,
                    productName: item.productName,
                    variantName: item.variantName
                  });
                  remaining -= amount;
                }
                if (!remaining) break;
              }
              await client.query(
                "UPDATE product_variants SET stock_quantity = $2, updated_at = now() WHERE id = $1",
                [item.id, item.stockQuantity - item.quantity]
              );
            } else {
              await client.query(
                `INSERT INTO checkout_stock_holds (intent_id, variant_id, warehouse_id, quantity)
                 VALUES ($1, $2, NULL, $3)`,
                [intentId, item.id, item.quantity]
              );
              await client.query(
                "UPDATE product_variants SET stock_quantity = stock_quantity - $2, updated_at = now() WHERE id = $1",
                [item.id, item.quantity]
              );
              holds.push({
                variantId: item.id,
                warehouseId: null,
                quantity: item.quantity
              });
            }
          }

          return {
            intentId,
            intentNow,
            orderNumber,
            providerRequestId,
            channelConfig,
            channelVersion: req.paymentChannels.versions?.[parsed.data.paymentMethod],
            holds,
            heldLoyaltyPoints,
            ...calc
          };
        });

        // Phase 2: External provider HTTP call WITHOUT holding any PostgreSQL connection or row lock!
        providerDispatched = true;
        let gateway;
        try {
          const momoOrderExtras = parsed.data.paymentMethod === "momo" ? {
            orderExpireTime: 15,
            storeName: "GAERU",
            items: phase1.prepared.map((item) => ({
              id: item.sku || String(item.id),
              name: item.variantName ? `${item.productName} - ${item.variantName}` : item.productName,
              manufacturer: "GAERU",
              price: item.priceVnd,
              quantity: item.quantity,
              totalPrice: item.priceVnd * item.quantity
            })),
            deliveryInfo: {
              deliveryAddress: [parsed.data.customer.address, parsed.data.customer.city].filter(Boolean).join(", "),
              deliveryFee: String(phase1.shippingFee),
              quantity: String(phase1.prepared.reduce((sum, item) => sum + item.quantity, 0))
            },
            userInfo: {
              name: parsed.data.customer.name,
              phoneNumber: parsed.data.customer.phone,
              email: parsed.data.customer.email
            }
          } : {};
          gateway = await require("./payment-provider-clients").createGatewayPayment(
            parsed.data.paymentMethod,
            phase1.channelConfig,
            {
              amountVnd: phase1.finalTotal,
              txnRef: phase1.orderNumber,
              requestId: phase1.providerRequestId,
              now: phase1.intentNow,
              baseUrl: publicBaseUrl,
              fetcher: paymentFetcher,
              ...momoOrderExtras
            }
          );
          // REM-054: Persist live gateway reference onto checkout_payment_intents BEFORE Phase 3A commit
          if (gateway?.requestId || gateway?.providerTransactionId) {
            await pool.query(
              `UPDATE checkout_payment_intents
               SET provider_request_id = COALESCE($2, provider_request_id), updated_at = now()
               WHERE id = $1 AND status = 'pending_provider'`,
              [phase1.intentId, gateway.requestId || gateway.providerTransactionId]
            ).catch(() => {});
          }
        } catch (gatewayErr) {
          const intentStatus = gatewayErr?.ambiguous ? "ambiguous" : "released";
          const gatewayAuditMeta = (gatewayErr?.ambiguous || gatewayErr?.code === "PAYMENT_PROVIDER_REJECTED") ? {
            stage: "phase2_create",
            code: gatewayErr?.code || null,
            ...(Number.isInteger(gatewayErr?.gatewayResultCode) ? { gatewayResultCode: gatewayErr.gatewayResultCode } : {}),
            ...(Number.isInteger(gatewayErr?.upstreamStatus) ? { upstreamStatus: gatewayErr.upstreamStatus } : {})
          } : null;
          const released = await releaseCheckoutIntent(
            pool,
            phase1.intentId,
            intentStatus,
            gatewayAuditMeta
          ).then(() => true, () => false);
          providerDeclined = Boolean(released && gatewayErr?.code === "PAYMENT_PROVIDER_REJECTED" && gatewayErr.ambiguous === false);
          throw gatewayErr;
        }

        // Phase 3A: Commit order, convert temporary holds to permanent order allocations & record payment attempt
        try {
          order = await withTransaction(pool, async (client) => {
            const lockedIntent = (await client.query(
              "SELECT id, status FROM checkout_payment_intents WHERE id = $1 FOR UPDATE",
              [phase1.intentId]
            )).rows[0];
            if (!lockedIntent || lockedIntent.status !== "pending_provider") {
              throw Object.assign(new Error("Phiên giữ hàng thanh toán đã hết hạn. Vui lòng đặt lại đơn hàng."), { status: 409 });
            }

            if (phase1.activeCustomerId) {
              await client.query("SELECT id FROM customers WHERE id = $1 FOR UPDATE", [phase1.activeCustomerId]);
            }

            let promotion = null;
            if (parsed.data.voucherCode) {
              const verifiedPromo = await require("./marketing").eligible(
                client,
                parsed.data.voucherCode,
                phase1.activeCustomerId,
                phase1.subtotal,
                true,
                phase1.intentId
              );
              const cappedVoucher = Math.min(verifiedPromo.discountVnd, Math.max(0, phase1.subtotal - phase1.bundleDiscountVnd));
              if (cappedVoucher !== phase1.voucherDiscountVnd) {
                throw Object.assign(new Error("Điều kiện ưu đãi voucher vừa thay đổi. Vui lòng thử lại."), { status: 409 });
              }
              promotion = { ...verifiedPromo, discountVnd: cappedVoucher };
            }

            const preEnrolledPhase3 = checkoutAccounts
              ? await require("./checkout-account").prepareCustomer(client, parsed.data.customer, phase1.activeCustomerId)
              : null;
            const inserted = await client.query(
              `INSERT INTO orders (order_number, customer_name, email, phone, address, city, note,
                payment_method, subtotal_vnd, shipping_fee_vnd, total_vnd, customer_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
               RETURNING id, order_number AS "orderNumber", subtotal_vnd AS "subtotalVnd",
                 shipping_fee_vnd AS "shippingFeeVnd", total_vnd AS "totalVnd",
                 status, payment_method AS "paymentMethod", created_at AS "createdAt"`,
              [phase1.orderNumber, parsed.data.customer.name, parsed.data.customer.email, parsed.data.customer.phone,
                parsed.data.customer.address, parsed.data.customer.city, parsed.data.customer.note,
                parsed.data.paymentMethod, phase1.subtotal, phase1.shippingFee, phase1.finalTotal,
                preEnrolledPhase3?.customerId || phase1.activeCustomerId || null]
            );
            const createdOrder = inserted.rows[0];
            await persistOrderOperationalMeta(client, createdOrder.id, phase1);

            if (phase1.shippingSelection) {
              await client.query(
                "INSERT INTO order_shipping_selection(order_id,carrier_id,carrier_name,fee_vnd,config_version) VALUES($1,$2,$3,$4,$5)",
                [createdOrder.id, phase1.shippingSelection.id, phase1.shippingSelection.name, phase1.shippingFee, phase1.shippingSelection.version]
              );
              createdOrder.shippingCarrierName = phase1.shippingSelection.name;
            }
            if (promotion) {
              await require("./marketing").redeem(client, promotion, phase1.activeCustomerId, createdOrder.id);
              createdOrder.discountVnd = promotion.discountVnd;
              createdOrder.voucherCode = promotion.voucher.code;
            }
            if (phase1.bundleDiscountVnd > 0) {
              await client.query("UPDATE orders SET discount_vnd=COALESCE(discount_vnd,0)+$2 WHERE id=$1", [createdOrder.id, phase1.bundleDiscountVnd]);
              createdOrder.discountVnd = (createdOrder.discountVnd || 0) + phase1.bundleDiscountVnd;
              createdOrder.bundleDiscountVnd = phase1.bundleDiscountVnd;
            }
            if (phase1.activeCustomerId) {
              if (phase1.effectivePointsToRedeem > 0) {
                const { redeemPoints } = require("./loyalty-api");
                const redemption = await redeemPoints(client, {
                  customerId: phase1.activeCustomerId,
                  orderId: createdOrder.id,
                  pointsToRedeem: phase1.effectivePointsToRedeem,
                  alreadyReservedPoints: phase1.heldLoyaltyPoints || 0,
                  orderTotalVnd: phase1.subtotal,
                  maxPayableVnd: phase1.remainingProductSubtotal,
                  reason: `Tiêu GAERU Xu cho đơn hàng #${createdOrder.orderNumber}`
                });
                if (redemption.discountVnd !== phase1.effectivePointsToRedeem) {
                  throw Object.assign(new Error("Số dư GAERU Xu vừa thay đổi. Vui lòng thử lại."), { status: 409 });
                }
                await client.query("UPDATE orders SET discount_vnd = COALESCE(discount_vnd, 0) + $2 WHERE id = $1", [createdOrder.id, redemption.discountVnd]);
                createdOrder.discountVnd = (createdOrder.discountVnd || 0) + redemption.discountVnd;
                createdOrder.loyaltyDiscountVnd = redemption.discountVnd;
              }
            }
            await tryMarkCartRecovered(client, {
              orderId: createdOrder.id,
              email: parsed.data.customer.email,
              customerId: phase1.activeCustomerId
            });
            if (checkoutAccounts) {
              await require("./checkout-account").enroll(client, createdOrder, parsed.data.customer, phase1.activeCustomerId, preEnrolledPhase3);
            }

            for (const item of phase1.prepared) {
              await client.query(
                `INSERT INTO order_items (order_id, variant_id, product_name, variant_name, sku,
                  unit_price_vnd, quantity, line_total_vnd, original_price_vnd, promotion_snapshot)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [createdOrder.id, item.id, item.productName, item.variantName, item.sku,
                  item.priceVnd, item.quantity, item.priceVnd * item.quantity, item.originalPriceVnd, item.promotion]
              );
            }

            if (inventory) {
              const { appendAudit } = require("./audit");
              for (const hold of phase1.holds) {
                await client.query(
                  "INSERT INTO order_stock_allocations (order_id, variant_id, warehouse_id, quantity) VALUES ($1, $2, $3, $4)",
                  [createdOrder.id, hold.variantId, hold.warehouseId, hold.quantity]
                );
              }
              for (const item of phase1.prepared) {
                await appendAudit(client, {
                  actor: { username: "customer", source: "customer" },
                  action: "inventory.reserve",
                  entityType: "order",
                  entityId: createdOrder.id,
                  metadata: { variantId: item.id, quantity: item.quantity, intentId: phase1.intentId }
                });
              }
            }

            await client.query("UPDATE checkout_stock_holds SET released_at = now() WHERE intent_id = $1 AND released_at IS NULL", [phase1.intentId]);
            await client.query("UPDATE checkout_payment_intents SET status = 'completed', order_id = $2, updated_at = now() WHERE id = $1", [phase1.intentId, createdOrder.id]);

            await client.query(
              `INSERT INTO payment_attempts (order_id, provider, transaction_ref, amount_vnd, provider_request_id, provider_transaction_id, expires_at)
               VALUES ($1, $2, $3, $4, $5, $6, now() + interval '15 minutes')`,
              [createdOrder.id, parsed.data.paymentMethod, createdOrder.orderNumber, createdOrder.totalVnd, gateway.requestId, gateway.providerTransactionId]
            );
            if (phase1.channelVersion !== undefined) {
              await require("./payment-channels").recordGatewayEvidence(client, parsed.data.paymentMethod, phase1.channelVersion, {
                method: "provider_order_create",
                scope: "api_credentials",
                enabled: true
              });
            }
            await consumeCustomerCart(client,phase1.activeCustomerId,phase1.prepared,parsed.data.cartSource);
            await audit(client, {
              actor: { username: "customer", source: "customer" },
              action: "order.create",
              entityType: "order",
              entityId: createdOrder.id,
              metadata: { orderNumber: createdOrder.orderNumber, totalVnd: createdOrder.totalVnd, paymentMethod: parsed.data.paymentMethod }
            });
            return completeCheckout(client, {
              order: {
                ...createdOrder,
                items: phase1.prepared.map(({ productName, variantName, sku, priceVnd, quantity }) => ({
                  productName,
                  variantName,
                  sku,
                  priceVnd,
                  quantity
                }))
              },
              paymentUrl: gateway.paymentUrl
            });
          });
        } catch (phase3Err) {
          await releaseCheckoutIntent(pool, phase1.intentId, "ambiguous", {
            stage: "phase3_commit",
            requestId: gateway?.requestId || null,
            providerTransactionId: gateway?.providerTransactionId || null,
            error: phase3Err?.message || null
          }).catch(() => {});
          throw phase3Err;
        }
      } else {
        // Local payment methods (COD and bank transfer): fast local transaction with sequential discounts (GAERU-006)
        order = await withTransaction(pool, async (client) => {
          const calc = await prepareCartAndDiscounts(client, {
            parsedData: parsed.data,
            sortedEntries,
            sessionCustomerId: req.session?.customer?.id,
            paymentChannelsObj: req.paymentChannels,
            lockVoucher: true
          });

          const orderNumber = `GR-${vietnamYyyyMmDd()}-${require("node:crypto").randomBytes(5).toString("hex").toUpperCase()}`;
          const preEnrolledLocal = checkoutAccounts
            ? await require("./checkout-account").prepareCustomer(client, parsed.data.customer, calc.activeCustomerId)
            : null;
          const inserted = await client.query(
            `INSERT INTO orders (order_number, customer_name, email, phone, address, city, note,
              payment_method, subtotal_vnd, shipping_fee_vnd, total_vnd, customer_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING id, order_number AS "orderNumber", subtotal_vnd AS "subtotalVnd",
               shipping_fee_vnd AS "shippingFeeVnd", total_vnd AS "totalVnd",
               status, payment_method AS "paymentMethod", created_at AS "createdAt"`,
            [orderNumber, parsed.data.customer.name, parsed.data.customer.email, parsed.data.customer.phone,
              parsed.data.customer.address, parsed.data.customer.city, parsed.data.customer.note,
              parsed.data.paymentMethod, calc.subtotal, calc.shippingFee, calc.finalTotal,
              preEnrolledLocal?.customerId || calc.activeCustomerId || null]
          );
          const createdOrder = inserted.rows[0];
          await persistOrderOperationalMeta(client, createdOrder.id, calc);

          if (calc.shippingSelection) {
            await client.query(
              "INSERT INTO order_shipping_selection(order_id,carrier_id,carrier_name,fee_vnd,config_version) VALUES($1,$2,$3,$4,$5)",
              [createdOrder.id, calc.shippingSelection.id, calc.shippingSelection.name, calc.shippingFee, calc.shippingSelection.version]
            );
            createdOrder.shippingCarrierName = calc.shippingSelection.name;
          }
          if (calc.promotion) {
            await require("./marketing").redeem(client, calc.promotion, calc.activeCustomerId, createdOrder.id);
            createdOrder.discountVnd = calc.promotion.discountVnd;
            createdOrder.voucherCode = calc.promotion.voucher.code;
          }
          if (calc.bundleDiscountVnd > 0) {
            await client.query("UPDATE orders SET discount_vnd=COALESCE(discount_vnd,0)+$2 WHERE id=$1", [createdOrder.id, calc.bundleDiscountVnd]);
            createdOrder.discountVnd = (createdOrder.discountVnd || 0) + calc.bundleDiscountVnd;
            createdOrder.bundleDiscountVnd = calc.bundleDiscountVnd;
          }
          await tryMarkCartRecovered(client, {
            orderId: createdOrder.id,
            email: parsed.data.customer.email,
            customerId: calc.activeCustomerId
          });
          if (calc.activeCustomerId) {
            if (calc.effectivePointsToRedeem > 0) {
              const { redeemPoints } = require("./loyalty-api");
              const redemption = await redeemPoints(client, {
                customerId: calc.activeCustomerId,
                orderId: createdOrder.id,
                pointsToRedeem: calc.effectivePointsToRedeem,
                orderTotalVnd: calc.subtotal,
                maxPayableVnd: calc.remainingProductSubtotal,
                reason: `Tiêu GAERU Xu cho đơn hàng #${createdOrder.orderNumber}`
              });
              if (redemption.discountVnd > 0) {
                await client.query("UPDATE orders SET discount_vnd = COALESCE(discount_vnd, 0) + $2 WHERE id = $1", [createdOrder.id, redemption.discountVnd]);
                createdOrder.discountVnd = (createdOrder.discountVnd || 0) + redemption.discountVnd;
                createdOrder.loyaltyDiscountVnd = redemption.discountVnd;
              }
            }
          }
          if (checkoutAccounts) {
            await require("./checkout-account").enroll(client, createdOrder, parsed.data.customer, calc.activeCustomerId, preEnrolledLocal);
          }

          for (const item of calc.prepared) {
            await client.query(
              `INSERT INTO order_items (order_id, variant_id, product_name, variant_name, sku,
                unit_price_vnd, quantity, line_total_vnd, original_price_vnd, promotion_snapshot)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [createdOrder.id, item.id, item.productName, item.variantName, item.sku,
                item.priceVnd, item.quantity, item.priceVnd * item.quantity, item.originalPriceVnd, item.promotion]
            );
            if (inventory) {
              await inventory.reserveStock(client, {
                variantId: item.id,
                quantity: item.quantity,
                orderId: createdOrder.id,
                actor: { username: "customer", source: "customer" }
              });
            } else {
              await client.query(
                "UPDATE product_variants SET stock_quantity = stock_quantity - $2, updated_at = now() WHERE id = $1",
                [item.id, item.quantity]
              );
            }
          }

          let bankTransfer = null;
          if (parsed.data.paymentMethod === "bank_transfer") {
            const channelConfig = req.paymentChannels?.configs?.bank_transfer;
            if (!channelConfig) {
              throw Object.assign(new Error("Chuyển khoản ngân hàng vừa ngừng khả dụng. Vui lòng chọn phương thức khác."), { status: 409 });
            }
            await client.query(
              `INSERT INTO payment_attempts (order_id, provider, transaction_ref, amount_vnd, expires_at)
               VALUES ($1, 'bank_transfer', $2, $3, now() + interval '24 hours')`,
              [createdOrder.id, createdOrder.orderNumber, createdOrder.totalVnd]
            );
            bankTransfer = require("./payment-channels").formatBankTransferInstructions(channelConfig, {
              orderNumber: createdOrder.orderNumber,
              amountVnd: createdOrder.totalVnd
            });
          }

          await consumeCustomerCart(client,calc.activeCustomerId,calc.prepared,parsed.data.cartSource);

          await audit(client, {
            actor: { username: "customer", source: "customer" },
            action: "order.create",
            entityType: "order",
            entityId: createdOrder.id,
            metadata: { orderNumber: createdOrder.orderNumber, totalVnd: createdOrder.totalVnd, paymentMethod: parsed.data.paymentMethod }
          });
          return completeCheckout(client, {
            order: {
              ...createdOrder,
              items: calc.prepared.map(({ productName, variantName, sku, priceVnd, quantity }) => ({
                productName,
                variantName,
                sku,
                priceVnd,
                quantity
              }))
            },
            paymentUrl: null,
            ...(bankTransfer ? { bankTransfer } : {})
          });
        });
      }

      const createdOrderId = order?.order?.id || order?.id;
      invalidateTags(['orders', ...(createdOrderId ? [`order:${createdOrderId}`] : []), 'stock']);
      try {
        const { publishAdminEvent } = require('./realtime-sse');
        publishAdminEvent('order:new', {
          orderId: order?.order?.id,
          orderNumber: order?.order?.orderNumber,
          totalVnd: order?.order?.totalVnd,
          customerName: order?.order?.customerName || parsed.data.customer.name
        });
        publishAdminEvent('notification:refresh', {});
      } catch (_) {}
      if (req.session) {
        req.session.placedOrders = Array.isArray(req.session.placedOrders)
          ? [...new Set([...req.session.placedOrders, order.order.orderNumber])]
          : [order.order.orderNumber];
      }
      const responsePayload = checkoutResponse(order);
      try {
        const o = order?.order || {};
        const totalText = Number.isFinite(Number(o.totalVnd))
          ? `${new Intl.NumberFormat('vi-VN').format(Number(o.totalVnd))} ₫`
          : '';
        require('./admin-notifications').notifyAdminPushBackground(pool, config || {}, {
          requiredPermissions: ['orders.read'],
          title: `🛒 Đơn hàng mới ${o.orderNumber || ''}`.trim(),
          body: [o.customerName, totalText].filter(Boolean).join(' · ') || 'Có đơn hàng mới cần xác nhận.',
          target: 'orders',
          tag: o.id ? `order:${o.id}` : 'gaeru-order-new'
        });
      } catch (_) {}

      res.status(201).json(responsePayload);
    } catch (error) {
      let definitelyNotCreated = Boolean(providerDeclined || (error.status && error.status < 500 && !error.ambiguousOrderState));
      if (idempotencyClaimed && scopeKey && idempotencyKey) {
        const released = await withTransaction(pool, async (client) => {
          if (trackedAttemptOwner) {
            await lockCheckoutAttempt(client, trackedAttemptOwner, idempotencyKey);
            if ((providerDispatched && !providerDeclined) || !definitelyNotCreated) {
              await client.query(`UPDATE checkout_attempt_ledger l SET state='needs_review'
                FROM order_idempotency_keys k WHERE l.owner_key=$1 AND l.attempt_key=$2 AND l.state='claimed'
                  AND k.scope_key=$3 AND k.idempotency_key=l.attempt_key AND k.claim_token=$4`,
              [trackedAttemptOwner.key, idempotencyKey, scopeKey, idempotencyClaimToken]);
              return false;
            }
          }
          const result = await client.query(
            "DELETE FROM order_idempotency_keys WHERE scope_key = $1 AND idempotency_key = $2 AND status = 'in_progress' AND request_hash = $3 AND claim_token = $4",
            [scopeKey, idempotencyKey, idempotencyRequestHash, idempotencyClaimToken]
          );
          if (trackedAttemptOwner && result.rowCount === 1) {
            const reset = await client.query(`UPDATE checkout_attempt_ledger SET state='issued',request_hash=NULL,payment_intent_id=NULL
              WHERE owner_key=$1 AND attempt_key=$2 AND state='claimed' AND request_hash=$3`,
            [trackedAttemptOwner.key, idempotencyKey, idempotencyRequestHash]);
            if (reset.rowCount !== 1) throw Error("Checkout attempt release lost ownership");
          }
          return result.rowCount === 1;
        }).catch(() => false);
        if (trackedAttemptOwner && !released) definitelyNotCreated = false;
        if (trackedAttemptOwner && providerDispatched && !released) {
          return res.status(409).json({ error: attemptReviewMessage, code: "ORDER_ATTEMPT_REVIEW" });
        }
      }
      if (error.status) {
        return res.status(error.status).json({
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.pricing ? { pricing: error.pricing } : {}),
          ...(definitelyNotCreated ? { orderNotCreated: true } : {})
        });
      }
      next(error);
    }
  });

  router.post("/orders/:id/cancel", requireUuidParam("id"), requireCsrf, async (req, res, next) => {
    const customerId = req.session?.customer?.id;
    if (!customerId) return res.status(401).json({ error: "Vui lòng đăng nhập để hủy đơn hàng." });
    const { cancelOrderSchema, cancelCustomerOrder } = require("./customer-order-cancellation");
    const parsed = cancelOrderSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Lý do hủy đơn không hợp lệ." });
    try {
      const result = await withTransaction(pool, async (client) => {
        return await cancelCustomerOrder(client, {
          orderId: req.params.id,
          customerId,
          actor: {
            id: customerId,
            username: req.session.customer.email || "customer",
            fullName: req.session.customer.fullName || "Khách hàng",
            source: "customer"
          },
          reason: parsed.data.reason,
          inventory,
          audit
        });
      });
      invalidateTags(['orders', `order:${req.params.id}`, 'stock']);
      try { require("./realtime-sse").publishAdminEvent("order:update", { orderId: req.params.id, status: "cancelled" }); } catch (_) {}
      res.json(result);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  router.use("/gaeru_ceo", requireAdmin);

  router.post("/gaeru_ceo/uploads", requirePermission("catalog.write"), requireCsrf, parseImageUpload, async (req, res, next) => {
    let uploadedPath;
    try {
      if (!req.file) return res.status(400).json({ error: "Chọn một tệp ảnh để tải lên." });
      const signatures = [
        { type: "image/png", ext: "png", valid: req.file.buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
        { type: "image/jpeg", ext: "jpg", valid: req.file.buffer[0] === 0xff && req.file.buffer[1] === 0xd8 && req.file.buffer[2] === 0xff },
        { type: "image/webp", ext: "webp", valid: req.file.buffer.toString("ascii", 0, 4) === "RIFF" && req.file.buffer.toString("ascii", 8, 12) === "WEBP" }
      ];
      const image = signatures.find((entry) => entry.type === req.file.mimetype && entry.valid);
      if (!image) return res.status(400).json({ error: "Nội dung tệp không khớp định dạng ảnh được phép." });
      const storedMedia = require('./lib/stored-media');
      const uploaded = await storedMedia.storeUpload('products', req.file.buffer, req.file.mimetype, pool);
      let saved;
      try {
        saved = await withTransaction(pool, async client => {
          const row = (await client.query('INSERT INTO catalog_images(content,mime_type) VALUES($1,$2) RETURNING id', [uploaded.content, uploaded.mimeType])).rows[0];
          await audit(client, { actor: req.admin, action: 'catalog.image.upload', entityType: 'product_image', entityId: row.id, metadata: { size: uploaded.byteSize, type: uploaded.mimeType } });
          return row;
        });
      } catch (dbErr) {
        // REM-072: Roll back disk artifact when DB transaction fails after storeUpload()
        await storedMedia.removeUploadedMedia(uploaded.content).catch(() => {});
        throw dbErr;
      }
      res.status(201).json({ imageUrl: '/api/catalog-images/' + saved.id });
    } catch (error) {
      next(error);
    }
  });

  router.get("/gaeru_ceo/customers", requirePermission("customers.read"), async (req, res, next) => {
    try {
      // REM-073: Keep GET /customers side-effect-free (expired junk locks run via startRetentionWorker)
      const query = String(req.query.q || "").trim().slice(0, 100);
      const requestedPage = Number.parseInt(req.query.page || "1", 10);
      if (!Number.isInteger(requestedPage) || requestedPage < 1) {
        return res.status(400).json({ error: "Trang khách hàng không hợp lệ." });
      }
      const verification=String(req.query.verification||'all');
      if(!['all','verified','unverified'].includes(verification))return res.status(400).json({error:'Bộ lọc xác minh chưa hợp lệ.'});
      const status = String(req.query.status || 'all').trim().toLowerCase();
      const validStatuses = ['all', 'active', 'warning', 'locked', 'spam', 'trash'];
      if (!validStatuses.includes(status)) return res.status(400).json({ error: 'Bộ lọc trạng thái tài khoản chưa hợp lệ.' });
      const pageSize = 25;
      const values = [query];
      const where = `($1::text = '' OR c.full_name ILIKE '%' || $1 || '%' OR c.email ILIKE '%' || $1 || '%' OR c.phone ILIKE '%' || $1 || '%')`;
      const warningCond = `(c.phone_invalid_at IS NOT NULL OR (c.reg_email_failed_at IS NOT NULL AND c.google_id IS NULL))`;
      let statusWhere = '';
      if (status === 'trash') {
        statusWhere = ' AND c.deleted_at IS NOT NULL';
      } else if (status === 'active') {
        statusWhere = ` AND c.active = true AND c.deleted_at IS NULL AND NOT ${warningCond}`;
      } else if (status === 'warning') {
        statusWhere = ` AND c.active = true AND c.deleted_at IS NULL AND ${warningCond}`;
      } else if (status === 'locked') {
        statusWhere = ' AND c.active = false AND c.deleted_at IS NULL';
      } else if (status === 'spam') {
        statusWhere = " AND (c.lock_reason = 'spam_email' OR c.lock_reason = 'invalid_phone_timeout' OR c.lock_reason = 'reg_email_failed_timeout') AND c.deleted_at IS NULL";
      }
      const verifiedWhere=verification==='verified'?' AND c.email_verified_at IS NOT NULL':verification==='unverified'?' AND c.email_verified_at IS NULL':'';
      const counts=(await pool.query(`SELECT COUNT(*) FILTER(WHERE c.email_verified_at IS NOT NULL)::int AS verified,COUNT(*) FILTER(WHERE c.email_verified_at IS NULL)::int AS unverified FROM customers c WHERE ${where}${statusWhere}`,values)).rows[0]||{verified:0,unverified:0};
      const statusCounts = (await pool.query(`
        SELECT
          COUNT(*)::int AS all,
          COUNT(*) FILTER(WHERE c.active = true AND c.deleted_at IS NULL AND NOT ${warningCond})::int AS active,
          COUNT(*) FILTER(WHERE c.active = true AND c.deleted_at IS NULL AND ${warningCond})::int AS warning,
          COUNT(*) FILTER(WHERE c.active = false AND c.deleted_at IS NULL)::int AS locked,
          COUNT(*) FILTER(WHERE (c.lock_reason = 'spam_email' OR c.lock_reason = 'invalid_phone_timeout' OR c.lock_reason = 'reg_email_failed_timeout') AND c.deleted_at IS NULL)::int AS spam,
          COUNT(*) FILTER(WHERE c.deleted_at IS NOT NULL)::int AS trash
        FROM customers c WHERE ${where}${verifiedWhere}`, values)).rows[0] || { all: 0, active: 0, warning: 0, locked: 0, spam: 0, trash: 0 };
      const filterTotalRes = await pool.query(`SELECT COUNT(*)::int AS total FROM customers c WHERE ${where}${statusWhere}${verifiedWhere}`, values);
      const total = filterTotalRes.rows[0]?.total || 0;
      const pageCount = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(requestedPage, pageCount);
      const result = await pool.query(
        `SELECT c.id, c.full_name AS "fullName", c.email, c.phone, c.active,c.deleted_at AS "deletedAt",c.deletion_recoverable AS "deletionRecoverable",(c.deleted_at>now()-interval '1 year') AS "canRestore",
                c.email_verified_at IS NOT NULL AS "emailVerified", c.created_at AS "createdAt",
                c.phone_invalid_at AS "phoneInvalidAt", c.lock_reason AS "lockReason", c.locked_at AS "lockedAt", c.reg_email_failed_at AS "regEmailFailedAt", c.google_id AS "googleId",
                COUNT(o.id)::int AS "orderCount", MAX(o.created_at) AS "lastOrderAt"
         FROM customers c
         LEFT JOIN orders o ON (o.customer_id=c.id OR (o.customer_id IS NULL AND lower(o.email)=lower(c.email)))
         WHERE ${where}${statusWhere}${verifiedWhere}
         GROUP BY c.id ORDER BY c.created_at DESC LIMIT $2 OFFSET $3`,
        [query, pageSize, (page - 1) * pageSize]
      );
      const customers = result.rows.map(row => {
        const phoneCheck = checkCustomerPhoneStatus({
          phone: row.phone,
          phone_invalid_at: row.phoneInvalidAt,
          created_at: row.createdAt
        });
        const regEmailCheck = checkCustomerRegEmailStatus({
          reg_email_failed_at: row.regEmailFailedAt,
          google_id: row.googleId,
          email_verified: row.emailVerified
        });
        return {
          ...row,
          phoneWarning: phoneCheck.isWarning || (Boolean(row.active) && phoneCheck.isExpired),
          phoneWarningHours: phoneCheck.remainingHours,
          phoneWarningExpiresAt: phoneCheck.warningExpiresAt,
          regEmailWarning: regEmailCheck.isWarning || (Boolean(row.active) && regEmailCheck.isExpired),
          regEmailWarningHours: regEmailCheck.remainingHours,
          regEmailWarningExpiresAt: regEmailCheck.warningExpiresAt
        };
      });
      res.json({
        customers,
        verification,
        verificationCounts:{all:Number(counts.verified)+Number(counts.unverified),verified:Number(counts.verified),unverified:Number(counts.unverified)},
        status,
        statusCounts,
        filterCounts: statusCounts,
        pagination: { page, pageSize, total, pageCount }
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/gaeru_ceo/customers/:id", requirePermission("customers.read"), requireUuidParam("id"), async (req, res, next) => {
    try {
      const customerResult = await pool.query(
        `SELECT id, full_name AS "fullName", email, phone, active,
                email_verified_at IS NOT NULL AS "emailVerified", created_at AS "createdAt"
         FROM customers WHERE id = $1`, [req.params.id]
      );
      const customer = customerResult.rows[0];
      if (!customer) return res.status(404).json({ error: "Không tìm thấy khách hàng." });
      const orders = await pool.query(
        `SELECT id, order_number AS "orderNumber", status, payment_method AS "paymentMethod",
                payment_status AS "paymentStatus", total_vnd AS "totalVnd", created_at AS "createdAt"
         FROM orders WHERE (customer_id=$2 OR (customer_id IS NULL AND lower(email) = lower($1))) ORDER BY created_at DESC LIMIT 50`, [customer.email,customer.id]
      );
      res.json({ customer, orders: orders.rows });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/gaeru_ceo/customers/:id", requirePermission("customers.write"), requireUuidParam("id"), requireCsrf, async (req, res, next) => {
    try {
      const parsed = z.object({ active: z.boolean() }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Trạng thái khách hàng chưa hợp lệ." });
      const customer = await withTransaction(pool, async (client) => {
      const { lockCustomer } = require("./account-retention");
      const current = await lockCustomer(client, req.params.id);
      if (!current || current.deleted_at) return null;
      const sql = parsed.data.active
        ? `UPDATE customers SET active = true, lock_reason = NULL, locked_at = NULL, phone_invalid_at = $2, reg_email_failed_at = NULL, updated_at = now() WHERE id = $1 AND deleted_at IS NULL
           RETURNING id, full_name AS "fullName", email, phone, active,
                     email_verified_at IS NOT NULL AS "emailVerified"`
        : `UPDATE customers SET active = false, lock_reason = COALESCE(lock_reason, 'admin_locked'), locked_at = COALESCE(locked_at, now()), updated_at = now() WHERE id = $1 AND deleted_at IS NULL
           RETURNING id, full_name AS "fullName", email, phone, active,
                     email_verified_at IS NOT NULL AS "emailVerified"`;
      const result = await client.query(sql, parsed.data.active ? [req.params.id, phoneInvalidAtAfterReactivation(current)] : [req.params.id]);
      if (!result.rowCount) return null;
      const accountKey = "customer:" + req.params.id;
      await client.query(
        "UPDATE account_security SET version = version + 1, updated_at = now() WHERE account_key = $1",
        [accountKey]
      );
      await client.query(
        "UPDATE security_challenges SET used_at = now() WHERE account_key = $1 AND used_at IS NULL",
        [accountKey]
      );
      await audit(client, { actor: req.admin, action: "customer.access.update", entityType: "customer", entityId: req.params.id, metadata: { active: parsed.data.active } });
      return result.rows[0];
      });
      if (!customer) return res.status(404).json({ error: "Không tìm thấy khách hàng." });
      res.json({ customer });
    } catch (error) {
      next(error);
    }
  });

  const { getTrafficSummary } = require("./traffic-tracker");

  router.get("/gaeru_ceo/summary", requirePermission("dashboard.read"), async (req, res) => {
    const [products, orders, settings, traffic, chatUnread, warrantyPending, careOpen] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE active)::int AS active,
        (SELECT COUNT(*)::int FROM product_variants v JOIN products p ON p.id = v.product_id
         WHERE v.active = true AND p.active = true AND v.stock_quantity <= 5) AS "lowStock"
        FROM products WHERE deleted_at IS NULL`),
      pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
        COUNT(*) FILTER (WHERE status NOT IN ('completed', 'cancelled'))::int AS "needsAction",
        COUNT(*) FILTER (WHERE payment_status = 'pending' AND status <> 'cancelled' AND return_completed_at IS NULL)::int AS "paymentPending"
        FROM orders`),
      getSettings(pool, ["shipping_rates"]),
      getTrafficSummary(pool),
      pool.query(`SELECT COUNT(*)::int AS unread FROM shopping_chat_threads WHERE status <> 'closed' AND awaiting_admin = true`).catch(() => ({ rows: [{ unread: 0 }] })),
      pool.query(`SELECT COUNT(*)::int AS pending FROM warranty_activations WHERE status = 'pending' AND withdrawn_at IS NULL`).catch(() => ({ rows: [{ pending: 0 }] })),
      pool.query(`SELECT COUNT(*)::int AS open FROM care_requests WHERE status NOT IN ('resolved', 'closed')`).catch(() => ({ rows: [{ open: 0 }] }))
    ]);
    const shippingRatesConfigured = Object.keys(settings.shipping_rates || {}).length > 0;
    const chatUnreadCount = Number(chatUnread.rows[0]?.unread || 0);
    const pendingWarranties = Number(warrantyPending.rows[0]?.pending || 0);
    const openCareRequests = Number(careOpen.rows[0]?.open || 0);
    res.json({
      products: products.rows[0],
      orders: orders.rows[0],
      ordersEnabled: req.ordersEnabled,
      shippingRatesConfigured,
      traffic,
      shoppingChat: { unreadCount: chatUnreadCount },
      warranties: { pending: pendingWarranties },
      care: { open: openCareRequests }
    });
  });

  router.get("/gaeru_ceo/traffic-summary", requirePermission("dashboard.read"), async (req, res) => {
    res.json(await getTrafficSummary(pool));
  });

  router.get("/gaeru_ceo/products", requirePermission("catalog.read"), async (req, res) => {
    const { adminProductList, listParams } = require('./admin-product-list');
    const parsed = listParams.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: 'Bộ lọc hoặc trang sản phẩm không hợp lệ.' });
    const result = await adminProductList(pool, parsed.data);
    // Older detail consumers expect presentation fields. Hydrate only this page of IDs.
    if (result.products.length && (parsed.data.id || (req.query.page === undefined && !parsed.data.q && req.query.pageSize === undefined))) {
      result.products = await queryProductsUncached(pool, { includeDrafts: true, deleted: parsed.data.scope === 'trash', ids: result.products.map(p => p.id) });
    }
    res.json(result);
  });

  router.post("/gaeru_ceo/products", requirePermission("catalog.write"), requireCsrf, async (req, res, next) => {
    try {
      const parsed = productSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Thông tin sản phẩm chưa hợp lệ.", details: parsed.error.issues });
      const p = parsed.data;
      const product = await withTransaction(pool, async (client) => {
      const result = await client.query(
        `INSERT INTO products (slug, name, category, descriptor, description, image_url, image_alt, active, sort_order, shopee_url, tiktok_shop_url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9, $10)
         RETURNING id`,
        [p.slug, p.name, p.category, p.descriptor, p.description, p.imageUrl, p.imageAlt, p.sortOrder, p.shopeeUrl || '', p.tiktokShopUrl || '']
      );
      await audit(client, { actor: req.admin, action: "catalog.product.create", entityType: "product", entityId: result.rows[0].id, after: { ...p, active: false } });
      return result.rows[0];
      });
      invalidateTags(['product:' + product.id, 'product:' + p.slug, 'product:list', 'catalog', 'search-index']);
      res.status(201).json({ id: product.id });
    } catch (error) {
      if (error.code === "23505") return res.status(409).json({ error: "Slug sản phẩm đã được sử dụng." });
      next(error);
    }
  });

  router.delete('/gaeru_ceo/products/:id', requireUuidParam('id'), requirePermission('catalog.write'), requireCsrf, async (req,res,next)=>{
    const parsed=z.object({version:z.number().int().positive(),confirmation:z.literal('DELETE_PRODUCT')}).strict().safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:'Xác nhận sản phẩm cần xóa và tải lại dữ liệu mới nhất.'});
    try{
      const removed=await withTransaction(pool,async client=>{
        const product=(await client.query('SELECT id,name,active,edit_version FROM products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[req.params.id])).rows[0];
        if(!product)return false;
        if(product.edit_version!==parsed.data.version){const error=new Error('Sản phẩm vừa thay đổi. Tải lại trước khi xóa.');error.status=409;throw error;}
        await client.query('SELECT id FROM product_variants WHERE product_id=$1 ORDER BY id FOR UPDATE',[product.id]);
        await client.query("UPDATE products SET active=false,deleted_at=now(),deleted_variant_state=(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'active',active)),'[]'::jsonb) FROM product_variants WHERE product_id=$1),updated_at=now() WHERE id=$1",[product.id]);
        await client.query('UPDATE product_variants SET active=false,updated_at=now() WHERE product_id=$1',[product.id]);
        await audit(client,{actor:req.admin,action:'catalog.product.delete',entityType:'product',entityId:product.id,before:product,after:{deleted:true},metadata:{historyPreserved:true}});
        return true;
      });
      if(!removed)return res.status(404).json({error:'Không tìm thấy sản phẩm.'});
      invalidateTags(['product:' + req.params.id, 'product:list', 'catalog', 'search-index']);
      res.status(204).end();
    }catch(error){if(error.status)return res.status(error.status).json({error:error.message});next(error);}
  });

  require('./product-trash').attachProductTrash(router,pool);

  const handleProductVisibility = async (req, res, next) => {
    try {
      const parsed = z.object({ active: z.boolean().optional() }).strict().safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: "Trạng thái hiển thị sản phẩm không hợp lệ." });
      }
      const product = await withTransaction(pool, async (client) => {
        const current = (await client.query(
          "SELECT id, name, slug, active FROM products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
          [req.params.id]
        )).rows[0];
        if (!current) return null;

        const targetActive = parsed.data.active !== undefined ? parsed.data.active : !current.active;

        if (targetActive) {
          const variants = await client.query(
            "SELECT COUNT(*)::int AS count FROM product_variants WHERE product_id = $1 AND active = true",
            [req.params.id]
          );
          if (!variants.rows[0]?.count) {
            const error = new Error("Cần ít nhất một phiên bản đang bán trước khi hiển thị sản phẩm trên cửa hàng.");
            error.status = 409;
            throw error;
          }
        }

        const result = await client.query(
          "UPDATE products SET active = $2, updated_at = now() WHERE id = $1 RETURNING id, name, slug, active",
          [req.params.id, targetActive]
        );
        await audit(client, {
          actor: req.admin,
          action: targetActive ? "catalog.product.publish" : "catalog.product.hide",
          entityType: "product",
          entityId: req.params.id,
          before: { active: current.active },
          after: { active: targetActive }
        });
        return result.rows[0];
      });

      if (!product) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });
      invalidateTags(['product:' + product.id, 'product:' + product.slug, 'product:list', 'catalog', 'search-index']);
      res.json({
        message: product.active ? "Đã hiển thị sản phẩm trên cửa hàng." : "Đã ẩn sản phẩm khỏi cửa hàng.",
        id: product.id,
        active: product.active
      });
    } catch (error) {
      console.error('PATCH /products/:id/visibility error for %s:', req.params.id, error);
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code && /^23\d{3}$/.test(error.code)) {
        return res.status(409).json({ error: 'Không thể cập nhật trạng thái hiển thị do ràng buộc dữ liệu sản phẩm.' });
      }
      next(error);
    }
  };

  router.post("/gaeru_ceo/products/:id/visibility", requireUuidParam("id"), requirePermission("catalog.write"), requireCsrf, handleProductVisibility);
  router.patch("/gaeru_ceo/products/:id/visibility", requireUuidParam("id"), requirePermission("catalog.write"), requireCsrf, handleProductVisibility);

  router.put("/gaeru_ceo/products/:id", requirePermission("catalog.write"), requireUuidParam("id"), requireCsrf, async (req, res, next) => {
    try {
      const parsed = productSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Thông tin sản phẩm chưa hợp lệ.", details: parsed.error.issues });
      const p = parsed.data;
      const product = await withTransaction(pool, async (client) => {
        const current = await client.query("SELECT id FROM products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE", [req.params.id]);
        if (!current.rows[0]) return null;
        if (p.active) {
          const variants = await client.query("SELECT COUNT(*)::int AS count FROM product_variants WHERE product_id = $1 AND active = true", [req.params.id]);
          if (!variants.rows[0]?.count) {
            const error = new Error("Thêm ít nhất một phiên bản đang bán trước khi xuất bản sản phẩm.");
            error.status = 409;
            throw error;
          }
        }
        const result = await client.query(
          `UPDATE products SET slug=$2, name=$3, category=$4, descriptor=$5, description=$6,
            image_url=$7, image_alt=$8, active=$9, sort_order=$10, shopee_url=$11, tiktok_shop_url=$12, updated_at=now()
           WHERE id=$1 RETURNING id`,
          [req.params.id, p.slug, p.name, p.category, p.descriptor, p.description, p.imageUrl, p.imageAlt, p.active, p.sortOrder, p.shopeeUrl || '', p.tiktokShopUrl || '']
        );
        await audit(client, { actor: req.admin, action: "catalog.product.update", entityType: "product", entityId: req.params.id, after: p });
        return result.rows[0];
      });
      if (!product) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });
      invalidateTags(['product:' + req.params.id, 'product:' + p.slug, 'product:list', 'catalog', 'search-index']);
      res.json({ id: product.id });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code === "23505") return res.status(409).json({ error: "Slug sản phẩm đã được sử dụng." });
      next(error);
    }
  });

  router.post("/gaeru_ceo/products/:id/variants", requirePermission("catalog.write"), requireUuidParam("id"), requireCsrf, async (req, res, next) => {
    try {
      const parsed = variantSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Thông tin phiên bản chưa hợp lệ.", details: parsed.error.issues });
      const v = parsed.data;
      if (req.admin && v.stockQuantity > 0 && !req.admin.permissions.includes("inventory.approve")) return res.status(403).json({ error: "Cần quyền duyệt kho để khai báo tồn đầu kỳ." });
      const variant = await withTransaction(pool, async (client) => {
      const result = await client.query(
        `INSERT INTO product_variants (product_id, sku, name, options, price_vnd, stock_quantity, active)
         SELECT id, $2, $3, $4, $5, $6, $7 FROM products WHERE id=$1 AND deleted_at IS NULL
         RETURNING id`,
        [req.params.id, v.sku, v.name, v.options, v.priceVnd, v.stockQuantity, v.active]
      );
      if (!result.rowCount) return null;
      if (inventory) await inventory.initializeVariantStock(client, { variantId: result.rows[0].id, quantity: v.stockQuantity, actor: req.admin });
      await audit(client, { actor: req.admin, action: "catalog.variant.create", entityType: "variant", entityId: result.rows[0].id, after: v });
      return result.rows[0];
      });
      if (!variant) return res.status(404).json({ error: "Không tìm thấy sản phẩm." });
      invalidateTags(['product:' + req.params.id, 'product:list', 'catalog', 'search-index', 'stock']);
      res.status(201).json({ id: variant.id });
    } catch (error) {
      if (error.code === "23505") return res.status(409).json({ error: "SKU đã được sử dụng." });
      next(error);
    }
  });

  router.put("/gaeru_ceo/variants/:id", requirePermission("catalog.write"), requireUuidParam("id"), requireCsrf, async (req, res, next) => {
    try {
      const parsed = variantSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Thông tin phiên bản chưa hợp lệ.", details: parsed.error.issues });
      const v = parsed.data;
      let affectedProductId = null;
      const variant = await withTransaction(pool, async (client) => {
        const current = await lockVariantWithProduct(client, req.params.id);
        if (current?.product?.id) affectedProductId = current.product.id;
        if (!current) return null;
        if (req.admin && v.stockQuantity !== current.variant.stockQuantity && !req.admin.permissions.includes("inventory.approve")) {
          const error = new Error("Cần quyền duyệt kho để thay đổi số lượng tồn."); error.status = 403; throw error;
        }
        if (!v.active) await requireAnotherActiveVariant(client, current.product, current.variant);
        if (inventory) await inventory.setVariantStock(client, { variantId: req.params.id, quantity: v.stockQuantity, actor: req.admin, reason: "Điều chỉnh từ trang phiên bản sản phẩm" });
        const result = await client.query(
          `UPDATE product_variants SET sku=$2, name=$3, options=$4, price_vnd=$5,
            stock_quantity=$6, active=$7, updated_at=now() WHERE id=$1 RETURNING id`,
          [req.params.id, v.sku, v.name, v.options, v.priceVnd, v.stockQuantity, v.active]
        );
        await audit(client, { actor: req.admin, action: "catalog.variant.update", entityType: "variant", entityId: req.params.id, after: v });
        return result.rows[0];
      });
      if (!variant) return res.status(404).json({ error: "Không tìm thấy phiên bản." });
      invalidateTags([...(affectedProductId ? ['product:' + affectedProductId] : []), 'product:list', 'catalog', 'search-index', 'stock']);
      res.json({ id: variant.id });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code === "23505") return res.status(409).json({ error: "SKU đã được sử dụng." });
      next(error);
    }
  });

  router.delete("/gaeru_ceo/variants/:id", requirePermission("catalog.write"), requireUuidParam("id"), requireCsrf, async (req, res, next) => {
    try {
      let affectedProductId = null;
      const result = await withTransaction(pool, async (client) => {
        const current = await lockVariantWithProduct(client, req.params.id);
        if (current?.product?.id) affectedProductId = current.product.id;
        if (!current) return { missing: true };
        const references = await client.query(
          "SELECT EXISTS (SELECT 1 FROM order_items WHERE variant_id=$1) AS referenced",
          [req.params.id]
        );
        if (references.rows[0].referenced) return { inUse: true };
        if (inventory) {
          const history = await client.query("SELECT EXISTS (SELECT 1 FROM inventory_movements WHERE variant_id=$1) AS referenced", [req.params.id]);
          if (history.rows[0].referenced) return { inUse: true };
        }
        await requireAnotherActiveVariant(client, current.product, current.variant);
        await client.query("DELETE FROM product_variants WHERE id=$1", [req.params.id]);
        await audit(client, { actor: req.admin, action: "catalog.variant.delete", entityType: "variant", entityId: req.params.id });
        return { deleted: true };
      });
      if (result.missing) return res.status(404).json({ error: "Không tìm thấy phiên bản." });
      if (result.inUse) return res.status(409).json({ error: "Phiên bản đã có trong lịch sử đơn hàng hoặc kho. Hãy sửa và tạm ẩn thay vì xóa." });
      invalidateTags([...(affectedProductId ? ['product:' + affectedProductId] : []), 'product:list', 'catalog', 'search-index', 'stock']);
      res.status(204).end();
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code === "23503") return res.status(409).json({ error: "Phiên bản đã có trong chứng từ. Hãy tạm ẩn thay vì xóa." });
      next(error);
    }
  });

  router.post("/gaeru_ceo/orders/:id/test-flag", requirePermission("orders.write"), requireUuidParam("id"), requireCsrf, (_req, res) => {
    res.status(410).json({
      code: "TEST_ORDER_FEATURE_REMOVED",
      error: "Chức năng thay đổi loại đơn TEST đã được ngừng."
    });
  });

  router.get("/gaeru_ceo/orders", requirePermission("orders.read"), async (req, res) => {
    const status = String(req.query.status || "");
    if (status && !Object.hasOwn(transitions, status) && !['ready_to_ship','cancelled_or_returned','payment_pending'].includes(status)) {
      return res.status(400).json({ error: "Bộ lọc trạng thái đơn hàng không hợp lệ." });
    }
    const paymentStatus = String(req.query.paymentStatus || "");
    const paymentMethod = String(req.query.paymentMethod || "");
    if ((paymentStatus && !["pending", "paid"].includes(paymentStatus)) ||
        (paymentMethod && !["cod", "bank_transfer", "vnpay", "momo", "zalopay"].includes(paymentMethod))) {
      return res.status(400).json({ error: "Bộ lọc thanh toán đơn hàng không hợp lệ." });
    }
    const search = String(req.query.q || "").trim();
    const requestedPage = Number(req.query.page || 1);
    if (search.length > 120 || !Number.isInteger(requestedPage) || requestedPage < 1 || requestedPage > 100000) {
      return res.status(400).json({ error: "Bộ lọc hoặc trang đơn hàng không hợp lệ." });
    }
    const pageSize = Number(req.query.pageSize || 25);
    const sort = String(req.query.sort || 'newest');
    const sortSql = {newest:'o.created_at DESC, o.id DESC',oldest:'o.created_at ASC, o.id ASC',highest:'o.total_vnd DESC NULLS LAST, o.id DESC',lowest:'o.total_vnd ASC NULLS LAST, o.id ASC'};
    if (![20,25,50,100].includes(pageSize) || !Object.hasOwn(sortSql, sort)) return res.status(400).json({error:'Bộ lọc sắp xếp hoặc số đơn mỗi trang không hợp lệ.'});
    const exportXlsx = req.query.format === 'xlsx';
    const exportAll = exportXlsx && req.query.scope === 'all';
    const orderScope = String(req.query.orderScope || 'real');
    if (orderScope === 'test' || orderScope === 'all') {
      return res.status(410).json({
        code: "TEST_ORDER_FEATURE_REMOVED",
        error: "Chế độ xem đơn TEST trong khu vực vận hành đã được ngừng."
      });
    }
    if (orderScope !== 'real') {
      return res.status(400).json({ error: "Phạm vi loại đơn hàng không hợp lệ." });
    }
    const filterValues = [status, search, paymentStatus, paymentMethod];
    const excludeReviews = checkoutAccounts && status !== 'payment_pending' && !search;
    const where = `${excludeReviews ? "NOT EXISTS (SELECT 1 FROM order_reviews r WHERE r.order_id=o.id AND r.resolved_at IS NULL) AND " : ""}($1::text = '' OR o.status = $1
      OR ($1='ready_to_ship' AND o.status IN ('confirmed','processing') AND o.return_completed_at IS NULL)
      OR ($1='payment_pending' AND o.payment_status = 'pending' AND o.status <> 'cancelled' AND o.return_completed_at IS NULL)
      OR ($1='cancelled_or_returned' AND (o.status='cancelled' OR EXISTS(SELECT 1 FROM order_after_sales a WHERE a.order_id=o.id AND a.kind='return'))))
      AND ($2::text = '' OR o.order_number ILIKE '%' || $2 || '%'
        OR o.customer_name ILIKE '%' || $2 || '%'
        OR o.email ILIKE '%' || $2 || '%' OR o.phone ILIKE '%' || $2 || '%')
      AND ($3::text = '' OR (o.payment_status = $3 AND ($3 <> 'pending' OR (o.status <> 'cancelled' AND o.return_completed_at IS NULL) OR $1 IN ('cancelled','cancelled_or_returned'))))
      AND ($4::text = '' OR o.payment_method = $4)
      AND ($1 NOT IN ('completed','shipped') OR o.return_completed_at IS NULL)`;
    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM orders o WHERE ${where}`,
      filterValues
    );
    const total = countResult.rows[0]?.total || 0;
    if (exportAll && total > 5000) return res.status(400).json({error:"Có hơn 5.000 đơn. Thu hẹp bộ lọc hoặc xuất từng trang."});
    const pageCount = Math.ceil(total / pageSize);
    const page = Math.min(requestedPage, Math.max(1, pageCount));
    const result = await pool.query(
      `SELECT o.id, o.order_number AS "orderNumber", o.customer_name AS "customerName",
        o.email, o.phone, o.address, o.city, o.note, o.payment_method AS "paymentMethod",
        o.payment_status AS "paymentStatus", o.status, o.discount_vnd AS "discountVnd",o.voucher_code AS "voucherCode",o.subtotal_vnd AS "subtotalVnd",
        o.shipping_fee_vnd AS "shippingFeeVnd", o.total_vnd AS "totalVnd", o.created_at AS "createdAt",o.delivered_at AS "deliveredAt",o.delivered_at_source AS "deliveredAtSource",o.management_version AS version,o.return_completed_at AS "returnedAt",
        o.carrier_shipping_fee_vnd AS "carrierShippingFeeVnd",
        COALESCE(o.shipping_subsidy_vnd, 0) AS "shippingSubsidyVnd", COALESCE(o.shipping_quote_snapshot, '{}'::jsonb) AS "shippingQuoteSnapshot",
        CASE WHEN o.return_completed_at IS NOT NULL THEN 'returned' WHEN EXISTS(SELECT 1 FROM order_after_sales a WHERE a.order_id=o.id AND a.kind='return' AND a.status NOT IN ('resolved','rejected')) THEN 'open' ELSE NULL END AS "returnStatus",
        p.provider AS "paymentProvider", p.status AS "paymentAttemptStatus", p.expires_at AS "paymentAttemptExpiresAt",
        p.response_code AS "paymentResponseCode", p.status_check_error AS "paymentStatusCheckError",
        ${checkoutAccounts ? '(SELECT r.reason FROM order_reviews r WHERE r.order_id=o.id AND r.resolved_at IS NULL ORDER BY r.created_at DESC LIMIT 1) AS "reviewReason",' : 'NULL AS "reviewReason",'}
        COALESCE(jsonb_agg(jsonb_build_object('productName', i.product_name, 'variantName', i.variant_name,
          'sku', i.sku, 'unitPriceVnd', i.unit_price_vnd, 'quantity', i.quantity, 'lineTotalVnd', i.line_total_vnd))
          FILTER (WHERE i.id IS NOT NULL), '[]'::jsonb) AS items
       FROM orders o
       LEFT JOIN order_items i ON i.order_id = o.id
       LEFT JOIN LATERAL (
         SELECT provider, status, expires_at, response_code, status_check_error FROM payment_attempts WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
       ) p ON true
       WHERE ${where}
       GROUP BY o.id, p.provider, p.status, p.expires_at, p.response_code, p.status_check_error ORDER BY ${sortSql[sort]} LIMIT $5 OFFSET $6`,
      [...filterValues, exportAll ? 5000 : pageSize, exportAll ? 0 : (page - 1) * pageSize]
    );
    if (result.rows.length) {
      const orderIds = result.rows.map((o) => o.id);
      const discountedOrderIds = result.rows.filter((o) => Number(o.discountVnd) > 0).map((o) => o.id);
      const [selectedRes, shipmentsRes, receiptsRes, einvoicesRes, loyaltyRedeemRes, voucherRedeemRes] = await Promise.all([
        shippingChoices
          ? pool.query('SELECT order_id, carrier_name FROM order_shipping_selection WHERE order_id=ANY($1::uuid[])', [orderIds]).catch(() => null)
          : Promise.resolve(null),
        (shippingChoices || finance)
          ? pool.query("SELECT order_id,carrier_id,tracking_number,status,label_url,cod_amount_vnd,cod_settlement_status,cod_settlement_ref,cod_attestation_level,cod_evidence_ref,cod_payout_period,delivered_at,delivered_at_source FROM carrier_shipments WHERE order_id=ANY($1::uuid[]) AND status!='cancelled' ORDER BY created_at DESC", [orderIds]).catch(() => null)
          : Promise.resolve(null),
        finance
          ? pool.query('SELECT order_id, SUM(amount_vnd) AS received FROM sales_receipts WHERE order_id=ANY($1::uuid[]) GROUP BY order_id', [orderIds])
          : Promise.resolve(null),
        config
          ? pool.query('SELECT order_id, invoice_number AS "invoiceNumber", invoice_series AS "invoiceSeries", template_code AS "templateCode", view_url AS "viewUrl", issued_at AS "issuedAt" FROM misa_einvoices WHERE order_id=ANY($1::uuid[])', [orderIds]).catch(() => null)
          : Promise.resolve(null),
        discountedOrderIds.length
          ? pool.query("SELECT order_id, COALESCE(MAX(ABS(points)), 0)::int AS loyalty_discount_vnd FROM customer_loyalty_ledger WHERE order_id=ANY($1::uuid[]) AND type='redeem' GROUP BY order_id", [discountedOrderIds]).catch(() => null)
          : Promise.resolve(null),
        discountedOrderIds.length
          ? pool.query('SELECT order_id, COALESCE(MAX(discount_vnd), 0)::int AS voucher_discount_vnd FROM voucher_redemptions WHERE order_id=ANY($1::uuid[]) GROUP BY order_id', [discountedOrderIds]).catch(() => null)
          : Promise.resolve(null)
      ]);
      const selectedMap = new Map((selectedRes?.rows || []).map((r) => [r.order_id, r.carrier_name]));
      const shipmentMap = new Map();
      for (const s of (shipmentsRes?.rows || [])) {
        if (!shipmentMap.has(s.order_id)) shipmentMap.set(s.order_id, s);
      }
      const loyaltyDiscountByOrder = new Map((loyaltyRedeemRes?.rows || []).map((r) => [r.order_id, Number(r.loyalty_discount_vnd || 0)]));
      const voucherDiscountByOrder = new Map((voucherRedeemRes?.rows || []).map((r) => [r.order_id, Number(r.voucher_discount_vnd || 0)]));
      for (const order of result.rows) {
        const carrierName = selectedMap.get(order.id) || null;
        order.carrierName = carrierName;
        if (shippingChoices) {
          order.shippingCarrierName = carrierName;
          const s = shipmentMap.get(order.id);
          if (s) {
            order.carrierShipment = { carrierId: s.carrier_id, trackingNumber: s.tracking_number, status: s.status, labelUrl: s.label_url, codAmountVnd: Number(s.cod_amount_vnd || 0), codSettlementStatus: s.cod_settlement_status, codSettlementRef: s.cod_settlement_ref || null, codAttestationLevel: s.cod_attestation_level || 'none', codEvidenceRef: s.cod_evidence_ref || null, codPayoutPeriod: s.cod_payout_period || null, deliveredAt: s.delivered_at || null, deliveredAtSource: s.delivered_at_source || null };
            order.trackingNumber = s.tracking_number;
          }
        }
        const totalDiscountVnd = Math.max(0, Number(order.discountVnd) || 0);
        let voucherDiscountVnd = Math.max(0, voucherDiscountByOrder.get(order.id) || 0);
        const loyaltyDiscountVnd = Math.max(0, loyaltyDiscountByOrder.get(order.id) || 0);
        const residualDiscountVnd = Math.max(0, totalDiscountVnd - voucherDiscountVnd - loyaltyDiscountVnd);
        if (voucherDiscountVnd === 0 && order.voucherCode && residualDiscountVnd > 0) {
          voucherDiscountVnd = residualDiscountVnd;
        }
        order.voucherDiscountVnd = voucherDiscountVnd;
        order.loyaltyDiscountVnd = loyaltyDiscountVnd;
        order.bundleDiscountVnd = Math.max(0, totalDiscountVnd - voucherDiscountVnd - loyaltyDiscountVnd);
      }
      if (finance) {
        const receivedByOrder = new Map((receiptsRes?.rows || []).map((row) => [row.order_id, Number(row.received)]));
        for (const order of result.rows) {
          const s = shipmentMap.get(order.id);
          const isUnsettledCarrierCod = order.paymentMethod === "cod"
            && Boolean(s && Number(s.cod_amount_vnd || 0) > 0 && s.cod_settlement_status !== "settled");
          order.receivedVnd = (order.paymentStatus === "paid" && !isUnsettledCarrierCod)
            ? order.totalVnd
            : (receivedByOrder.get(order.id) || 0);
          order.outstandingVnd = order.totalVnd === null ? null : Math.max(0, order.totalVnd - order.receivedVnd);
        }
      }
      if (config && einvoicesRes?.rows) {
        const invoiceMap = new Map(einvoicesRes.rows.map((r) => [r.order_id, r]));
        for (const order of result.rows) {
          order.einvoice = invoiceMap.get(order.id) || null;
        }
      }
    }
    if (exportXlsx) {
      const buffer = await require('./order-export').orderWorkbook(result.rows);
      return res.set({'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="gaeru-orders.xlsx"','Cache-Control':'no-store'}).send(Buffer.from(buffer));
    }
    let overview;
    if (req.query.overview === '1') {
      const overviewBaseWhere = checkoutAccounts ? 'NOT EXISTS (SELECT 1 FROM order_reviews r WHERE r.order_id=o.id AND r.resolved_at IS NULL)' : 'TRUE';
      const counts = await pool.query(`SELECT CASE WHEN o.return_completed_at IS NOT NULL THEN 'returned' ELSE o.status END AS status, COUNT(*)::int AS total FROM orders o WHERE ${overviewBaseWhere} GROUP BY CASE WHEN o.return_completed_at IS NOT NULL THEN 'returned' ELSE o.status END`);
      overview = Object.fromEntries(counts.rows.map(row => [row.status, row.total]));
      const cancelledAndReturns=await pool.query(`SELECT count(*)::int AS total FROM orders o WHERE ${overviewBaseWhere} AND (o.status='cancelled' OR EXISTS(SELECT 1 FROM order_after_sales a WHERE a.order_id=o.id AND a.kind='return'))`);
      overview.cancelled_or_returned=cancelledAndReturns.rows[0]?.total||0;
    }
    res.set('Cache-Control', 'no-store').json({
      ...(overview ? {overview} : {}),
      orderScope,
      orders: result.rows,
      pagination: { page, pageSize, total, pageCount }
    });
  });

  const {applyOrderUpdate, updateOrder} = require('./order-workflow').createOrderWorkflow({inventory, finance, audit, checkoutAccounts, config});

  router.post('/gaeru_ceo/orders/bulk',requirePermission('orders.write'),requireCsrf,rateLimit({...sharedStore(pool,config||{},'orders-bulk'),windowMs:60000,limit:20,standardHeaders:'draft-8',legacyHeaders:false}),async(req,res,next)=>{
    try{
      const parsed=z.object({action:z.enum(['confirm','prepare','ship','complete','cancel']),confirmReceived:z.boolean().default(false),orders:z.array(z.object({id:z.string().regex(uuidPattern),expectedStatus:z.enum(['pending','confirmed','processing','shipped','completed','cancelled']),expectedPaymentStatus:z.enum(['pending','paid']),expectedTotalVnd:z.number().int().min(0).max(2000000000).nullable()}).strict()).min(1).max(100).refine(rows=>new Set(rows.map(o=>o.id)).size===rows.length)}).strict().safeParse(req.body);
      if(!parsed.success)return res.status(400).json({error:'Chọn từ 1 đến 100 đơn khác nhau và bước xử lý hợp lệ.'});
      const data=parsed.data,target={confirm:'confirmed',prepare:'processing',ship:'shipped',complete:'completed',cancel:'cancelled'}[data.action];
      const result=await withTransaction(pool,async client=>{
        const preLockedCodBatchKeys=new Set();
        if(target==='completed'){
          const codBatchPeeks=(await client.query(
            `SELECT DISTINCT ON (o.id) o.id, o.order_number, s.carrier_id
             FROM orders o
             JOIN carrier_shipments s ON s.order_id = o.id AND s.status <> 'cancelled'
             WHERE o.id = ANY($1::uuid[]) AND o.payment_method = 'cod' AND s.cod_amount_vnd > 0
             ORDER BY o.id, s.created_at DESC`,
            [data.orders.map(o=>o.id)]
          )).rows;
          const sortedLockKeys=[...new Set(codBatchPeeks.map(r=>`cod_batch:${r.carrier_id}:COD-${r.order_number||r.id.slice(0,8)}`))].sort();
          for(const lockKey of sortedLockKeys){
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[lockKey]);
            preLockedCodBatchKeys.add(lockKey);
          }
        }
        const changed=[];
        for(const expected of [...data.orders].sort((a,b)=>a.id.localeCompare(b.id))){
          const current=(await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[expected.id])).rows[0];
          if(!current)throw Object.assign(Error('Có đơn không còn tồn tại. Tải lại danh sách.'),{status:409});
          if(current.status!==expected.expectedStatus||current.payment_status!==expected.expectedPaymentStatus||current.total_vnd!==expected.expectedTotalVnd)throw Object.assign(Error('Đơn '+current.order_number+' đã thay đổi. Tải lại trước khi xử lý hàng loạt.'),{status:409});
          const canTransition = transitions[current.status].includes(target) || (target === 'processing' && current.status === 'pending');
          if(!canTransition)throw Object.assign(Error('Đơn '+current.order_number+' không ở bước phù hợp. Các đơn cần cùng đủ điều kiện cho thao tác đã chọn.'),{status:409});
          const update={status:target};
          if(target==='completed'){
            const activeShip=(await client.query("SELECT status, cod_amount_vnd, cod_settlement_status FROM carrier_shipments WHERE order_id=$1 AND status<>'cancelled' ORDER BY created_at DESC LIMIT 1",[current.id])).rows[0];
            if(activeShip && activeShip.status!=='delivered'){
              throw Object.assign(Error('Đơn '+current.order_number+' có vận đơn hãng chưa xác nhận Đã giao hàng (delivered).'),{status:409});
            }

          }
          if(target==='completed'&&current.payment_status!=='paid'){
            if(!data.confirmReceived)throw Object.assign(Error('Xác nhận đã thu đủ tiền trước khi hoàn tất các đơn chưa thanh toán.'),{status:409});
            update.paymentStatus='paid';
          }
          changed.push(await applyOrderUpdate(client,expected.id,update,req.admin,{preLockedCodBatchKeys}));
        }
        return changed;
      });
      if (target === 'completed') {
        // REM-073: Offload bulk MISA e-invoice calls off the synchronous HTTP request lifecycle (bounded async background sweep)
        const completedPaidIds = result
          .filter((order) => order && order.status === 'completed' && order.paymentStatus === 'paid')
          .map((order) => order.id);
        if (completedPaidIds.length > 0) {
          setImmediate(() => {
            const { autoIssueForOrder } = require('./misa-einvoice');
            (async () => {
              const CONCURRENCY = 4;
              let idx = 0;
              const runNext = async () => {
                while (idx < completedPaidIds.length) {
                  const orderId = completedPaidIds[idx++];
                  try {
                    await autoIssueForOrder(pool, config, orderId, { fetcher: misaFetcher });
                  } catch (misaErr) {
                    require('./lib/logger').emitLog('warn', 'misa.bulk_auto_issue_failed', { orderId, message: misaErr?.message || '' });
                  }
                }
              };
              await Promise.all(Array.from({ length: Math.min(CONCURRENCY, completedPaidIds.length) }, runNext));
            })().catch(() => {});
          });
        }
      }
      invalidateTags(['orders', 'stock', 'finance']);
      try {
        const sse = require('./realtime-sse');
        for (const ord of result) {
          sse.publishAdminEvent('order:update', { orderId: ord.id, orderNumber: ord.orderNumber, status: ord.status, paymentStatus: ord.paymentStatus });
        }
      } catch (_) {}
      res.json({orders:result,targetStatus:target,message:'Đã cập nhật '+result.length+' đơn hàng.'});
    }catch(error){next(error);}
  });
  router.post('/gaeru_ceo/orders/:id/restore',requirePermission('orders.write'),requireUuidParam('id'),requireCsrf,rateLimit({...sharedStore(pool,config||{},'orders-restore'),windowMs:60000,limit:20,standardHeaders:'draft-8',legacyHeaders:false}),async(req,res,next)=>{
    try{const {restoreOrder,restorationSchema}=require('./order-restoration');const data=restorationSchema.parse(req.body);
      const order=await withTransaction(pool,client=>restoreOrder(client,{id:req.params.id,data,actor:req.admin,inventory:inventory||require('./inventory'),audit}));
      invalidateTags(['orders', `order:${req.params.id}`, 'stock']);
      res.json({order,message:order.alreadyRestored?'Yêu cầu đã được xử lý trước đó.':'Đã khôi phục đơn về Chờ xác nhận và giữ lại tồn kho. Chưa ghi nhận thanh toán hoặc gửi hàng.'});
    }catch(error){if(error instanceof z.ZodError)return res.status(400).json({error:'Nhập lý do, phiên bản và xác nhận đã đối chiếu chưa nhận tiền trước khi khôi phục.'});if(error.code==='23505')return res.status(409).json({error:'Mã yêu cầu khôi phục đã được dùng. Tải lại để kiểm tra trạng thái.'});if(error.status)return res.status(error.status).json({error:error.message});next(error);}
  });

    const handleOrderPermanentDelete = async (req, res, next) => {
    try {
      const adminPassword = req.body?.password;
      if (!adminPassword || typeof adminPassword !== 'string' || !adminPassword.trim()) {
        return res.status(400).json({ error: 'Vui lòng nhập mật khẩu quản trị viên để xác thực xóa vĩnh viễn đơn hàng.' });
      }
      const { deleteOrderPermanently } = require('./order-deletion');
      const { verifyAdminStepUp } = require('./audit-fixes/admin-reauth');
      const authRes = await verifyAdminStepUp(req, pool, config, async client => ({
        deleted: await deleteOrderPermanently(client, req.params.id, {
          actor: req.admin,
          inventory: inventory || require('./inventory')
        })
      }));
      const deleted = authRes?.deleted;
      if (!deleted) return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
      invalidateTags(['orders', `order:${req.params.id}`, 'stock']);
      try {
        require('./realtime-sse').publishAdminEvent('order:delete', {
          orderId: req.params.id,
          orderNumber: deleted.order_number
        });
      } catch (_) {}
      res.json({
        id: req.params.id,
        orderNumber: deleted.order_number,
        message: 'Đã xóa vĩnh viễn đơn hàng ' + (deleted.order_number || req.params.id) + ' khỏi hệ thống và loại khỏi dữ liệu doanh số.'
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  };
  router.post('/gaeru_ceo/orders/:id/permanent-delete', requirePermission('orders.permanent_delete'), requireUuidParam('id'), requireCsrf, rateLimit({ ...sharedStore(pool, config || {}, 'orders-perm-delete'), windowMs: 60000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false }), handleOrderPermanentDelete);
  router.delete('/gaeru_ceo/orders/:id', requirePermission('orders.permanent_delete'), requireUuidParam('id'), requireCsrf, rateLimit({ ...sharedStore(pool, config || {}, 'orders-perm-delete'), windowMs: 60000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false }), handleOrderPermanentDelete);

  router.patch("/gaeru_ceo/orders/:id", (req, res, next) => {
    const perms = req.admin?.permissions;
    const allowed = req.admin?.role === "owner" || (Array.isArray(perms) && (perms.includes("*") || perms.includes("orders.write") || perms.includes("payments.write")));
    if (!allowed) return res.status(403).json({ error: "Tài khoản không có quyền cập nhật đơn hàng hoặc thanh toán." });
    return next();
  }, requireUuidParam("id"), requireCsrf, async (req, res, next) => {
    try {
      const parsed = orderUpdateSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Cập nhật đơn hàng chưa hợp lệ.", details: parsed.error.issues });
      const update = parsed.data;
      const result = await updateOrder(pool, req.params.id, update, req.admin);
      if (!result) return res.status(404).json({ error: "Không tìm thấy đơn hàng." });
      invalidateTags(['orders', `order:${req.params.id}`, 'stock']);
      if (result.status === 'completed' && result.paymentStatus === 'paid') {
        try {
          const { autoIssueForOrder } = require('./misa-einvoice');
          await autoIssueForOrder(pool, config, req.params.id, { fetcher: misaFetcher });
        } catch (misaErr) {
          console.error('MISA auto-issue error for order %s: %s', req.params.id, misaErr.message);
        }
      }
      try {
        require('./realtime-sse').publishAdminEvent('order:update', {
          orderId: req.params.id,
          orderNumber: result?.orderNumber,
          status: result?.status,
          paymentStatus: result?.paymentStatus
        });
      } catch (_) {}
      res.json({ order: result });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code === '23505') {
        return res.status(409).json({ error: 'Đơn hàng này hoặc chứng từ đối soát đã được ghi nhận trong hệ thống.' });
      }
      if (error.code === '23514') {
        return res.status(409).json({ error: 'Thông tin đối soát không thỏa mãn điều kiện an toàn.' });
      }
      next(error);
    }
  });

  router.get("/gaeru_ceo/settings", requirePermission("settings.read"), async (req, res) => {
    const settings = await getSettings(pool, ["shipping_note", "shipping_rates", "ga_measurement_id"]);
    res.json({
      ...settings,
      ga_measurement_id: (typeof settings.ga_measurement_id === "string" && settings.ga_measurement_id.trim())
        ? settings.ga_measurement_id.trim()
        : (config?.GA_MEASUREMENT_ID || ""),
      paymentMethods: (req.paymentChannels?.methods || ["cod"]).filter(method => activeChannelIds.includes(method))
    });
  });

  router.put("/gaeru_ceo/settings", requirePermission("settings.write"), requireCsrf, async (req, res) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Cài đặt chưa hợp lệ.", details: parsed.error.issues });
    const settings = {
      shipping_note: parsed.data.shippingNote,
      shipping_rates: Object.fromEntries(Object.entries(parsed.data.shippingRates).map(([k, v]) => [/^toàn\s*quốc$/iu.test(k.trim()) ? 'Toàn quốc' : k.trim(), v]))
    };
    if (parsed.data.gaMeasurementId !== undefined) {
      const isOwnerBootstrap = req.admin?.role === "owner" && req.admin?.source === "bootstrap";
      if (!isOwnerBootstrap) {
        return res.status(403).json({
          error: "Chỉ tài khoản Chủ sở hữu hệ thống (Owner bootstrap) mới có quyền thay đổi Google Analytics Measurement ID."
        });
      }
      settings.ga_measurement_id = parsed.data.gaMeasurementId.trim();
    }
    await withTransaction(pool, async (client) => {
      for (const [key, value] of Object.entries(settings)) {
        await client.query(
          `INSERT INTO store_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, now())
           ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value, updated_at=now()`,
          [key, JSON.stringify(value)]
        );
      }
      await audit(client, { actor: req.admin, action: "settings.update", entityType: "store_settings", after: settings });
    });
    try { require('./shipping-management').invalidateShippingQuoteCache(); } catch (_) {}
    invalidateStoreConfigCache();
    invalidateTags(['store-config', 'settings'], { immediate: true });
    res.json({ settings: {
      shippingNote: settings.shipping_note,
      shippingRates: settings.shipping_rates,
      ...(settings.ga_measurement_id !== undefined ? { gaMeasurementId: settings.ga_measurement_id } : {})
    } });
  });

  router.get("/gaeru_ceo/google-analytics", async (req, res) => {
    const isOwnerBootstrap = (req.admin?.role === "owner" && req.admin?.source === "bootstrap");
    if (!isOwnerBootstrap) {
      return res.status(403).json({ error: "Chỉ tài khoản Chủ sở hữu hệ thống (Owner bootstrap) mới có quyền truy cập cấu hình Google Analytics." });
    }
    const settings = await getSettings(pool, ["ga_measurement_id"]);
    const hasDb = settings.ga_measurement_id !== undefined;
    const dbValue = typeof settings.ga_measurement_id === "string" ? settings.ga_measurement_id.trim() : "";
    const envValue = (config?.GA_MEASUREMENT_ID || "").trim();
    const gaMeasurementId = hasDb ? dbValue : envValue;
    const source = hasDb ? (dbValue ? "database" : "disabled") : (envValue ? "environment" : "none");
    res.json({
      gaMeasurementId,
      configured: Boolean(gaMeasurementId),
      source
    });
  });

  router.put("/gaeru_ceo/google-analytics", requireCsrf, async (req, res) => {
    const isOwnerBootstrap = (req.admin?.role === "owner" && req.admin?.source === "bootstrap");
    if (!isOwnerBootstrap) {
      return res.status(403).json({ error: "Chỉ tài khoản Chủ sở hữu hệ thống (Owner bootstrap) mới có quyền cập nhật cấu hình Google Analytics." });
    }
    const gaSchema = z.object({
      gaMeasurementId: z.string().trim().regex(/^G-[A-Z0-9]+$/i).optional().or(z.literal(""))
    });
    const parsed = gaSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Measurement ID không hợp lệ (định dạng G-XXXXXXXXXX).", details: parsed.error.issues });
    const gaMeasurementId = parsed.data.gaMeasurementId ? parsed.data.gaMeasurementId.trim() : "";
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO store_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value, updated_at=now()`,
        ["ga_measurement_id", JSON.stringify(gaMeasurementId)]
      );
      await audit(client, { actor: req.admin, action: "settings.analytics.update", entityType: "store_settings", after: { gaMeasurementId } });
    });
    invalidateStoreConfigCache();
    invalidateTags(['store-config', 'settings'], { immediate: true });
    res.json({
      message: gaMeasurementId ? "Đã lưu Google Analytics Measurement ID." : "Đã gỡ Google Analytics Measurement ID.",
      gaMeasurementId,
      configured: Boolean(gaMeasurementId)
    });
  });

  return router;
}

const productSchema = z.object({
  slug: z.string().trim().min(2).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  name: z.string().trim().min(2).max(160),
  category: z.enum(["audio", "video", "accessory"]),
  descriptor: z.string().trim().max(160).default(""),
  description: z.string().trim().default(""),
  imageUrl: z.string().trim().regex(/^(?:\/assets\/products\/[a-zA-Z0-9._-]+|\/api\/catalog-images\/[0-9a-f-]{36})$/),
  imageAlt: z.string().trim().max(250).default(""),
  active: z.boolean().default(false),
  sortOrder: z.number().int().min(-1000).max(10000).default(0),
  shopeeUrl: require("./product-workspace").marketplaceUrlField("shopee", "Đường dẫn Shopee không hợp lệ."),
  tiktokShopUrl: require("./product-workspace").marketplaceUrlField("tiktok", "Đường dẫn TikTok Shop không hợp lệ.")
});

const variantSchema = z.object({
  sku: z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/),
  name: z.string().trim().min(1).max(160),
  options: z.record(z.string(), z.string()).default({}),
  priceVnd: z.number().int().min(0).max(20_000_000),
  stockQuantity: z.number().int().min(0).max(1_000_000),
  active: z.boolean().default(false)
});

const orderUpdateSchema = z.object({
  status: z.enum(["pending", "confirmed", "processing", "shipped", "completed", "cancelled"]).optional(),
  paymentStatus: z.enum(["pending", "paid"]).optional(),
  shippingFeeVnd: z.number().int().min(0).max(1_000_000_000).optional(),
  warehouseId: z.string().uuid().optional(),
  confirmReceived: z.boolean().optional(),
  confirmDelivered: z.boolean().optional(),
  cancelActiveWaybill: z.boolean().optional(),
  reconciliationRef: z.string().trim().max(100).optional(),
  paymentNote: z.string().trim().max(255).optional(),
  manualRefund: z.object({
    amountVnd: z.number().int().min(1).max(2_000_000_000),
    method: z.enum(["cash", "bank_transfer"]),
    reference: z.string().trim().min(4).max(160),
    confirmedSent: z.literal(true)
  }).strict().optional()
}).refine((value) => Object.keys(value).length > 0);

const settingsSchema = z.object({
  shippingNote: z.string().trim().max(1000),
  shippingRates: z.record(
    z.string().trim().min(2).max(120).regex(/^[\p{L}\p{N} .’'-]+$/u),
    z.number().int().min(0).max(1_000_000_000)
  ).default({}).superRefine((rates, context) => {
    if (Object.keys(rates).length > 100) {
      context.addIssue({ code: "custom", message: "Chỉ cấu hình tối đa 100 tỉnh/thành phố." });
    }
    const provinceNames = new Set();
    for (const province of Object.keys(rates)) {
      const normalized = province.normalize("NFC").toLocaleLowerCase("vi");
      if (provinceNames.has(normalized)) {
        context.addIssue({ code: "custom", path: [province], message: "Tỉnh/thành phố không được trùng tên." });
      }
      provinceNames.add(normalized);
    }
  }),
  gaMeasurementId: z.string().trim().regex(/^G-[A-Z0-9]+$/i).optional().or(z.literal(""))
});

function requireUuidParam(name) {
  return (req, res, next) => {
    const val = req.params[name];
    if (typeof val !== "string" || !uuidPattern.test(val)) {
      return res.status(400).json({ error: "Mã định danh không hợp lệ." });
    }
    next();
  };
}

module.exports = { createStoreApi, loadProducts, transitions, orderSchema, productSchema, variantSchema, settingsSchema, releaseCheckoutIntent, releaseExpiredCheckoutIntents };
