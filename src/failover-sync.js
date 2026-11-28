'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withTransaction } = require('./db');
const inventory = require('./inventory');

class FailoverSyncManager {
  constructor(config = {}, pool = null) {
    this.config = config;
    this.pool = pool;
    this.role = process.env.SERVER_ROLE || config.SERVER_ROLE || 'standby';
    this.primaryDomain = process.env.PRIMARY_DOMAIN || config.PRIMARY_DOMAIN || 'gaeru.com';
    this.primaryApiBase = process.env.PRIMARY_API_BASE || config.PRIMARY_API_BASE || `https://${this.primaryDomain}`;
    const intervalHours = Number(process.env.AUTO_SYNC_INTERVAL_HOURS || config.AUTO_SYNC_INTERVAL_HOURS || 6);
    this.autoSyncHours = Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours : 6;
    this.healthCheckInFlight = null;
    
    this.state = {
      role: this.role, // 'standby' | 'primary'
      primaryDomain: this.primaryDomain,
      primaryApiBase: this.primaryApiBase,
      isPromoted: this.role === 'primary',
      status: 'idle', // 'idle' | 'syncing' | 'error'
      lastSyncTime: null,
      lastSyncStats: null,
      lastError: null,
      primaryHealth: {
        online: null,
        latencyMs: null,
        statusCode: null,
        checkedAt: null
      }
    };

    // Persist failover state outside repo root (DATA_DIR / MEDIA_ROOT parent / OS temp)
    const stateDir = config.DATA_DIR || process.env.DATA_DIR
      || (process.env.MEDIA_ROOT ? path.dirname(process.env.MEDIA_ROOT) : null)
      || require('node:os').tmpdir();
    this.stateFilePath = config.FAILOVER_STATE_PATH || process.env.FAILOVER_STATE_PATH
      || path.join(stateDir, 'gaeru-failover-state.json');
    try { fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true, mode: 0o700 }); } catch (_) {}
    this.loadState();
  }

  loadState() {
    try {
      const explicitRole = process.env.SERVER_ROLE || this.config.SERVER_ROLE;
      if (fs.existsSync(this.stateFilePath)) {
        const raw = fs.readFileSync(this.stateFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed.lastSyncTime) this.state.lastSyncTime = parsed.lastSyncTime;
        if (parsed.lastError) {
          this.state.lastError = parsed.lastError;
          this.state.status = 'error';
        }
        if (parsed.lastSyncStats) this.state.lastSyncStats = parsed.lastSyncStats;
        if (!explicitRole && parsed.role) {
          this.state.role = parsed.role;
          this.state.isPromoted = parsed.role === 'primary';
        }
      }
    } catch (_) {}
  }

  saveState() {
    try {
      const tmpPath = `${this.stateFilePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, JSON.stringify({
        role: this.state.role,
        lastError: this.state.lastError,
        lastSyncTime: this.state.lastSyncTime,
        lastSyncStats: this.state.lastSyncStats
      }, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.stateFilePath);
    } catch (_) {}
  }

  getStatus() {
    const now = Date.now();
    const syncTime = Date.parse(this.state.lastSyncTime || '');
    const syncAgeMs = Number.isFinite(syncTime) && syncTime <= now ? now - syncTime : null;
    const maxSyncAgeMs = this.autoSyncHours * 3600000;
    const syncFresh = syncAgeMs !== null && syncAgeMs <= maxSyncAgeMs;
    const healthAgeMs = now - Date.parse(this.state.primaryHealth.checkedAt || '');
    const healthFresh = Number.isFinite(healthAgeMs) && healthAgeMs >= 0 && healthAgeMs <= 60000;
    const primaryReady = healthFresh && this.state.primaryHealth.online === true;
    const catalogReady = syncFresh && this.state.status === 'idle' && !this.state.lastError;
    return {
      ok: true,
      role: this.state.role,
      isPromoted: this.state.isPromoted,
      primaryDomain: this.primaryDomain,
      primaryApiBase: this.primaryApiBase,
      status: this.state.status,
      lastSyncTime: this.state.lastSyncTime,
      lastSyncStats: this.state.lastSyncStats,
      lastError: this.state.lastError,
      primaryHealth: { ...this.state.primaryHealth, fresh: healthFresh },
      syncAgeMs, maxSyncAgeMs,
      syncState: syncAgeMs === null ? 'not_measured' : syncFresh ? 'fresh' : 'stale',
      catalogReady,
      syncScope: ['public_catalog', 'public_settings'],
      // Catalog sync does not replicate orders, customer accounts or payments.
      readyForTraffic: this.state.role === 'primary' && primaryReady,
      trafficReadiness: this.state.role === 'standby' ? 'not_verified' : !healthFresh ? 'not_measured' : primaryReady ? 'ready' : 'unavailable',
      timestamp: new Date().toISOString()
    };
  }

  async refreshStatus() {
    if (!this.getStatus().primaryHealth.fresh && !this.healthCheckInFlight) {
      this.healthCheckInFlight = this.checkPrimaryHealth({ fetcher: this.config.failoverHealthFetcher || fetch }).finally(() => { this.healthCheckInFlight = null; });
    }
    if (this.healthCheckInFlight) await this.healthCheckInFlight;
    return this.getStatus();
  }

  async checkPrimaryHealth({ fetcher = fetch } = {}) {
    const start = Date.now();
    try {
      const url = new URL('/readyz', this.primaryApiBase);
      const res = await fetcher(url, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(6000)
      });
      const latencyMs = Date.now() - start;
      const online = res.status === 200;
      this.state.primaryHealth = {
        online,
        statusCode: res.status,
        latencyMs,
        checkedAt: new Date().toISOString()
      };
      return this.state.primaryHealth;
    } catch (e) {
      const latencyMs = Date.now() - start;
      this.state.primaryHealth = {
        online: false,
        statusCode: null,
        latencyMs,
        error: e.message,
        checkedAt: new Date().toISOString()
      };
      return this.state.primaryHealth;
    }
  }

  async syncFromPrimary({ fetcher = fetch } = {}) {
    if (this.state.status === 'syncing') {
      return { ok: false, error: 'Tiến trình đồng bộ đang chạy.' };
    }

    this.state.status = 'syncing';
    this.state.lastError = null;

    try {
      const stats = {
        productsCount: 0,
        settingsSynced: false,
        syncedAt: new Date().toISOString()
      };

      if (!this.pool) throw new Error('Chưa có cơ sở dữ liệu để đồng bộ.');
      // Read both snapshots before opening a transaction. No partial catalog or
      // stock update is committed if either request or any inventory check fails.
      const MAX_SYNC_BYTES = 10 * 1024 * 1024;
      const readBoundedJson = async (response, label) => {
        const declaredLength = Number(response.headers?.get?.('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > MAX_SYNC_BYTES) {
          throw new Error(`Phản hồi ${label} từ máy chủ chính vượt giới hạn kích thước cho phép.`);
        }
        if (typeof response.text === 'function') {
          const text = await response.text();
          if (Buffer.byteLength(text, 'utf8') > MAX_SYNC_BYTES) {
            throw new Error(`Phản hồi ${label} từ máy chủ chính vượt giới hạn kích thước cho phép.`);
          }
          return JSON.parse(text);
        }
        const parsed = await response.json();
        if (Buffer.byteLength(JSON.stringify(parsed || {}), 'utf8') > MAX_SYNC_BYTES) {
          throw new Error(`Phản hồi ${label} từ máy chủ chính vượt giới hạn kích thước cho phép.`);
        }
        return parsed;
      };
      const [prodRes, setRes] = await Promise.all([
        fetcher(`${this.primaryApiBase}/api/products`, {
          redirect: 'error',
          signal: AbortSignal.timeout(10000)
        }),
        fetcher(`${this.primaryApiBase}/api/settings/public`, {
          redirect: 'error',
          signal: AbortSignal.timeout(8000)
        })
      ]);
      if (!prodRes.ok || !setRes.ok) throw new Error(`Đồng bộ thất bại: HTTP ${!prodRes.ok ? prodRes.status : setRes.status}`);
      const [prodData, settings] = await Promise.all([
        readBoundedJson(prodRes, 'products'),
        readBoundedJson(setRes, 'settings')
      ]);
      const products = Array.isArray(prodData) ? prodData : prodData?.products;
      if (!Array.isArray(products) || !settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error('Dữ liệu đồng bộ từ máy chủ chính không hợp lệ.');
      }
      const protectEmptyCatalog = Boolean(
        this.config.PROTECT_EMPTY_CATALOG_SYNC === true ||
        (this.config.NODE_ENV === 'production' && this.config.ALLOW_EMPTY_CATALOG_SYNC !== true)
      );
      if (products.length === 0 && protectEmptyCatalog) {
        throw new Error('Máy chủ chính trả về danh mục sản phẩm rỗng; hủy đồng bộ để bảo vệ toàn vẹn danh mục dự phòng.');
      }
      const actor = { username: 'failover-sync', source: 'system', fullName: 'Đồng bộ máy chủ dự phòng' };
      await withTransaction(this.pool, async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('gaeru:failover-catalog-sync'))");
        const seenProductIds = [];
        for (const p of [...products].sort((a, b) => String(a?.slug).localeCompare(String(b?.slug)))) {
          if (!p?.slug || !p.name || !Array.isArray(p.variants)) throw new Error('Sản phẩm đồng bộ không hợp lệ.');
          const category = ['audio', 'video', 'accessory'].includes(p.category) ? p.category : 'audio';
          const prodActive = p.active === undefined ? true : Boolean(p.active);
          const prodRow = (await client.query(`
            INSERT INTO products (slug, name, category, descriptor, description, image_url, image_alt, active, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
            ON CONFLICT (slug) DO UPDATE
            SET name = EXCLUDED.name,
                category = EXCLUDED.category,
                descriptor = EXCLUDED.descriptor,
                description = EXCLUDED.description,
                image_url = EXCLUDED.image_url,
                image_alt = EXCLUDED.image_alt,
                active = EXCLUDED.active,
                updated_at = NOW()
            RETURNING id;
          `, [
            p.slug,
            p.name,
            category,
            p.descriptor || '',
            p.description || '',
            p.imageUrl || p.image_url || '',
            p.imageAlt || p.image_alt || '',
            prodActive
          ])).rows[0];

          const productId = prodRow.id;
          seenProductIds.push(productId);
          const seenVariantIds = [];
          for (const v of [...p.variants].sort((a, b) => String(a?.sku).localeCompare(String(b?.sku)))) {
            const quantity = Number(v?.stockQuantity ?? v?.stock_quantity ?? 0);
            const price = Number(v?.originalPriceVnd ?? v?.priceVnd ?? v?.price_vnd ?? 0);
            if (!v?.sku || !v.name || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1_000_000_000 ||
                !Number.isSafeInteger(price) || price < 0 || price > 2_000_000_000) {
              throw new Error('Giá hoặc tồn kho đồng bộ không hợp lệ.');
            }
            const variantActive = v.active === undefined ? true : Boolean(v.active);
            const variant = (await client.query(`
              INSERT INTO product_variants (product_id, sku, name, options, price_vnd, stock_quantity, active, updated_at)
              VALUES ($1, $2, $3, $4, $5, 0, $6, NOW())
              ON CONFLICT (sku) DO UPDATE
              SET name = EXCLUDED.name,
                  options = EXCLUDED.options,
                  price_vnd = EXCLUDED.price_vnd,
                  active = EXCLUDED.active,
                  updated_at = NOW()
              RETURNING id, product_id, stock_quantity;
            `, [productId, v.sku, v.name, JSON.stringify(v.options || {}), price, variantActive])).rows[0];
            if (variant.product_id !== productId) throw new Error('SKU đồng bộ thuộc sản phẩm khác; cần đối soát trước khi đồng bộ.');
            seenVariantIds.push(variant.id);
            // Preserve local IDs and inventory history. Initialize new (or legacy
            // unallocated) stock, then record a normal ledger adjustment so the
            // aggregate and warehouse balances agree.
            await inventory.initializeVariantStock(client, { variantId: variant.id, quantity: variant.stock_quantity, actor });
            await inventory.setVariantStock(client, { variantId: variant.id, quantity, actor, reason: 'Đối chiếu tồn khả dụng từ máy chủ chính' });
          }
          if (seenVariantIds.length > 0) {
            await client.query(
              'UPDATE product_variants SET active = false, updated_at = NOW() WHERE product_id = $1 AND active = true AND NOT (id = ANY($2::uuid[]))',
              [productId, seenVariantIds]
            );
          } else {
            await client.query(
              'UPDATE product_variants SET active = false, updated_at = NOW() WHERE product_id = $1 AND active = true',
              [productId]
            );
          }
        }
        await client.query(
          'UPDATE products SET active = false, updated_at = NOW() WHERE active = true AND NOT (id = ANY($1::uuid[]))',
          [seenProductIds]
        );
        await client.query(`
          INSERT INTO store_settings (setting_key, setting_value, updated_at)
          VALUES ('public_config', $1::jsonb, NOW())
          ON CONFLICT (setting_key) DO UPDATE
          SET setting_value = EXCLUDED.setting_value, updated_at = NOW();
        `, [JSON.stringify(settings)]);
        const mappedSettings = [
          ['shipping_rates', settings.shippingRates ?? settings.shipping_rates],
          ['shipping_note', settings.shippingNote ?? settings.shipping_note],
          ['ga_measurement_id', settings.gaMeasurementId ?? settings.ga_measurement_id]
        ];
        for (const [sKey, sVal] of mappedSettings) {
          if (sVal !== undefined) {
            await client.query(
              `INSERT INTO store_settings (setting_key, setting_value, updated_at)
               VALUES ($1, $2::jsonb, NOW())
               ON CONFLICT (setting_key) DO UPDATE
               SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
              [sKey, JSON.stringify(sVal)]
            );
          }
        }
      });
      stats.productsCount = products.length;
      stats.settingsSynced = true;
      try { require('./cache').invalidateTags(['catalog', 'product:list', 'store-config', 'settings'], { immediate: true }); } catch (_) {}

      this.state.status = 'idle';
      this.state.lastSyncTime = stats.syncedAt;
      this.state.lastSyncStats = stats;
      this.saveState();

      return {
        ok: true,
        message: 'Đồng bộ dữ liệu từ máy chủ chính thành công.',
        stats
      };
    } catch (e) {
      this.state.status = 'error';
      this.state.lastError = e.message;
      this.saveState();
      return { ok: false, error: e.message };
    }
  }

  setPool(pool) {
    if (pool) this.pool = pool;
    return this;
  }

  startBackgroundSync({ pool = null, fetcher = fetch } = {}) {
    if (pool) this.pool = pool;
    this.stopBackgroundSync();
    if (this.state.role !== 'standby') return () => this.stopBackgroundSync();
    const intervalMs = Math.max(60000, Math.round(this.autoSyncHours * 3600000));
    this._bgTimer = setInterval(() => {
      if (this.state.role === 'standby' && this.state.status !== 'syncing') {
        void this.syncFromPrimary({ fetcher }).catch(() => {});
      }
    }, intervalMs);
    this._bgTimer?.unref?.();
    return () => this.stopBackgroundSync();
  }

  stopBackgroundSync() {
    if (this._bgTimer) {
      clearInterval(this._bgTimer);
      this._bgTimer = null;
    }
  }

  promoteToPrimary() {
    this.state.role = 'primary';
    this.state.isPromoted = true;
    this.saveState();
    return {
      ok: true,
      role: 'primary',
      message: 'Đã kích hoạt máy chủ dự phòng GAERU trở thành Máy Chủ Chính (Active Primary).'
    };
  }

  demoteToStandby() {
    this.state.role = 'standby';
    this.state.isPromoted = false;
    this.saveState();
    return {
      ok: true,
      role: 'standby',
      message: 'Đã chuyển máy chủ dự phòng GAERU về chế độ Máy Chủ Dự Phòng Thường Trực (Hot Standby Failover).'
    };
  }
}

let instance = null;

function getFailoverSync(config, pool) {
  if (!instance) {
    instance = new FailoverSyncManager(config, pool);
  }
  return instance;
}

module.exports = {
  FailoverSyncManager,
  getFailoverSync
};
