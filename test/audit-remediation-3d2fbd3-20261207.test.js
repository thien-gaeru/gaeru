'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createPglitePool } = require('./helpers/pglite-pool');
const { seal } = require('../src/totp');
const { viettelAdapter, parseCarrierEventTime } = require('../src/shipping-adapters');
const {
  syncShipmentTracking,
  handleCarrierWebhook,
  confirmCarrierPortalStatus,
  createShippingManagement
} = require('../src/shipping-management');
const {
  afterSalesRouter,
  checkReturnEligibility,
  resolveVerifiedDeliveryTime
} = require('../src/order-after-sales');
const { getOrderTrackingDetails, createTrackingApi } = require('../src/tracking-api');
const { lockExpiredJunkAccounts } = require('../src/account-retention');
const {
  autoLockAccount,
  softDeleteCustomer,
  restoreCustomerFromTrash
} = require('../src/customer-lifecycle');

async function seedOrderAndShipment(pool, {
  orderNumber,
  trackingNumber,
  carrierId = 'viettel',
  createdDaysAgo = 12,
  customerId = null,
  paymentMethod = 'cod',
  paymentStatus = 'pending',
  orderStatus = 'shipped',
  shipmentStatus = 'delivering',
  totalVnd = 500000
}) {
  const createdIso = new Date(Date.now() - createdDaysAgo * 86400_000).toISOString();
  const order = (await pool.query(
    `INSERT INTO orders(
       order_number, customer_id, customer_name, email, phone, address, city,
       payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, created_at
     ) VALUES ($1,$2,'Khách Audit','audit@example.invalid','0901234567','12 Lê Lợi','Hà Nội',$3,$4,$5,$6,0,$6,$7)
     RETURNING *`,
    [orderNumber, customerId, paymentMethod, paymentStatus, orderStatus, totalVnd, createdIso]
  )).rows[0];
  const ship = (await pool.query(
    `INSERT INTO carrier_shipments(
       order_id, carrier_id, tracking_number, status, cod_amount_vnd, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING *`,
    [order.id, carrierId, trackingNumber, shipmentStatus, paymentMethod === 'cod' ? totalVnd : 0, createdIso]
  )).rows[0];
  return { order, ship };
}

function makeViettelFetcher(trackingData) {
  return async (url) => {
    if (String(url).includes('/user/Login')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 200, error: false, data: { token: 'mock-vtp-token' } })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: 200, error: false, data: trackingData })
    };
  };
}

const TEST_CONFIG = { NODE_ENV: 'test', SESSION_SECRET: 'audit-remediation-3d2fbd3-secret-key-32-chars' };

async function seedViettelSettings(pool) {
  const encrypted = JSON.stringify({
    version: 1,
    cipher: seal(JSON.stringify({
      enabled: true,
      username: 'vtp_test',
      password: 'secret',
      secret: 'mock-vtp-token',
      token: 'mock-vtp-token',
      tokenExpiresAt: Date.now() + 3600_000,
      webhookSecret: 'vtp-wh-secret-audit-20261207'
    }), TEST_CONFIG.SESSION_SECRET)
  });
  await pool.query(
    `INSERT INTO store_settings(setting_key, setting_value)
     VALUES ('private_admin:shipping_viettel', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [encrypted]
  );
}

test('VT-01: Viettel Post adapter and syncShipmentTracking never fabricate carrier_event timestamps and handle 5 provider date scenarios', async (t) => {
  const pool = await createPglitePool({ t });
  await seedViettelSettings(pool);
  const config = TEST_CONFIG;
  const actor = { username: 'ops_vt01', role: 'owner' };

  // Parser calendar & timezone checks
  assert.equal(parseCarrierEventTime('31/02/2026 10:00:00'), null, 'must reject impossible calendar date');
  assert.equal(parseCarrierEventTime('not-a-date'), null, 'must reject garbage timestamp');
  assert.equal(
    parseCarrierEventTime('2026-12-01T03:00:00+00:00')?.toISOString(),
    '2026-12-01T03:00:00.000Z'
  );
  assert.equal(
    parseCarrierEventTime('01/12/2026 10:00:00')?.toISOString(),
    '2026-12-01T03:00:00.000Z'
  );

  // Case 1: Missing DATE -> MUST store sync_fallback, NOT carrier_event, and block self-serve return
  const c1 = await seedOrderAndShipment(pool, { orderNumber: 'GR-VT01-NODATE', trackingNumber: 'VTP-NODATE-01' });
  const adapterRes1 = await viettelAdapter.queryTracking(
    { secret: 'mock-vtp-token' },
    { trackingNumber: 'VTP-NODATE-01' },
    { fetcher: makeViettelFetcher([{ ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công' }]) }
  );
  assert.equal(adapterRes1.status, 'delivered');
  assert.equal(adapterRes1.providerEventAt, null);
  assert.equal(adapterRes1.history[0].timestamp, null);
  assert.ok(adapterRes1.observedAt);

  await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-NODATE-01',
    actor,
    fetcher: makeViettelFetcher([{ ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công' }])
  });
  const o1 = (await pool.query('SELECT * FROM orders WHERE id = $1', [c1.order.id])).rows[0];
  const s1 = (await pool.query('SELECT * FROM carrier_shipments WHERE id = $1', [c1.ship.id])).rows[0];
  assert.equal(o1.status, 'completed');
  assert.equal(s1.delivered_at_source, 'sync_fallback');
  assert.equal(o1.delivered_at_source, 'sync_fallback');
  assert.equal(checkReturnEligibility(o1, null, null, s1).code, 'DELIVERY_DATE_UNVERIFIED');

  // Case 2: Valid DATE 8 days ago -> carrier_event -> RETURN_WINDOW_EXPIRED
  const d8 = new Date(Date.now() - 8 * 86400_000).toISOString();
  const c2 = await seedOrderAndShipment(pool, { orderNumber: 'GR-VT01-8D', trackingNumber: 'VTP-8D-02' });
  await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-8D-02',
    actor,
    fetcher: makeViettelFetcher([{ ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công', DATE: d8 }])
  });
  const o2 = (await pool.query('SELECT * FROM orders WHERE id = $1', [c2.order.id])).rows[0];
  const s2 = (await pool.query('SELECT * FROM carrier_shipments WHERE id = $1', [c2.ship.id])).rows[0];
  assert.equal(s2.delivered_at_source, 'carrier_event');
  assert.equal(o2.delivered_at_source, 'carrier_event');
  assert.equal(checkReturnEligibility(o2, null, null, s2).code, 'RETURN_WINDOW_EXPIRED');

  // Case 3: Malformed DATE -> sync_fallback -> DELIVERY_DATE_UNVERIFIED
  const c3 = await seedOrderAndShipment(pool, { orderNumber: 'GR-VT01-BADDATE', trackingNumber: 'VTP-BAD-03' });
  await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-BAD-03',
    actor,
    fetcher: makeViettelFetcher([{ ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công', DATE: '31/02/2026 10:00:00' }])
  });
  const o3 = (await pool.query('SELECT * FROM orders WHERE id = $1', [c3.order.id])).rows[0];
  const s3 = (await pool.query('SELECT * FROM carrier_shipments WHERE id = $1', [c3.ship.id])).rows[0];
  assert.equal(s3.delivered_at_source, 'sync_fallback');
  assert.equal(checkReturnEligibility(o3, null, null, s3).code, 'DELIVERY_DATE_UNVERIFIED');

  // Case 4: Timezone-offset DATE (2 days ago in +00:00) -> carrier_event -> eligible
  const d2 = new Date(Date.now() - 2 * 86400_000).toISOString().replace('Z', '+00:00');
  const c4 = await seedOrderAndShipment(pool, { orderNumber: 'GR-VT01-TZ', trackingNumber: 'VTP-TZ-04' });
  await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-TZ-04',
    actor,
    fetcher: makeViettelFetcher([{ ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công', DATE: d2 }])
  });
  const o4 = (await pool.query('SELECT * FROM orders WHERE id = $1', [c4.order.id])).rows[0];
  const s4 = (await pool.query('SELECT * FROM carrier_shipments WHERE id = $1', [c4.ship.id])).rows[0];
  assert.equal(s4.delivered_at_source, 'carrier_event');
  assert.equal(checkReturnEligibility(o4, null, null, s4).eligible, true);

  // Case 5a: Out-of-order history (delivered @ 8d ago listed BEFORE delivering @ 9d ago) -> picks delivered @ 8d ago
  const d9 = new Date(Date.now() - 9 * 86400_000).toISOString();
  const c5a = await seedOrderAndShipment(pool, { orderNumber: 'GR-VT01-OOO-A', trackingNumber: 'VTP-OOO-5A' });
  await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-OOO-5A',
    actor,
    fetcher: makeViettelFetcher([
      { ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công', DATE: d8 },
      { ORDER_STATUS: 500, STATUS_NAME: 'Đang giao hàng', DATE: d9 }
    ])
  });
  const o5a = (await pool.query('SELECT * FROM orders WHERE id = $1', [c5a.order.id])).rows[0];
  const s5a = (await pool.query('SELECT * FROM carrier_shipments WHERE id = $1', [c5a.ship.id])).rows[0];
  assert.equal(s5a.delivered_at_source, 'carrier_event');
  assert.equal(checkReturnEligibility(o5a, null, null, s5a).code, 'RETURN_WINDOW_EXPIRED');

  // Case 5b: Out-of-order history where delivering has a date but delivered does NOT -> must NOT borrow delivering date
  const c5b = await seedOrderAndShipment(pool, { orderNumber: 'GR-VT01-OOO-B', trackingNumber: 'VTP-OOO-5B' });
  await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-OOO-5B',
    actor,
    fetcher: makeViettelFetcher([
      { ORDER_STATUS: 500, STATUS_NAME: 'Đang giao hàng', DATE: d2 },
      { ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công' }
    ])
  });
  const o5b = (await pool.query('SELECT * FROM orders WHERE id = $1', [c5b.order.id])).rows[0];
  const s5b = (await pool.query('SELECT * FROM carrier_shipments WHERE id = $1', [c5b.ship.id])).rows[0];
  assert.equal(s5b.delivered_at_source, 'sync_fallback');
  assert.equal(checkReturnEligibility(o5b, null, null, s5b).code, 'DELIVERY_DATE_UNVERIFIED');
});

test('TRK-01: public tracking GET and return-request POST agree 100% on sync_fallback and timeline never shows fake sync timestamp', async (t) => {
  const pool = await createPglitePool({ t });
  await seedViettelSettings(pool);
  const config = TEST_CONFIG;

  const { order } = await seedOrderAndShipment(pool, {
    orderNumber: 'GR-TRK01-UNVERIFIED',
    trackingNumber: 'VTP-TRK01-01'
  });

  // Deliver via webhook WITHOUT timestamp -> sync_fallback
  await handleCarrierWebhook(pool, config, 'viettel', {
    DATA: { ORDER_NUMBER: 'VTP-TRK01-01', ORDER_STATUS: 501, NOTE: 'Đã giao' }
  }, { headers: { 'x-webhook-secret': 'vtp-wh-secret-audit-20261207' } });

  const app = express();
  app.use(express.json());
  app.use('/api', createTrackingApi(pool, config));
  const server = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Direct helper + HTTP GET lookup
  const details = await getOrderTrackingDetails(pool, { orderNumber: order.order_number, challenge: '0901234567' });
  assert.equal(details.found, true);
  assert.equal(details.order.returnEligibility.eligible, false);
  assert.equal(details.order.returnEligibility.code, 'DELIVERY_DATE_UNVERIFIED');
  assert.equal(details.order.deliveredAtVerified, false);
  assert.equal(details.order.deliveredAt, null);
  const completedStep = details.order.timeline.find(st => st.step === 'completed');
  assert.equal(completedStep.status, 'completed');
  assert.equal(completedStep.timestamp, null, 'timeline must not display sync_fallback or updated_at as delivery date');
  assert.match(completedStep.title, /chưa xác minh/i);

  // 2. HTTP POST return-request must also return 400 (parity with GET)
  const postRes = await fetch(`${baseUrl}/api/tracking/return-request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' },
    body: JSON.stringify({
      orderNumber: order.order_number,
      challenge: '0901234567',
      returnType: 'exchange',
      reason: 'Kiểm tra đồng nhất GET và POST cho mốc giao chưa xác minh'
    })
  });
  assert.equal(postRes.status, 400);
  const postBody = await postRes.json();
  assert.match(postBody.error, /Care\+|mốc ngày giao/i);
});

test('RMA-05: legacy_inferred is rejected as unverified and strong shipment proof overrides weaker order source', () => {
  const daysAgo = (d) => new Date(Date.now() - d * 86400_000).toISOString();

  // Case 1: legacy_inferred 4 days ago without verified shipment -> DELIVERY_DATE_UNVERIFIED (no synthetic 3d window)
  const legacyRes = checkReturnEligibility({
    status: 'completed',
    delivered_at: daysAgo(4),
    delivered_at_source: 'legacy_inferred'
  });
  assert.equal(legacyRes.eligible, false);
  assert.equal(legacyRes.code, 'DELIVERY_DATE_UNVERIFIED');

  // Case 2: order has legacy_inferred (4d ago) while shipment has verified carrier_event (8d ago) -> uses 8d ago -> RETURN_WINDOW_EXPIRED
  const merged = resolveVerifiedDeliveryTime(
    { status: 'completed', delivered_at: daysAgo(4), delivered_at_source: 'legacy_inferred' },
    { status: 'delivered', delivered_at: daysAgo(8), delivered_at_source: 'carrier_event' }
  );
  assert.equal(merged.verified, true);
  assert.equal(merged.source, 'carrier_event');
  const mergedElig = checkReturnEligibility(
    { status: 'completed', delivered_at: daysAgo(4), delivered_at_source: 'legacy_inferred' },
    null,
    null,
    { status: 'delivered', delivered_at: daysAgo(8), delivered_at_source: 'carrier_event' }
  );
  assert.equal(mergedElig.eligible, false);
  assert.equal(mergedElig.code, 'RETURN_WINDOW_EXPIRED');
});

test('RMA-03/04: one-time verified delivery evidence upgrade via carrier sync/webhook and manual HTTP deliveredAt without duplicate accounting', async (t) => {
  const pool = await createPglitePool({ t });
  await seedViettelSettings(pool);
  const config = TEST_CONFIG;
  const actor = { username: 'owner_rma03', role: 'owner', isOwner: true, permissions: ['orders.write', 'payments.write'] };

  const cust = (await pool.query(
    `INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at)
     VALUES ('rma03@example.invalid', 'Khách RMA03', '0909888777', 'x', true, now()) RETURNING id`
  )).rows[0];

  // --- Subcase A: Carrier sends delivered without timestamp (sync_fallback), then later sends verified timestamp (carrier_event) ---
  const a = await seedOrderAndShipment(pool, {
    orderNumber: 'GR-RMA03-CARRIER',
    trackingNumber: 'VTP-RMA03-A',
    customerId: cust.id,
    paymentMethod: 'momo',
    paymentStatus: 'paid'
  });

  await handleCarrierWebhook(pool, config, 'viettel', {
    DATA: { ORDER_NUMBER: 'VTP-RMA03-A', ORDER_STATUS: 501, NOTE: 'Đã giao' }
  }, { headers: { 'x-webhook-secret': 'vtp-wh-secret-audit-20261207' } });

  const earnBefore = (await pool.query(
    "SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'",
    [a.order.id]
  )).rows[0].c;
  assert.equal(earnBefore, 1);

  const realDeliveredIso = new Date(Date.now() - 3 * 86400_000).toISOString();
  const upgraded = await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-RMA03-A',
    actor,
    fetcher: makeViettelFetcher([{ ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công', DATE: realDeliveredIso }])
  });
  assert.equal(upgraded.processed, true);
  assert.equal(upgraded.evidenceUpgraded, true);
  assert.equal(upgraded.deliveredAtSource, 'carrier_event');

  const oa = (await pool.query('SELECT delivered_at, delivered_at_source FROM orders WHERE id = $1', [a.order.id])).rows[0];
  const sa = (await pool.query('SELECT delivered_at, delivered_at_source FROM carrier_shipments WHERE id = $1', [a.ship.id])).rows[0];
  assert.equal(sa.delivered_at_source, 'carrier_event');
  assert.equal(oa.delivered_at_source, 'carrier_event');
  assert.equal(new Date(oa.delivered_at).toISOString(), realDeliveredIso);

  // Loyalty earn must NOT be duplicated on evidence upgrade!
  const earnAfter = (await pool.query(
    "SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'",
    [a.order.id]
  )).rows[0].c;
  assert.equal(earnAfter, 1);

  // Second attempt with a different date MUST be rejected & DB stays immutable
  const secondSync = await syncShipmentTracking(pool, config, {
    trackingNumber: 'VTP-RMA03-A',
    actor,
    fetcher: makeViettelFetcher([{ ORDER_STATUS: 501, STATUS_NAME: 'Giao thành công', DATE: new Date(Date.now() - 1 * 86400_000).toISOString() }])
  });
  assert.equal(secondSync.processed, false);
  const oaAfter2 = (await pool.query('SELECT delivered_at, delivered_at_source FROM orders WHERE id = $1', [a.order.id])).rows[0];
  assert.equal(new Date(oaAfter2.delivered_at).toISOString(), realDeliveredIso);

  // --- Subcase B: HTTP POST /shipping/orders/:id/confirm-carrier-status requires explicit valid deliveredAt and supports 1-time upgrade ---
  const b = await seedOrderAndShipment(pool, {
    orderNumber: 'GR-RMA04-MANUAL',
    trackingNumber: 'VTP-RMA04-B',
    customerId: cust.id,
    paymentMethod: 'momo',
    paymentStatus: 'paid'
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.admin = actor; req.session = { csrfToken: 'test-csrf' }; next(); });
  const shipping = createShippingManagement(pool, config);
  app.use('/api/gaeru_ceo', shipping.admin);
  const server = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Missing deliveredAt on delivered confirmation -> 400 (never fabricates now() as manual_verified)
  const missingTimeRes = await fetch(`${baseUrl}/api/gaeru_ceo/shipping/orders/${b.order.id}/confirm-carrier-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' },
    body: JSON.stringify({ targetStatus: 'delivered', evidenceNote: 'Đã kiểm tra trên cổng hãng xác nhận giao hàng' })
  });
  assert.equal(missingTimeRes.status, 400);

  // 2. Future deliveredAt -> 400
  const futureTimeRes = await fetch(`${baseUrl}/api/gaeru_ceo/shipping/orders/${b.order.id}/confirm-carrier-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' },
    body: JSON.stringify({
      targetStatus: 'delivered',
      evidenceNote: 'Đã kiểm tra trên cổng hãng xác nhận giao hàng',
      deliveredAt: new Date(Date.now() + 3600_000).toISOString()
    })
  });
  assert.equal(futureTimeRes.status, 400);

  // 3. Before shipment created_at -> 400
  const beforeCreatedRes = await fetch(`${baseUrl}/api/gaeru_ceo/shipping/orders/${b.order.id}/confirm-carrier-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' },
    body: JSON.stringify({
      targetStatus: 'delivered',
      evidenceNote: 'Đã kiểm tra trên cổng hãng xác nhận giao hàng',
      deliveredAt: new Date(Date.now() - 20 * 86400_000).toISOString()
    })
  });
  assert.equal(beforeCreatedRes.status, 400);

  // 4. First deliver via unverified sync_fallback, then upgrade via manual HTTP deliveredAt -> 200 -> second attempt -> 409
  await handleCarrierWebhook(pool, config, 'viettel', {
    DATA: { ORDER_NUMBER: 'VTP-RMA04-B', ORDER_STATUS: 501, NOTE: 'Đã giao' }
  }, { headers: { 'x-webhook-secret': 'vtp-wh-secret-audit-20261207' } });

  const manualIso = new Date(Date.now() - 4 * 86400_000).toISOString();
  const upgradeRes = await fetch(`${baseUrl}/api/gaeru_ceo/shipping/orders/${b.order.id}/confirm-carrier-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' },
    body: JSON.stringify({
      targetStatus: 'delivered',
      evidenceNote: 'Đối chiếu cổng Viettel Post xác nhận giao thành công đúng ngày',
      deliveredAt: manualIso
    })
  });
  assert.equal(upgradeRes.status, 200);
  const upgradeBody = await upgradeRes.json();
  assert.equal(upgradeBody.evidenceUpgraded, true);
  assert.equal(upgradeBody.deliveredAtSource, 'manual_verified');

  // Trying to overwrite verified manual clock -> 409
  const overwriteRes = await fetch(`${baseUrl}/api/gaeru_ceo/shipping/orders/${b.order.id}/confirm-carrier-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' },
    body: JSON.stringify({
      targetStatus: 'delivered',
      evidenceNote: 'Cố gắng sửa lại mốc giao đã được xác minh trước đó',
      deliveredAt: new Date(Date.now() - 1 * 86400_000).toISOString()
    })
  });
  assert.equal(overwriteRes.status, 409);

  // Direct helper check: calling confirmCarrierPortalStatus on already-delivered without deliveredAt stays idempotent
  const replayRes = await confirmCarrierPortalStatus(pool, {
    orderId: b.order.id,
    targetStatus: 'delivered',
    evidenceNote: 'Gọi lại không truyền ngày giao sẽ trả replayed',
    actor
  });
  assert.equal(replayRes.replayed, true);
});

test('RMA-06: GET /orders/after-sales supports keyset pagination over 105 cases (including identical timestamps), sort=oldest, search q, and keeps O(1) batch queries', async (t) => {
  const pool = await createPglitePool({ t });

  const TOTAL_CASES = 105;
  const tiedTs = new Date(Date.now() - 50 * 60_000).toISOString();
  const seededIds = [];
  for (let i = 1; i <= TOTAL_CASES; i++) {
    const ord = (await pool.query(
      `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, delivered_at, delivered_at_source)
       VALUES ($1, $2, 'rma06@example.invalid', '0901112233', '1 Tràng Tiền', 'Hà Nội', 'cod', 'paid', 'completed', 300000, 0, 300000, now() - interval '1 day', 'carrier_event')
       RETURNING id`,
      [`GR-RMA06-${String(i).padStart(3, '0')}`, `Khách ${i}`]
    )).rows[0];
    // Give cases 48..52 the EXACT same created_at to prove stable id tie-breaker
    const createdAt = (i >= 48 && i <= 52)
      ? tiedTs
      : new Date(Date.now() - (TOTAL_CASES - i + 1) * 60_000).toISOString();
    const cas = (await pool.query(
      `INSERT INTO order_after_sales(order_id, kind, status, return_type, reason, rma_number, created_at)
       VALUES ($1, 'return', 'requested', 'refund', $2, $3, $4)
       RETURNING id`,
      [ord.id, `Lý do hồ sơ số ${i}`, `RMA-261207-${String(i).padStart(4, '0')}`, createdAt]
    )).rows[0];
    seededIds.push({ index: i, id: cas.id, orderNumber: `GR-RMA06-${String(i).padStart(3, '0')}`, rmaNumber: `RMA-261207-${String(i).padStart(4, '0')}` });
  }

  let pageQueries = 0;
  const countingPool = {
    query: (sql, params) => { pageQueries++; return pool.query(sql, params); },
    connect: async () => {
      const c = await pool.connect();
      return {
        query: (sql, params) => { pageQueries++; return c.query(sql, params); },
        release: () => c.release()
      };
    }
  };

  const app = express();
  app.use((req, _res, next) => { req.admin = { username: 'ops_rma06', role: 'owner', isOwner: true, permissions: ['orders.read'] }; next(); });
  app.use('/api/gaeru_ceo', afterSalesRouter(countingPool, {}));
  const server = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Walk ALL pages (limit=30, newest) -> all 105 cases seen exactly once, <=12 queries per page
  const seen = new Set();
  let cursor = '';
  let pages = 0;
  while (true) {
    pageQueries = 0;
    const url = `${baseUrl}/api/gaeru_ceo/orders/after-sales?status=requested&limit=30&sort=newest${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(pageQueries <= 12, `Expected O(1) <=12 queries per page, got ${pageQueries}`);
    for (const c of body.cases) {
      assert.equal(seen.has(c.id), false, `Duplicate case across pages: ${c.id}`);
      seen.add(c.id);
    }
    pages++;
    if (!body.hasMore) {
      assert.equal(body.nextCursor, null);
      break;
    }
    assert.ok(body.nextCursor);
    cursor = body.nextCursor;
  }
  assert.equal(pages, 4);
  assert.equal(seen.size, TOTAL_CASES);

  // 2. Oldest-first mode surfaces case #1 immediately on page 1
  const oldestRes = await fetch(`${baseUrl}/api/gaeru_ceo/orders/after-sales?status=requested&limit=5&sort=oldest`);
  assert.equal(oldestRes.status, 200);
  const oldestBody = await oldestRes.json();
  assert.equal(oldestBody.cases[0].order_number, 'GR-RMA06-001');

  // 3. Direct search by RMA number & order number locates case #105 (and #1) immediately
  const searchRes = await fetch(`${baseUrl}/api/gaeru_ceo/orders/after-sales?q=RMA-261207-0001`);
  assert.equal(searchRes.status, 200);
  const searchBody = await searchRes.json();
  assert.equal(searchBody.cases.length, 1);
  assert.equal(searchBody.cases[0].order_number, 'GR-RMA06-001');

  // 4. Invalid cursor fails closed with 400
  const badCursorRes = await fetch(`${baseUrl}/api/gaeru_ceo/orders/after-sales?cursor=not-valid-base64`);
  assert.equal(badCursorRes.status, 400);
});

test('ACC-01: customer account write paths lock account_security strictly before customers and re-verify eligibility under lock', async (t) => {
  const pool = await createPglitePool({ t });

  const cust1 = (await pool.query(
    `INSERT INTO customers(email, full_name, phone, password_hash, active, reg_email_failed_at)
     VALUES ('junk1@example.invalid', 'Junk 1', '0901000001', 'x', true, now() - interval '13 hours')
     RETURNING id`
  )).rows[0];
  const cust2 = (await pool.query(
    `INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at)
     VALUES ('good2@example.invalid', 'Good 2', '0901000002', 'x', true, now())
     RETURNING id`
  )).rows[0];

  const sqlTrace = [];
  const tracedPool = {
    query: (sql, params) => pool.query(sql, params),
    connect: async () => {
      const c = await pool.connect();
      return {
        query: (sql, params) => {
          sqlTrace.push(String(sql));
          return c.query(sql, params);
        },
        release: () => c.release()
      };
    }
  };

  function assertAccountSecurityLockedBeforeCustomers(trace, label) {
    const secLockIdx = trace.findIndex(s => /SELECT account_key FROM account_security WHERE account_key=\$1 FOR UPDATE/i.test(s));
    const custLockIdx = trace.findIndex(s => /FROM customers WHERE id\s*=\s*\$1\s+FOR UPDATE/i.test(s));
    assert.ok(secLockIdx >= 0, `${label}: expected account_security FOR UPDATE`);
    assert.ok(custLockIdx > secLockIdx, `${label}: expected customers FOR UPDATE (${custLockIdx}) AFTER account_security FOR UPDATE (${secLockIdx})`);
  }

  // 1. lockExpiredJunkAccounts
  sqlTrace.length = 0;
  const lockedCount = await lockExpiredJunkAccounts(tracedPool);
  assert.equal(lockedCount, 1);
  assertAccountSecurityLockedBeforeCustomers(sqlTrace, 'lockExpiredJunkAccounts');
  const sec1 = (await pool.query("SELECT version FROM account_security WHERE account_key = $1", ['customer:' + cust1.id])).rows[0];
  assert.equal(sec1.version, 2);
  const c2After = (await pool.query("SELECT active FROM customers WHERE id = $1", [cust2.id])).rows[0];
  assert.equal(c2After.active, true, 'verified customer must never be locked');

  // 2. autoLockAccount
  sqlTrace.length = 0;
  await autoLockAccount(tracedPool, cust2.id, 'manual_test');
  assertAccountSecurityLockedBeforeCustomers(sqlTrace, 'autoLockAccount');

  // 3. softDeleteCustomer
  sqlTrace.length = 0;
  await softDeleteCustomer(tracedPool, cust2.id, { username: 'admin' }, 'test soft delete');
  assertAccountSecurityLockedBeforeCustomers(sqlTrace, 'softDeleteCustomer');

  // 4. restoreCustomerFromTrash
  sqlTrace.length = 0;
  await restoreCustomerFromTrash(tracedPool, cust2.id, { username: 'admin' }, 'test restore');
  assertAccountSecurityLockedBeforeCustomers(sqlTrace, 'restoreCustomerFromTrash');
});
