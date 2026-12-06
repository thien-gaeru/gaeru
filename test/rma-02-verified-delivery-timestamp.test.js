'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase } = require('../src/migrate');
const { seal } = require('../src/totp');
const {
  resolveVerifiedDeliveryEvent,
  handleCarrierWebhook,
  confirmCarrierPortalStatus
} = require('../src/shipping-management');
const {
  resolveVerifiedDeliveryTime,
  checkReturnEligibility
} = require('../src/order-after-sales');

async function createPool(t) {
  const db = await PGlite.create();
  t.after(() => db.close());
  async function rawQuery(sql, values) {
    const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
  }
  const pool = {
    query: rawQuery,
    async connect() {
      return { query: rawQuery, release() {} };
    }
  };
  await migrateDatabase(pool);
  return pool;
}

test('RMA-02 (RMA-D04/D05/D08): resolveVerifiedDeliveryEvent rejects unverified, future, pre-creation, and mismatched tracking timestamps; eligibility enforces exact 7-day boundary', () => {
  const nowMs = Date.parse('2026-12-07T10:00:00.000Z');
  const shipment = {
    tracking_number: 'VTP-100',
    created_at: '2026-12-01T00:00:00.000Z'
  };

  // Valid verified carrier event
  const ok = resolveVerifiedDeliveryEvent(shipment, {
    normalizedStatus: 'delivered',
    trackingNumber: 'VTP-100',
    eventTime: '2026-12-02T10:00:00.000Z',
    sourceVerified: true,
    nowMs
  });
  assert.deepEqual(ok, { deliveredAt: '2026-12-02T10:00:00.000Z', source: 'carrier_event' });

  // Unverified source rejected
  assert.equal(resolveVerifiedDeliveryEvent(shipment, {
    normalizedStatus: 'delivered', trackingNumber: 'VTP-100', eventTime: '2026-12-02T10:00:00.000Z', sourceVerified: false, nowMs
  }), null);

  // Mismatched tracking number rejected
  assert.equal(resolveVerifiedDeliveryEvent(shipment, {
    normalizedStatus: 'delivered', trackingNumber: 'VTP-OTHER', eventTime: '2026-12-02T10:00:00.000Z', sourceVerified: true, nowMs
  }), null);

  // Future timestamp (>5m skew) rejected
  assert.equal(resolveVerifiedDeliveryEvent(shipment, {
    normalizedStatus: 'delivered', trackingNumber: 'VTP-100', eventTime: '2026-12-07T11:00:00.000Z', sourceVerified: true, nowMs
  }), null);

  // Pre-creation timestamp rejected
  assert.equal(resolveVerifiedDeliveryEvent(shipment, {
    normalizedStatus: 'delivered', trackingNumber: 'VTP-100', eventTime: '2026-11-30T10:00:00.000Z', sourceVerified: true, nowMs
  }), null);

  // sync_fallback or last_synced_at-only returns DELIVERY_DATE_UNVERIFIED with Care+ path
  const syncFallbackRes = checkReturnEligibility({
    status: 'completed',
    delivered_at: new Date().toISOString(),
    delivered_at_source: 'sync_fallback'
  });
  assert.equal(syncFallbackRes.eligible, false);
  assert.equal(syncFallbackRes.code, 'DELIVERY_DATE_UNVERIFIED');
  assert.equal(syncFallbackRes.careUrl, '/care#care-request');

  const lastSyncedOnlyRes = checkReturnEligibility(
    { status: 'completed', delivered_at: null },
    null,
    null,
    { status: 'delivered', delivered_at: null, last_synced_at: new Date().toISOString() }
  );
  assert.equal(lastSyncedOnlyRes.eligible, false);
  assert.equal(lastSyncedOnlyRes.code, 'DELIVERY_DATE_UNVERIFIED');

  // Exact 7-day boundary checks
  const within7d = checkReturnEligibility({
    status: 'completed',
    delivered_at: new Date(Date.now() - (7 * 86400000 - 60000)).toISOString(),
    delivered_at_source: 'carrier_event'
  });
  assert.equal(within7d.eligible, true);

  const past7d = checkReturnEligibility({
    status: 'completed',
    delivered_at: new Date(Date.now() - (7 * 86400000 + 60000)).toISOString(),
    delivered_at_source: 'carrier_event'
  });
  assert.equal(past7d.eligible, false);
  assert.equal(past7d.code, 'RETURN_WINDOW_EXPIRED');
});

test('RMA-02 (RMA-D01/D02/D04/D09): delayed carrier webhook anchors delivered_at to carrier event time T (not sync time T+4d), stays immutable on replay, and tags missing timestamp as sync_fallback', async (t) => {
  const pool = await createPool(t);
  const config = { SESSION_SECRET: 'rma02-secret-key-at-least-32-chars-long' };
  const webhookSecret = 'viettel-rma02-secret';
  const encrypted = JSON.stringify({
    version: 1,
    cipher: seal(JSON.stringify({ secret: 'tok', webhookSecret }), config.SESSION_SECRET)
  });
  await pool.query("INSERT INTO store_settings(setting_key, setting_value) VALUES('private_admin:shipping_viettel', $1)", [encrypted]);

  // Order 1: Created 10 days ago, delivered 8 days ago (past 7-day window!), synced TODAY via webhook with ORDER_STATUSDATE
  const created10dAgo = new Date(Date.now() - 10 * 86400000);
  const delivered8dAgo = new Date(Date.now() - 8 * 86400000);
  const ord1 = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, created_at)
     VALUES('GR-RMA02-01', 'Khách 1', 'k1@example.test', '0901234567', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'shipped', 250000, 0, 250000, $1)
     RETURNING id`,
    [created10dAgo.toISOString()]
  )).rows[0];
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, carrier_order_id, status, cod_amount_vnd, created_at)
     VALUES($1, 'viettel', 'VTP-RMA02-01', 'GR-RMA02-01', 'delivering', 250000, $2)`,
    [ord1.id, created10dAgo.toISOString()]
  );

  // Format Viettel Post dd/MM/yyyy HH:mm:ss in UTC+7 or ISO timestamp
  const wh1 = await handleCarrierWebhook(pool, config, 'viettel', {
    ORDER_NUMBER: 'VTP-RMA02-01',
    ORDER_STATUS: 'delivered',
    ORDER_STATUSDATE: delivered8dAgo.toISOString(),
    NOTE: 'Đã giao thành công 8 ngày trước'
  }, { headers: { 'x-webhook-secret': webhookSecret } });
  assert.equal(wh1.success, true);
  assert.equal(wh1.normalizedStatus, 'delivered');

  const row1 = (await pool.query('SELECT status, delivered_at, delivered_at_source FROM orders WHERE id = $1', [ord1.id])).rows[0];
  const ship1 = (await pool.query('SELECT delivered_at, delivered_at_source FROM carrier_shipments WHERE order_id = $1', [ord1.id])).rows[0];
  assert.equal(row1.status, 'completed');
  assert.equal(row1.delivered_at_source, 'carrier_event');
  assert.equal(ship1.delivered_at_source, 'carrier_event');
  assert.ok(Math.abs(Date.parse(row1.delivered_at) - delivered8dAgo.getTime()) < 2000, 'orders.delivered_at must anchor to carrier event time T, not sync time now()');

  // Because actual delivery was 8 days ago, eligibility MUST be RETURN_WINDOW_EXPIRED (NOT stretched by today's sync!)
  const elig1 = checkReturnEligibility(row1, null, null, ship1);
  assert.equal(elig1.eligible, false);
  assert.equal(elig1.code, 'RETURN_WINDOW_EXPIRED');

  // Replay webhook with a newer timestamp MUST NOT overwrite immutable delivered_at
  await pool.query("UPDATE orders SET delivered_at = now() WHERE id = $1", [ord1.id]);
  const row1After = (await pool.query('SELECT delivered_at, delivered_at_source FROM orders WHERE id = $1', [ord1.id])).rows[0];
  assert.equal(new Date(row1After.delivered_at).toISOString(), new Date(row1.delivered_at).toISOString());
  assert.equal(row1After.delivered_at_source, 'carrier_event');

  // Order 2: Carrier webhook omits event timestamp -> operationally completes order, tags sync_fallback, and eligibility requires Care+ verification
  const ord2 = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-RMA02-02', 'Khách 2', 'k2@example.test', '0901234568', '12 Le Loi', 'Hà Nội', 'bank_transfer', 'paid', 'shipped', 250000, 0, 250000)
     RETURNING id`
  )).rows[0];
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, carrier_order_id, status, cod_amount_vnd)
     VALUES($1, 'viettel', 'VTP-RMA02-02', 'GR-RMA02-02', 'delivering', 0)`,
    [ord2.id]
  );

  const wh2 = await handleCarrierWebhook(pool, config, 'viettel', {
    ORDER_NUMBER: 'VTP-RMA02-02',
    ORDER_STATUS: 'delivered',
    NOTE: 'Đã giao nhưng hãng không gửi mốc giờ'
  }, { headers: { 'x-webhook-secret': webhookSecret } });
  assert.equal(wh2.success, true);

  const row2 = (await pool.query('SELECT status, delivered_at, delivered_at_source FROM orders WHERE id = $1', [ord2.id])).rows[0];
  assert.equal(row2.status, 'completed');
  assert.ok(row2.delivered_at);
  assert.equal(row2.delivered_at_source, 'sync_fallback');
  assert.equal(resolveVerifiedDeliveryTime(row2).verified, false);
  const elig2 = checkReturnEligibility(row2);
  assert.equal(elig2.eligible, false);
  assert.equal(elig2.code, 'DELIVERY_DATE_UNVERIFIED');

  // Order 3: Manual portal reconciliation with verified deliveredAt + proper permission -> manual_verified
  const ord3 = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, created_at)
     VALUES('GR-RMA02-03', 'Khách 3', 'k3@example.test', '0901234569', '12 Le Loi', 'Hà Nội', 'bank_transfer', 'paid', 'shipped', 250000, 0, 250000, $1)
     RETURNING id`,
    [created10dAgo.toISOString()]
  )).rows[0];
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, carrier_order_id, status, cod_amount_vnd, created_at)
     VALUES($1, 'viettel', 'VTP-RMA02-03', 'GR-RMA02-03', 'delivering', 0, $2)`,
    [ord3.id, created10dAgo.toISOString()]
  );

  const delivered2dAgo = new Date(Date.now() - 2 * 86400000);
  await confirmCarrierPortalStatus(pool, {
    orderId: ord3.id,
    targetStatus: 'delivered',
    evidenceNote: 'Đã đối chiếu ảnh ký nhận trên cổng Viettel Post',
    deliveredAt: delivered2dAgo.toISOString(),
    actor: { username: 'owner', role: 'owner', permissions: ['shipping.write', 'payments.write'] }
  });
  const row3 = (await pool.query('SELECT status, delivered_at, delivered_at_source FROM orders WHERE id = $1', [ord3.id])).rows[0];
  assert.equal(row3.delivered_at_source, 'manual_verified');
  assert.ok(Math.abs(Date.parse(row3.delivered_at) - delivered2dAgo.getTime()) < 2000);
  const elig3 = checkReturnEligibility(row3);
  assert.equal(elig3.eligible, true);
  assert.equal(elig3.daysRemaining, 5);
});
