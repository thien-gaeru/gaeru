'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createPglitePool } = require('./helpers/pglite-pool');
const { withTransaction } = require('../src/db');
const { seal } = require('../src/totp');
const { writeRecord } = require('../src/admin-configuration');
const { deleteOrderPermanently } = require('../src/order-deletion');
const { viettelAdapter } = require('../src/shipping-adapters');
const { createWaybill, cancelWaybill, handleCarrierWebhook } = require('../src/shipping-management');
const { reconcileNextMomoPayment } = require('../src/momo-reconciliation');
const { listStaleUnsettledMomoRefunds } = require('../src/momo-refunds');
const { createOperationsQueues } = require('../src/operations-queues');
const { previewEarnClawback, previewEarnClawbackBatch } = require('../src/loyalty-api');

const TEST_CONFIG = {
  NODE_ENV: 'test',
  AUTH_ENCRYPTION_KEY: require('node:crypto').randomBytes(32).toString('hex'),
  SESSION_SECRET: 'wave-a-synthetic-session-secret-0123456789abcd'
};

async function seedViettel(pool, { secret = 'vtp-raw-api-key', webhookSecret = 'vtp-wave-a-webhook-secret-32chars' } = {}) {
  const data = {
    enabled: true,
    secret,
    webhookSecret,
    pickupName: 'GAERU Store',
    pickupPhone: '0901000001',
    pickupAddress: '1 Le Loi, Hà Nội',
    defaultService: 'LCOD'
  };
  await pool.query(
    `INSERT INTO store_settings (setting_key, setting_value)
     VALUES ('private_admin:shipping_viettel', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [JSON.stringify({ version: 1, cipher: seal(JSON.stringify(data), TEST_CONFIG.SESSION_SECRET) })]
  );
  await pool.query(
    `INSERT INTO shipping_carrier_connections (carrier_id, enabled, verified_at, config_version)
     VALUES ('viettel', true, now(), 1)
     ON CONFLICT (carrier_id) DO UPDATE SET enabled = true, verified_at = now(), config_version = 1`
  );
  return data;
}

test('DELETE-CARRIER-01: owner and staff are both blocked from hard-deleting orders with active shipments, unresolved attempts, or unsettled COD', async (t) => {
  const pool = await createPglitePool({ t });
  const owner = { username: 'owner', role: 'owner', source: 'bootstrap', isOwner: true };
  const staff = { username: 'staff1', role: 'admin', source: 'staff', isOwner: false };

  const mkOrder = async (num, status = 'shipped') => (await pool.query(
    `INSERT INTO orders (order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, total_vnd)
     VALUES ($1, 'Buyer Del', 'del@example.invalid', '0901000001', '1 Le Loi', 'Hà Nội', 'cod', 'pending', $2, 300000, 300000) RETURNING id`,
    [num, status]
  )).rows[0].id;

  // 1. Active delivering shipment -> BOTH owner and staff get 409
  const ordActive = await mkOrder('GR-DEL-ACT-1');
  await pool.query(
    `INSERT INTO carrier_shipments (order_id, carrier_id, tracking_number, status, cod_amount_vnd, cod_settlement_status)
     VALUES ($1, 'viettel', 'VTP-DEL-ACT-1', 'delivering', 300000, 'unsettled')`,
    [ordActive]
  );
  for (const actor of [owner, staff]) {
    await assert.rejects(
      () => withTransaction(pool, (c) => deleteOrderPermanently(c, ordActive, { actor })),
      (err) => err?.status === 409 && /vận đơn đang hoạt động|COD/i.test(err.message)
    );
  }
  assert.equal((await pool.query('SELECT count(*)::int AS c FROM carrier_shipments WHERE order_id = $1', [ordActive])).rows[0].c, 1);

  // 2. Unresolved unknown attempt -> owner gets 409
  const ordUnknown = await mkOrder('GR-DEL-UNK-1', 'processing');
  await pool.query(
    `INSERT INTO carrier_shipment_attempts (order_id, carrier_id, config_version, status)
     VALUES ($1, 'viettel', 1, 'unknown')`,
    [ordUnknown]
  );
  await assert.rejects(
    () => withTransaction(pool, (c) => deleteOrderPermanently(c, ordUnknown, { actor: owner })),
    (err) => err?.status === 409 && /Yêu cầu tạo vận đơn/i.test(err.message)
  );

  // 3. Delivered shipment with UNSETTLED COD -> owner gets 409
  const ordCod = await mkOrder('GR-DEL-COD-1', 'completed');
  await pool.query(
    `INSERT INTO carrier_shipments (order_id, carrier_id, tracking_number, status, cod_amount_vnd, cod_settlement_status)
     VALUES ($1, 'viettel', 'VTP-DEL-COD-1', 'delivered', 300000, 'unsettled')`,
    [ordCod]
  );
  await assert.rejects(
    () => withTransaction(pool, (c) => deleteOrderPermanently(c, ordCod, { actor: owner })),
    (err) => err?.status === 409 && /COD/i.test(err.message)
  );

  // 4. Cancelled shipment with no active attempts -> owner can delete cleanly
  const ordCan = await mkOrder('GR-DEL-CAN-1', 'cancelled');
  await pool.query(
    `INSERT INTO carrier_shipments (order_id, carrier_id, tracking_number, status, cod_amount_vnd, cod_settlement_status)
     VALUES ($1, 'viettel', 'VTP-DEL-CAN-1', 'cancelled', 0, 'not_applicable')`,
    [ordCan]
  );
  const deleted = await withTransaction(pool, (c) => deleteOrderPermanently(c, ordCan, { actor: owner }));
  assert.ok(deleted);
});

test('SHIP-RETRY-01: ambiguous timeout/5xx on Viettel retry (token refresh or NLP fallback) locks attempt as unknown / cancel_reconciliation_required instead of falling back to prior rejection', async (t) => {
  const pool = await createPglitePool({ t });
  await seedViettel(pool, { secret: 'vtp-non-jwt-key-1' });

  const ord1 = (await pool.query(
    `INSERT INTO orders (order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES ('GR-RETRY-NLP-1', 'Buyer Retry', 'retry@example.invalid', '0902000001', '1 Le Loi', 'Hà Nội', 'cod', 'pending', 'confirmed', 300000, 0, 300000) RETURNING id`
  )).rows[0];

  // Scenario A: Initial createOrder returns 204 (service mismatch), NLP returns alt service VCN,
  // fallback createOrder leaves GAERU and times out -> MUST record 'unknown' (NOT 'failed'!), blocking blind retry.
  let createCalls = 0;
  const nlpRetryTimeoutFetcher = async (url) => {
    if (String(url).includes('/getPriceAllNlp')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ RESULT: [{ MA_DV_CHINH: 'VCN', GIA_CUOC: 25000 }] }) };
    }
    createCalls++;
    if (createCalls === 1) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 204, error: true, message: 'ORDER_SERVICE not available for itinerary' }) };
    }
    throw new Error('ETIMEDOUT after fallback createOrder left GAERU');
  };
  await assert.rejects(
    () => createWaybill(pool, TEST_CONFIG, { orderId: ord1.id, carrierId: 'viettel', actor: { username: 'admin' }, fetcher: nlpRetryTimeoutFetcher }),
    /Chưa xác định kết quả tạo vận đơn/
  );
  const att1 = (await pool.query('SELECT status FROM carrier_shipment_attempts WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1', [ord1.id])).rows[0];
  assert.equal(att1.status, 'unknown', 'Ambiguous fallback retry MUST mark attempt unknown, never failed');

  // Second createWaybill MUST be blocked with 409 because attempt is unknown
  await assert.rejects(
    () => createWaybill(pool, TEST_CONFIG, { orderId: ord1.id, carrierId: 'viettel', actor: { username: 'admin' }, fetcher: nlpRetryTimeoutFetcher }),
    (err) => err?.status === 409
  );

  // Scenario B: cancelWaybill gets 201 Token Invalid -> LoginVTP succeeds -> retry UpdateOrder times out -> MUST lock into cancel_reconciliation_required (NOT revert to delivering!)
  const ord2 = (await pool.query(
    `INSERT INTO orders (order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, total_vnd)
     VALUES ('GR-RETRY-CAN-2', 'Buyer Cancel', 'cancel@example.invalid', '0902000002', '1 Le Loi', 'Hà Nội', 'cod', 'pending', 'shipped', 300000, 300000) RETURNING id`
  )).rows[0];
  const ship2 = (await pool.query(
    `INSERT INTO carrier_shipments (order_id, carrier_id, tracking_number, carrier_order_id, status)
     VALUES ($1, 'viettel', 'VTP-RETRY-CAN-2', 'GR-RETRY-CAN-2', 'delivering') RETURNING id`,
    [ord2.id]
  )).rows[0];

  let cancelCalls = 0;
  const cancelRetryTimeoutFetcher = async (url) => {
    if (String(url).includes('/LoginVTP')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 200, error: false, data: { token: 'eyJfreshJwtToken' } }) };
    }
    cancelCalls++;
    if (cancelCalls === 1) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 201, error: true, message: 'Token invalid' }) };
    }
    throw new Error('ECONNRESET after cancel retry left GAERU');
  };
  await assert.rejects(
    () => cancelWaybill(pool, TEST_CONFIG, { orderId: ord2.id, actor: { username: 'admin' }, fetcher: cancelRetryTimeoutFetcher }),
    /cancel_reconciliation_required/
  );
  const ship2After = (await pool.query('SELECT status FROM carrier_shipments WHERE id = $1', [ship2.id])).rows[0];
  assert.equal(ship2After.status, 'cancel_reconciliation_required');

  // Control: if LoginVTP itself fails BEFORE any retry leaves GAERU, definitive rejection still propagates cleanly
  await seedViettel(pool, { secret: 'vtp-non-jwt-key-2' });
  await assert.rejects(
    () => viettelAdapter.createWaybill(
      { secret: 'vtp-non-jwt-key-2', defaultService: 'LCOD' },
      { orderNumber: 'GR-DEF-1', customerName: 'B', phone: '0901000001', address: '1 Le Loi', city: 'Hà Nội', totalVnd: 100000, subtotalVnd: 100000, paymentMethod: 'cod', items: [{ productName: 'Mic', quantity: 1 }] },
      {
        fetcher: async (url) => {
          if (String(url).includes('/LoginVTP')) throw new Error('LoginVTP unavailable');
          return { ok: true, status: 200, text: async () => JSON.stringify({ status: 201, error: true, message: 'Token invalid' }) };
        }
      }
    ),
    (err) => err?.isCarrierRejected === true
  );
});

test('SHIP-INBOX-01: authenticated carrier webhooks arriving before carrier_shipments commits are durably queued and replayed exactly once upon waybill creation', async (t) => {
  const pool = await createPglitePool({ t });
  const vtp = await seedViettel(pool, { secret: 'eyJStaticJwtToken', webhookSecret: 'vtp-inbox-secret-32-characters-ok' });

  const cust = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, active) VALUES ('Inbox Buyer', 'inbox@example.invalid', '0903000001', true) RETURNING id`
  )).rows[0];
  const ord = (await pool.query(
    `INSERT INTO orders (order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES ('GR-INBOX-01', $1, 'Inbox Buyer', 'inbox@example.invalid', '0903000001', '1 Le Loi', 'Hà Nội', 'cod', 'pending', 'confirmed', 400000, 0, 400000) RETURNING id`,
    [cust.id]
  )).rows[0];

  const t1 = new Date(Date.now() - 2 * 60_000).toISOString();
  const t2 = new Date(Date.now() - 1 * 60_000).toISOString();

  // 1. Two authenticated webhooks arrive BEFORE createWaybill commits carrier_shipments (plus a duplicate replay!)
  const early1 = await handleCarrierWebhook(pool, TEST_CONFIG, 'viettel', {
    DATA: { ORDER_NUMBER: 'VTP-EARLY-001', ORDER_STATUS: 500, ORDER_STATUSDATE: t1, EVENT_ID: 'evt-early-1', NOTE: 'Đang phát' }
  }, { headers: { 'x-webhook-secret': vtp.webhookSecret } });
  assert.equal(early1.success, true);
  assert.equal(early1.queued, true);
  assert.equal(early1.duplicate, false);

  const early1Dup = await handleCarrierWebhook(pool, TEST_CONFIG, 'viettel', {
    DATA: { ORDER_NUMBER: 'VTP-EARLY-001', ORDER_STATUS: 500, ORDER_STATUSDATE: t1, EVENT_ID: 'evt-early-1', NOTE: 'Đang phát' }
  }, { headers: { 'x-webhook-secret': vtp.webhookSecret } });
  assert.equal(early1Dup.queued, true);
  assert.equal(early1Dup.duplicate, true);

  const early2 = await handleCarrierWebhook(pool, TEST_CONFIG, 'viettel', {
    DATA: { ORDER_NUMBER: 'VTP-EARLY-001', ORDER_STATUS: 501, ORDER_STATUSDATE: t2, EVENT_ID: 'evt-early-2', NOTE: 'Giao thành công' }
  }, { headers: { 'x-webhook-secret': vtp.webhookSecret } });
  assert.equal(early2.queued, true);

  // 2. Now createWaybill persists carrier_shipments with VTP-EARLY-001 -> queued events replay automatically & atomically!
  const created = await createWaybill(pool, TEST_CONFIG, {
    orderId: ord.id,
    carrierId: 'viettel',
    actor: { username: 'admin' },
    fetcher: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: 200, error: false, data: { ORDER_NUMBER: 'VTP-EARLY-001', MONEY_TOTAL: 25000 } })
    })
  });
  assert.equal(created.success, true);
  assert.equal(created.replayedWebhookCount, 2);
  assert.equal(created.shipment.status, 'delivered');

  const ordAfter = (await pool.query('SELECT status, payment_status, delivered_at_source FROM orders WHERE id = $1', [ord.id])).rows[0];
  assert.equal(ordAfter.status, 'completed');
  assert.equal(ordAfter.delivered_at_source, 'carrier_event');
  const xuEarnCount = Number((await pool.query(`SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'`, [ord.id])).rows[0].c);
  assert.equal(xuEarnCount, 1);

  // 3. Replaying the same webhook again after creation MUST deduplicate cleanly via carrier_webhook_events
  const postReplay = await handleCarrierWebhook(pool, TEST_CONFIG, 'viettel', {
    DATA: { ORDER_NUMBER: 'VTP-EARLY-001', ORDER_STATUS: 501, ORDER_STATUSDATE: t2, EVENT_ID: 'evt-early-2', NOTE: 'Giao thành công' }
  }, { headers: { 'x-webhook-secret': vtp.webhookSecret } });
  assert.equal(postReplay.duplicate, true);
  assert.equal(Number((await pool.query(`SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'`, [ord.id])).rows[0].c), 1);
  assert.equal(Number((await pool.query(`SELECT count(*)::int AS c FROM carrier_webhook_inbox WHERE status = 'replayed'`, [])).rows[0].c), 2);
});

test('PAY-LOCK-01, MOMO-STALE-01 & XU-PREVIEW-01: canonical orders -> payment_attempts lock order, stale >72h MoMo refund visibility, and unified 12-month calendar cutoff', async (t) => {
  const pool = await createPglitePool({ t });

  // 1. PAY-LOCK-01: SQL lock-order verification on reconcileNextMomoPayment
  const momoSettings = { enabled: true, partnerCode: 'MOMO_FIXTURE', accessKey: 'fixture_access', secretKey: 'fixture-secret-not-a-merchant-key', environment: 'sandbox' };
  await writeRecord(pool, TEST_CONFIG, 'payment_momo', momoSettings, 0, { username: 'owner', role: 'owner', source: 'bootstrap' });
  const ordMomo = (await pool.query(
    `INSERT INTO orders (order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, total_vnd)
     VALUES ('GR-PAYLOCK-01', 'MoMo Buyer', 'momo@example.invalid', '0904000001', '1 Le Loi', 'Hà Nội', 'momo', 'pending', 'pending', 200000, 200000) RETURNING id`
  )).rows[0];
  await pool.query(
    `INSERT INTO payment_attempts (order_id, provider, transaction_ref, provider_request_id, amount_vnd, status, next_status_check_at, expires_at)
     VALUES ($1, 'momo', 'GR-PAYLOCK-01', 'REQ-PAYLOCK-01', 200000, 'pending', now() - interval '1 minute', now() + interval '1 hour')`,
    [ordMomo.id]
  );

  const trace = [];
  const tracedPool = {
    query: (s, p) => { trace.push(String(s)); return pool.query(s, p); },
    connect: async () => {
      const c = await pool.connect();
      return { query: (s, p) => { trace.push(String(s)); return c.query(s, p); }, release: () => c.release() };
    }
  };
  const recRes = await reconcileNextMomoPayment(tracedPool, TEST_CONFIG, {
    fetcher: async (_url, init) => {
      const reqBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        partnerCode: 'MOMO_FIXTURE', orderId: reqBody.orderId, requestId: reqBody.requestId,
        amount: 200000, transId: 999888, resultCode: 0, refundTrans: [], message: 'Success'
      }));
    },
    finance: { recordFullOrderPayment: async () => {} }
  });
  assert.equal(recRes.checked, true);
  assert.equal(recRes.error, undefined);
  const txStart = trace.findIndex((s) => /pg_advisory_xact_lock\(hashtext\('gaeru:payment-config:momo'\)\)/i.test(s));
  const txTrace = trace.slice(txStart);
  const orderLockIdx = txTrace.findIndex((s) => /SELECT id FROM orders WHERE id\s*=\s*\$1\s+FOR UPDATE/i.test(s));
  const attemptLockIdx = txTrace.findIndex((s) => /FROM payment_attempts WHERE id\s*=\s*\$1 AND status_check_token\s*=\s*\$2 FOR UPDATE/i.test(s));
  assert.ok(orderLockIdx >= 0 && attemptLockIdx > orderLockIdx, `PAY-LOCK-01: expected orders FOR UPDATE (${orderLockIdx}) before payment_attempts FOR UPDATE (${attemptLockIdx})`);

  // 2. MOMO-STALE-01: Unsettled MoMo refund >72h surfaces in listStaleUnsettledMomoRefunds AND operations queues with health='attention'
  await pool.query(
    `INSERT INTO momo_refunds (order_id, order_number, refund_order_id, request_id, original_trans_id, amount_vnd, status, environment, created_by, created_at)
     VALUES ($1, 'GR-PAYLOCK-01', 'RF-STALE-01', 'RQ-STALE-01', 999888, 200000, 'ambiguous', 'sandbox', 'owner', now() - interval '80 hours')`,
    [ordMomo.id]
  );
  const staleList = await listStaleUnsettledMomoRefunds(pool);
  assert.equal(staleList.length, 1);
  assert.equal(staleList[0].manualReconciliationRequired, true);
  assert.equal(staleList[0].loyaltyHoldActive, true);
  assert.ok(staleList[0].ageHours >= 79);

  const app = express();
  app.use((req, _res, next) => { req.admin = { username: 'owner', role: 'owner', source: 'bootstrap' }; next(); });
  app.use(createOperationsQueues(pool, {}));
  const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const qSummary = await (await fetch(`http://127.0.0.1:${server.address().port}/owner/operations/queues`)).json();
  const momoQueue = qSummary.queues.find((q) => q.id === 'momo-refund');
  assert.ok(momoQueue);
  assert.equal(momoQueue.staleCount, 1);
  assert.equal(momoQueue.counts.unknown, 1);
  assert.equal(momoQueue.health, 'attention');

  // 3. XU-PREVIEW-01: Single preview & batch preview agree 100% on exact 12-month calendar boundary (using PG interval '12 months')
  const custXu = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, active) VALUES ('Xu Boundary', 'xu-b@example.invalid', '0904000002', true) RETURNING id`
  )).rows[0];
  await pool.query(`INSERT INTO customer_loyalty (customer_id, points_balance, expires_at) VALUES ($1, 0, NULL)`, [custXu.id]);
  const ordXu = (await pool.query(
    `INSERT INTO orders (order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, total_vnd)
     VALUES ('GR-XU-BOUND-1', $1, 'Xu Boundary', 'xu-b@example.invalid', '0904000002', '1 Le Loi', 'Hà Nội', 'cod', 'paid', 'completed', 200000, 150000) RETURNING id`,
    [custXu.id]
  )).rows[0];
  // Legacy redemption (no expiry snapshot) created 12 months - 2 hours ago -> still active by PG interval '12 months'
  await pool.query(
    `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key, created_at)
     VALUES ($1, $2, 'redeem', -50000, 0, 'Legacy redeem', 'redeem:legacy-bound-1', now() - interval '12 months' + interval '2 hours')`,
    [custXu.id, ordXu.id]
  );
  const singlePrev = await previewEarnClawback(pool, { customerId: custXu.id, orderId: ordXu.id });
  const batchPrev = (await previewEarnClawbackBatch(pool, [{ customerId: custXu.id, orderId: ordXu.id }])).get(ordXu.id);
  assert.equal(batchPrev.redeemRefundPastExpiry, singlePrev.redeemRefundPastExpiry);
  assert.equal(batchPrev.redeemRefundExpiryState, singlePrev.redeemRefundExpiryState);

  // Second order past PG interval '12 months' by 2 hours -> BOTH single & batch classify as expired
  const ordXu2 = (await pool.query(
    `INSERT INTO orders (order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, total_vnd)
     VALUES ('GR-XU-BOUND-2', $1, 'Xu Boundary', 'xu-b@example.invalid', '0904000002', '1 Le Loi', 'Hà Nội', 'cod', 'paid', 'completed', 200000, 150000) RETURNING id`,
    [custXu.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key, created_at)
     VALUES ($1, $2, 'redeem', -50000, 0, 'Legacy expired redeem', 'redeem:legacy-bound-2', now() - interval '12 months' - interval '2 hours')`,
    [custXu.id, ordXu2.id]
  );
  const singlePrevExp = await previewEarnClawback(pool, { customerId: custXu.id, orderId: ordXu2.id });
  const batchPrevExp = (await previewEarnClawbackBatch(pool, [{ customerId: custXu.id, orderId: ordXu2.id }])).get(ordXu2.id);
  assert.equal(singlePrevExp.redeemRefundPastExpiry, true);
  assert.equal(batchPrevExp.redeemRefundPastExpiry, true);
});
