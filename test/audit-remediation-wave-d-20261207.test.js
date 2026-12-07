'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase } = require('../src/migrate');
const { withTransaction } = require('../src/db');

async function createTestPool(t) {
  const db = await PGlite.create();
  let queue = Promise.resolve();
  async function lock() {
    const prev = queue;
    let release;
    queue = new Promise((r) => { release = r; });
    await prev;
    return release;
  }
  async function execQuery(sql, params) {
    if (!params && sql.includes(';')) {
      const res = (await db.exec(sql)).at(-1);
      return { ...res, rows: res?.rows || [], rowCount: res?.affectedRows ?? res?.rows?.length ?? 0 };
    }
    const res = await db.query(sql, params);
    return { ...res, rows: res?.rows || [], rowCount: res?.affectedRows ?? res?.rows?.length ?? 0 };
  }
  const pool = {
    async query(sql, params) {
      const release = await lock();
      try { return await execQuery(sql, params); } finally { release(); }
    },
    async connect() {
      const release = await lock();
      return { query: execQuery, release };
    },
    async end() { await db.close(); }
  };
  await migrateDatabase(pool);
  t.after(async () => { await db.close(); });
  return pool;
}

async function startServer(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('MP-RESTOCK-02: repeated CANCELLED syncs after SHIPPED/COMPLETED/RETURNED or legacy unknown handover NEVER auto-restock', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { ingestMarketplaceOrder } = require('../src/omnichannel-sync');

  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('mic-mp02','Micro MP02','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'MIC-MP02','Std',450000,20,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,20)", [mainWh.id, variant.id]);
  await pool.query("INSERT INTO marketplace_sku_mappings(channel,shop_id,external_sku,variant_id) VALUES('shopee','SHOP-D','EXT-MP02',$1)", [variant.id]);

  // 1. Pre-handover cancel: PROCESSING -> CANCELLED repeated 10x -> restores ONCE only
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP02-PRE', rawStatus: 'PROCESSING', items: [{ externalSku: 'EXT-MP02', quantity: 2 }] },
    autoDeductStock: true
  }));
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 18);
  for (let i = 0; i < 10; i++) {
    await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
      channel: 'shopee', shopId: 'SHOP-D',
      order: { externalOrderId: 'MP02-PRE', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP02', quantity: 2 }] },
      autoDeductStock: true
    }));
  }
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 20);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM inventory_movements WHERE reference_id='MP02-PRE' AND movement_type='sale_release'")).rows[0].n, 1);

  // 2. SHIPPED -> CANCELLED -> CANCELLED (5 repeated syncs!) -> MUST NEVER auto-restock!
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP02-SHIP-CANCEL', rawStatus: 'SHIPPED', items: [{ externalSku: 'EXT-MP02', quantity: 3 }] },
    autoDeductStock: true
  }));
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 17);
  for (let i = 0; i < 5; i++) {
    const res = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
      channel: 'shopee', shopId: 'SHOP-D',
      order: { externalOrderId: 'MP02-SHIP-CANCEL', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP02', quantity: 3 }] },
      autoDeductStock: true
    }));
    assert.equal(res.status, 'cancelled');
    assert.equal(res.handover_state, 'handed_over');
    assert.ok(res.ever_shipped_at);
    assert.equal(res.stock_reversed, false);
  }
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 17);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM inventory_movements WHERE reference_id='MP02-SHIP-CANCEL' AND movement_type='sale_release'")).rows[0].n, 0);

  // 3. COMPLETED -> CANCELLED -> CANCELLED -> NEVER auto-restocks!
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP02-COMP-CANCEL', rawStatus: 'COMPLETED', items: [{ externalSku: 'EXT-MP02', quantity: 2 }] },
    autoDeductStock: true
  }));
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 15);
  for (let i = 0; i < 3; i++) {
    const res = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
      channel: 'shopee', shopId: 'SHOP-D',
      order: { externalOrderId: 'MP02-COMP-CANCEL', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP02', quantity: 2 }] },
      autoDeductStock: true
    }));
    assert.equal(res.handover_state, 'handed_over');
    assert.equal(res.stock_reversed, false);
  }
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 15);

  // 4. SHIPPED -> RETURNED -> CANCELLED -> NEVER auto-restocks!
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP02-SHIP-RET-CAN', rawStatus: 'SHIPPED', items: [{ externalSku: 'EXT-MP02', quantity: 1 }] },
    autoDeductStock: true
  }));
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP02-SHIP-RET-CAN', rawStatus: 'RETURNED', items: [{ externalSku: 'EXT-MP02', quantity: 1 }] },
    autoDeductStock: true
  }));
  const afterRetCan = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP02-SHIP-RET-CAN', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP02', quantity: 1 }] },
    autoDeductStock: true
  }));
  assert.equal(afterRetCan.handover_state, 'handed_over');
  assert.equal(afterRetCan.stock_reversed, false);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 14);

  // 5. Legacy order with handover_state='unknown' (deducted, unreversed) -> NEVER auto-restocks on CANCELLED!
  await pool.query(
    `INSERT INTO marketplace_orders(channel,shop_id,external_order_id,order_date,status,items,stock_deducted,stock_reversed,handover_state)
     VALUES('shopee','SHOP-D','MP02-LEGACY-UNK',CURRENT_DATE,'cancelled',$1::jsonb,true,false,'unknown')`,
    [JSON.stringify([{ externalSku: 'EXT-MP02', variantId: variant.id, quantity: 2, deductedQuantity: 2 }])]
  );
  const legacyRes = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP02-LEGACY-UNK', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP02', quantity: 2 }] },
    autoDeductStock: true
  }));
  assert.equal(legacyRes.handover_state, 'unknown');
  assert.equal(legacyRes.stock_reversed, false);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 14);
});

test('MP-RESTOCK-03: internal reversal_metadata survives subsequent provider syncs and ignores provider-spoofed _reversal keys', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { ingestMarketplaceOrder, createOmnichannelSync } = require('../src/omnichannel-sync');

  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('mic-mp03','Micro MP03','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'MIC-MP03','Std',500000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10)", [mainWh.id, variant.id]);
  await pool.query("INSERT INTO marketplace_sku_mappings(channel,shop_id,external_sku,variant_id) VALUES('shopee','SHOP-D','EXT-MP03',$1)", [variant.id]);

  // Deduct on SHIPPED, then transition to RETURNED (with hostile provider _reversal payload!)
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP03-ORD', rawStatus: 'SHIPPED', items: [{ externalSku: 'EXT-MP03', quantity: 2 }], rawPayload: { status: 'SHIPPED', _reversal: { forged: true } } },
    autoDeductStock: true
  }));
  const ordAfterReturn = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: { externalOrderId: 'MP03-ORD', rawStatus: 'RETURNED', items: [{ externalSku: 'EXT-MP03', quantity: 2 }], rawPayload: { status: 'RETURNED', _reversal: { spoofed: 'attacker' } } },
    autoDeductStock: true
  }));
  assert.equal(ordAfterReturn.reversal_metadata, null);
  assert.equal(ordAfterReturn.raw_payload._reversal, undefined, 'provider-spoofed _reversal must be stripped from raw_payload');

  // Manual reverse-stock via authorized HTTP route
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { csrfToken: 'csrf-mp03' };
    req.admin = { username: 'warehouse_mgr', permissions: ['marketplace.read', 'marketplace.write'] };
    next();
  });
  app.use('/api/gaeru_ceo', createOmnichannelSync(pool, {}).admin);
  const base = await startServer(t, app);

  const revRes = await fetch(`${base}/api/gaeru_ceo/marketplace/orders/${ordAfterReturn.id}/reverse-stock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-mp03' },
    body: JSON.stringify({ reason: 'Kiem nhap hang hoan dat chuan', receiptRef: 'GRN-MP03-88' })
  });
  assert.equal(revRes.status, 200);
  const revJson = await revRes.json();
  assert.equal(revJson.order.status, 'returned');
  assert.equal(revJson.order.reversal_metadata.receiptRef, 'GRN-MP03-88');
  assert.equal(revJson.order.reversal_metadata.reversedBy, 'warehouse_mgr');

  // Subsequent provider sync overwrites raw_payload with brand new provider payload -> MUST preserve reversal_metadata!
  const afterResync = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-D',
    order: {
      externalOrderId: 'MP03-ORD',
      rawStatus: 'RETURNED',
      items: [{ externalSku: 'EXT-MP03', quantity: 2 }],
      rawPayload: { status: 'RETURNED', syncBatch: 2, _reversal: { overwriteAttempt: true } }
    },
    autoDeductStock: true
  }));
  assert.equal(afterResync.raw_payload.syncBatch, 2);
  assert.equal(afterResync.raw_payload._reversal, undefined);
  assert.equal(afterResync.reversal_metadata.receiptRef, 'GRN-MP03-88');
  assert.equal(afterResync.reversal_metadata.reversedBy, 'warehouse_mgr');
  assert.equal(afterResync.reversal_metadata.originalStatus, 'returned');
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 10);
});

test('SHIP-INBOX-02: periodic leased worker defers unmatched webhooks, recovers expired leases, quarantines exhausted rows, and replays idempotently once shipment appears', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { handleCarrierWebhook, processNextCarrierWebhookInboxBatch, startCarrierWebhookInboxWorker } = require('../src/shipping-management');
  const { seal } = require('../src/totp');

  const webhookSecret = 'spx-inbox02-secret-key-2026-32ch';
  const cfg = { NODE_ENV: 'test', SESSION_SECRET: 'inbox02-session-secret-0123456789abcdef' };
  await pool.query(
    `INSERT INTO store_settings (setting_key, setting_value)
     VALUES ('private_admin:shipping_spx', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [JSON.stringify({ version: 1, cipher: seal(JSON.stringify({ enabled: true, accountId: 'SHOP-INBOX02', secret: 'tok', webhookSecret }), cfg.SESSION_SECRET) })]
  );

  const sign = (body) => createHmac('sha256', webhookSecret).update(Buffer.from(JSON.stringify(body))).digest('hex');

  // 1. Authenticated webhook arrives before carrier_shipments exists -> queued pending in inbox
  const payload = {
    event_id: 'EVT-INBOX02-1',
    tracking_number: 'SPX-INBOX02-001',
    status: 'Delivered',
    timestamp: '2026-12-05T12:00:00Z',
    delivered_time: '2026-12-05T11:45:00Z'
  };
  const qRes = await handleCarrierWebhook(pool, cfg, 'spx', payload, {
    headers: { 'x-webhook-signature': sign(payload) },
    rawBody: Buffer.from(JSON.stringify(payload))
  });
  assert.equal(qRes.queued, true);
  assert.ok(qRes.inboxId);

  // 2. Worker runs while shipment STILL does not exist -> defers with backoff & attempts=1
  const w1 = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(w1.claimed, 1);
  assert.equal(w1.deferred, 1);
  assert.equal(w1.replayed, 0);
  const afterDefer = (await pool.query('SELECT status, attempts, lease_token, last_error, next_attempt_at FROM carrier_webhook_inbox WHERE id=$1', [qRes.inboxId])).rows[0];
  assert.equal(afterDefer.status, 'pending');
  assert.equal(afterDefer.attempts, 1);
  assert.equal(afterDefer.lease_token, null);
  assert.equal(afterDefer.last_error, 'SHIPMENT_NOT_FOUND_YET');

  // 3. Simulate worker crash (active lease_token with expired lease_until) AND shipment now committed!
  const ord = (await pool.query(
    `INSERT INTO orders(order_number,customer_name,phone,email,address,city,subtotal_vnd,shipping_fee_vnd,total_vnd,payment_method,payment_status,status,created_at)
     VALUES('GR-INBOX02-1','Khach Inbox','0912345678','inbox@example.test','10 Le Loi','TP HCM',500000,0,500000,'cod','pending','shipped','2026-12-01T00:00:00Z') RETURNING id`
  )).rows[0];
  const ship = (await pool.query(
    `INSERT INTO carrier_shipments(order_id,carrier_id,tracking_number,status,cod_amount_vnd,cod_settlement_status,created_at)
     VALUES($1,'spx','SPX-INBOX02-001','delivering',500000,'unsettled','2026-12-01T01:00:00Z') RETURNING id`,
    [ord.id]
  )).rows[0];
  await pool.query(
    `UPDATE carrier_webhook_inbox
        SET lease_token = 'crashed-worker-lease',
            lease_until = now() - interval '10 seconds',
            next_attempt_at = now() - interval '1 second'
      WHERE id = $1`,
    [qRes.inboxId]
  );

  // Worker reclaims expired lease, applies webhook atomically, and marks replayed!
  const w2 = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(w2.replayed, 1);
  const shipAfter = (await pool.query('SELECT status, delivered_at, delivered_at_source FROM carrier_shipments WHERE id=$1', [ship.id])).rows[0];
  assert.equal(shipAfter.status, 'delivered');
  assert.equal(shipAfter.delivered_at_source, 'carrier_event');
  assert.equal(new Date(shipAfter.delivered_at).toISOString(), '2026-12-05T11:45:00.000Z');
  const inboxAfter = (await pool.query('SELECT status, matched_shipment_id, lease_token FROM carrier_webhook_inbox WHERE id=$1', [qRes.inboxId])).rows[0];
  assert.equal(inboxAfter.status, 'replayed');
  assert.equal(inboxAfter.matched_shipment_id, ship.id);
  assert.equal(inboxAfter.lease_token, null);

  // 4. Exhausted unmatched webhook transitions to quarantined 'expired' with explicit error reason
  const orphanPayload = {
    event_id: 'EVT-INBOX02-ORPHAN',
    tracking_number: 'SPX-NEVER-EXISTS',
    status: 'Delivered',
    timestamp: '2026-12-05T12:00:00Z'
  };
  const qOrphan = await handleCarrierWebhook(pool, cfg, 'spx', orphanPayload, {
    headers: { 'x-webhook-signature': sign(orphanPayload) },
    rawBody: Buffer.from(JSON.stringify(orphanPayload))
  });
  await pool.query("UPDATE carrier_webhook_inbox SET attempts = 4, next_attempt_at = now() - interval '1 second' WHERE id = $1", [qOrphan.inboxId]);
  const w3 = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(w3.expired, 1);
  const orphanRow = (await pool.query('SELECT status, last_error FROM carrier_webhook_inbox WHERE id=$1', [qOrphan.inboxId])).rows[0];
  assert.equal(orphanRow.status, 'expired');
  assert.equal(orphanRow.last_error, 'SHIPMENT_NOT_FOUND_MAX_RETRIES');

  // 5. Periodic worker starts and stops cleanly
  const stopWorker = startCarrierWebhookInboxWorker(pool, cfg, { intervalMs: 60000 });
  await stopWorker();
});
