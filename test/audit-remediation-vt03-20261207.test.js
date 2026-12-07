'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');

const { createPglitePool } = require('./helpers/pglite-pool');
const { seal } = require('../src/totp');
const { spxAdapter, resolveFirstValidCarrierTime } = require('../src/shipping-adapters');
const {
  createShippingManagement,
  syncShipmentTracking,
  handleCarrierWebhook
} = require('../src/shipping-management');
const { checkReturnEligibility } = require('../src/order-after-sales');
const { getOrderTrackingDetails } = require('../src/tracking-api');

const WEBHOOK_SECRET = 'vt03-spx-synthetic-webhook-secret-32c';
const TEST_CONFIG = {
  NODE_ENV: 'test',
  SESSION_SECRET: 'vt03-synthetic-session-secret-0123456789abcdef'
};

function makeSpxFetcher(data) {
  return async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ code: 0, data })
  });
}

async function seedSpxSettings(pool) {
  const settings = {
    enabled: true,
    accountId: 'SHOP-VT03-SYNTH',
    secret: 'spx-synth-token',
    webhookSecret: WEBHOOK_SECRET
  };
  await pool.query(
    `INSERT INTO store_settings (setting_key, setting_value)
     VALUES ('private_admin:shipping_spx', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [JSON.stringify({ version: 1, cipher: seal(JSON.stringify(settings), TEST_CONFIG.SESSION_SECRET) })]
  );
  return settings;
}

async function seedShipment(pool, {
  orderNumber,
  trackingNumber,
  status = 'delivering',
  orderStatus = 'shipped',
  paymentMethod = 'cod',
  paymentStatus = 'pending',
  providerEventTime = null,
  deliveredAt = null,
  deliveredAtSource = null,
  createdAt = new Date(Date.now() - 2 * 86400_000).toISOString(),
  withCustomer = true
}) {
  let customerId = null;
  if (withCustomer) {
    customerId = (await pool.query(
      `INSERT INTO customers (full_name, email, phone, active)
       VALUES ($1, $2, $3, true) RETURNING id`,
      [`Buyer ${orderNumber}`, `${orderNumber.toLowerCase()}@example.invalid`, '0907000111']
    )).rows[0].id;
  }
  const order = (await pool.query(
    `INSERT INTO orders (
       order_number, customer_id, customer_name, email, phone, address, city,
       payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd,
       delivered_at, delivered_at_source, created_at
     ) VALUES ($1, $2, 'Buyer VT03', 'vt03@example.invalid', '0907000111', '1 Le Loi', 'Hà Nội',
       $3, $4, $5, 400000, 0, 400000, $6::timestamptz, $7, $8::timestamptz)
     RETURNING *`,
    [orderNumber, customerId, paymentMethod, paymentStatus, orderStatus, deliveredAt, deliveredAtSource, createdAt]
  )).rows[0];
  const shipment = (await pool.query(
    `INSERT INTO carrier_shipments (
       order_id, carrier_id, tracking_number, carrier_order_id, status,
       cod_amount_vnd, provider_event_time, delivered_at, delivered_at_source, created_at
     ) VALUES ($1, 'spx', $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8, $9::timestamptz)
     RETURNING *`,
    [order.id, trackingNumber, orderNumber, status, paymentMethod === 'cod' ? 400000 : 0, providerEventTime, deliveredAt, deliveredAtSource, createdAt]
  )).rows[0];
  return { order, shipment, customerId };
}

async function postSpxWebhook(baseUrl, payload, { secret = WEBHOOK_SECRET } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (secret !== null) headers['x-webhook-secret'] = secret;
  return fetch(`${baseUrl}/api/shipping/spx/webhook`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
}

test('VT-03: SPX webhook & polling decouple status-event clock from delivery-evidence clock across VT03-01..VT03-20', async (t) => {
  const pool = await createPglitePool({ t });
  await seedSpxSettings(pool);

  const recordedFinanceReceipts = [];
  const mockFinance = {
    recordFullOrderPayment: async (...args) => { recordedFinanceReceipts.push(args); }
  };

  const app = express();
  app.use(express.json());
  app.use('/api', createShippingManagement(pool, TEST_CONFIG, { finance: mockFinance }).publicApi);
  app.use((err, _req, res, _next) => {
    res.status(err?.status || 500).json({ error: err?.message || 'Internal error' });
  });
  const server = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Fixed recent reference clocks relative to now so they always stay within 7-day & skew bounds
  const nowMs = Date.now();
  const tCreate = new Date(nowMs - 2 * 86400_000).toISOString();
  const tDeliv1100 = new Date(nowMs - 15 * 60_000); // "11:00"
  const tDb1105 = new Date(nowMs - 10 * 60_000);    // "11:05"
  const tEvt1110 = new Date(nowMs - 5 * 60_000);    // "11:10"
  const tStale1102 = new Date(nowMs - 13 * 60_000); // "11:02" (< 11:05)
  const tFuture = new Date(nowMs + 2 * 86400_000);  // +2 days (out of skew bounds)
  const tPreCreate = new Date(nowMs - 5 * 86400_000); // before shipment created_at

  // --- VT03-01: Event 11:10, delivery 11:00, DB event 11:05 -> MUST advance to delivered with BOTH clocks preserved ---
  const c01 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-01',
    trackingNumber: 'SPX-VT03-01',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res01 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-01',
    status: 'Delivered',
    event_id: 'vt03-01-evt',
    timestamp: tEvt1110.toISOString(),
    delivered_time: tDeliv1100.toISOString(),
    description: 'Đã giao cho khách'
  });
  assert.equal(res01.status, 200);
  const body01 = await res01.json();
  assert.equal(body01.processed, true, 'VT03-01: Valid 11:10 event with 11:00 delivery must NOT be rejected as stale');
  assert.equal(body01.normalizedStatus, 'delivered');
  const s01 = (await pool.query('SELECT status, provider_event_time, delivered_at, delivered_at_source, cod_settlement_status FROM carrier_shipments WHERE id = $1', [c01.shipment.id])).rows[0];
  const o01 = (await pool.query('SELECT status, payment_status, delivered_at, delivered_at_source FROM orders WHERE id = $1', [c01.order.id])).rows[0];
  assert.equal(s01.status, 'delivered');
  assert.equal(new Date(s01.provider_event_time).toISOString(), tEvt1110.toISOString(), 'provider_event_time must store 11:10 status event');
  assert.equal(new Date(s01.delivered_at).toISOString(), tDeliv1100.toISOString(), 'delivered_at must store 11:00 verified delivery');
  assert.equal(s01.delivered_at_source, 'carrier_event');
  assert.equal(o01.status, 'completed');
  assert.equal(o01.delivered_at_source, 'carrier_event');
  assert.equal(new Date(o01.delivered_at).toISOString(), tDeliv1100.toISOString());
  // VT03-18: COD delivery does NOT record finance settlement receipt before COD settlement
  assert.equal(recordedFinanceReceipts.length, 0);
  assert.notEqual(s01.cod_settlement_status, 'settled');
  // VT03-19: Tracking lookup & return eligibility agree with backend 11:00 delivered_at
  const trk01 = await getOrderTrackingDetails(pool, { orderNumber: 'GR-VT03-01', challenge: '0907000111' });
  assert.equal(trk01.found, true);
  assert.equal(checkReturnEligibility(o01, null, null, s01).eligible, true);

  // --- VT03-08: Exact replay of VT03-01 must NOT duplicate Xu earn or history ---
  const res08 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-01',
    status: 'Delivered',
    event_id: 'vt03-01-evt',
    timestamp: tEvt1110.toISOString(),
    delivered_time: tDeliv1100.toISOString()
  });
  assert.equal((await res08.json()).duplicate, true);
  const xu01 = Number((await pool.query(`SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'`, [c01.order.id])).rows[0].c);
  assert.equal(xu01, 1);

  // --- VT03-10 & VT03-11: Delivered with carrier_event stays immutable; backward/cancelled status blocked ---
  const res10 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-01',
    status: 'Delivered',
    event_id: 'vt03-10-other-deliv',
    timestamp: new Date(nowMs - 2 * 60_000).toISOString(),
    delivered_time: new Date(nowMs - 3 * 60_000).toISOString()
  });
  assert.equal((await res10.json()).processed, false);
  const s10 = (await pool.query('SELECT delivered_at, delivered_at_source FROM carrier_shipments WHERE id = $1', [c01.shipment.id])).rows[0];
  assert.equal(new Date(s10.delivered_at).toISOString(), tDeliv1100.toISOString());

  const res11 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-01',
    status: 'Cancelled',
    event_id: 'vt03-11-cancel',
    timestamp: new Date(nowMs - 1 * 60_000).toISOString()
  });
  assert.equal((await res11.json()).processed, false);
  assert.equal((await pool.query('SELECT status FROM carrier_shipments WHERE id = $1', [c01.shipment.id])).rows[0].status, 'delivered');

  // --- VT03-02: Stale event (11:02 < 11:05) with valid delivery (11:00) on delivering shipment MUST be rejected ---
  const c02 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-02',
    trackingNumber: 'SPX-VT03-02',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res02 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-02',
    status: 'Delivered',
    event_id: 'vt03-02-stale',
    timestamp: tStale1102.toISOString(),
    delivered_time: tDeliv1100.toISOString()
  });
  const body02 = await res02.json();
  assert.equal(body02.processed, false);
  assert.match(body02.reason, /stale_event_timestamp/);
  assert.equal((await pool.query('SELECT status FROM carrier_shipments WHERE id = $1', [c02.shipment.id])).rows[0].status, 'delivering');

  // --- VT03-03: New event (11:10), missing delivery -> completes as sync_fallback, no fabricated carrier_event ---
  const c03 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-03',
    trackingNumber: 'SPX-VT03-03',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res03 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-03',
    status: 'Delivered',
    timestamp: tEvt1110.toISOString()
  });
  assert.equal((await res03.json()).processed, true);
  const s03 = (await pool.query('SELECT provider_event_time, delivered_at_source FROM carrier_shipments WHERE id = $1', [c03.shipment.id])).rows[0];
  assert.equal(s03.delivered_at_source, 'sync_fallback');
  assert.equal(new Date(s03.provider_event_time).toISOString(), tEvt1110.toISOString());

  // --- VT03-09: Already delivered with sync_fallback (provider_event_time=11:10), follow-up WITHOUT event_id adds delivered_time=11:00 -> upgrades ONCE without rewinding provider_event_time or duplicating Xu ---
  const res09 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-03',
    status: 'Delivered',
    timestamp: tEvt1110.toISOString(),
    delivered_time: tDeliv1100.toISOString()
  });
  const body09 = await res09.json();
  assert.equal(body09.evidenceUpgraded, true);
  assert.equal(body09.deliveredAtSource, 'carrier_event');
  const s09 = (await pool.query('SELECT provider_event_time, delivered_at, delivered_at_source FROM carrier_shipments WHERE id = $1', [c03.shipment.id])).rows[0];
  assert.equal(new Date(s09.delivered_at).toISOString(), tDeliv1100.toISOString());
  assert.equal(new Date(s09.provider_event_time).toISOString(), tEvt1110.toISOString(), 'Upgrade MUST NOT rewind provider_event_time from 11:10 back to 11:00');
  const xu03 = Number((await pool.query(`SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'`, [c03.order.id])).rows[0].c);
  assert.equal(xu03, 1, 'Evidence upgrade must NOT double-award GAERU Xu');

  // --- VT03-04: Valid delivery (11:00), missing event -> honors missing-event policy, does NOT overwrite provider_event_time with 11:00 ---
  const c04 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-04',
    trackingNumber: 'SPX-VT03-04',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res04 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-04',
    status: 'Delivered',
    event_id: 'vt03-04-no-evt',
    delivered_time: tDeliv1100.toISOString()
  });
  assert.equal((await res04.json()).processed, true);
  const s04 = (await pool.query('SELECT provider_event_time, delivered_at, delivered_at_source FROM carrier_shipments WHERE id = $1', [c04.shipment.id])).rows[0];
  assert.equal(new Date(s04.provider_event_time).toISOString(), tDb1105.toISOString(), 'Missing event clock must keep existing 11:05 provider_event_time intact');
  assert.equal(new Date(s04.delivered_at).toISOString(), tDeliv1100.toISOString());
  assert.equal(s04.delivered_at_source, 'carrier_event');

  // --- VT03-05: Malformed delivery, valid event (11:10) -> transition succeeds as sync_fallback ---
  const c05 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-05',
    trackingNumber: 'SPX-VT03-05',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res05 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-05',
    status: 'Delivered',
    event_id: 'vt03-05-bad-deliv',
    timestamp: tEvt1110.toISOString(),
    delivered_time: 'not-a-valid-date'
  });
  assert.equal((await res05.json()).processed, true);
  const s05 = (await pool.query('SELECT provider_event_time, delivered_at_source FROM carrier_shipments WHERE id = $1', [c05.shipment.id])).rows[0];
  assert.equal(s05.delivered_at_source, 'sync_fallback');
  assert.equal(new Date(s05.provider_event_time).toISOString(), tEvt1110.toISOString());

  // --- VT03-06: Malformed event, valid delivery -> MUST NOT bypass stale check when DB already has provider_event_time ---
  const c06 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-06',
    trackingNumber: 'SPX-VT03-06',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res06 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-06',
    status: 'Delivered',
    event_id: 'vt03-06-bad-evt',
    timestamp: '99/99/9999',
    delivered_time: tDeliv1100.toISOString()
  });
  const body06 = await res06.json();
  assert.equal(body06.processed, false);
  assert.match(body06.reason, /invalid_event_timestamp/);
  assert.equal((await pool.query('SELECT status FROM carrier_shipments WHERE id = $1', [c06.shipment.id])).rows[0].status, 'delivering');

  // --- VT03-07: Both timestamps missing/invalid -> safe handling, never fabricates carrier_event ---
  const c07 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-07',
    trackingNumber: 'SPX-VT03-07',
    providerEventTime: null,
    createdAt: tCreate
  });
  const res07 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-07',
    status: 'Delivered',
    event_id: 'vt03-07-both-missing'
  });
  assert.equal((await res07.json()).processed, true);
  const s07 = (await pool.query('SELECT provider_event_time, delivered_at_source FROM carrier_shipments WHERE id = $1', [c07.shipment.id])).rows[0];
  assert.equal(s07.provider_event_time, null);
  assert.equal(s07.delivered_at_source, 'sync_fallback');

  // --- VT03-12: Invalid webhook secret & unknown tracking number rejected cleanly ---
  const res12BadSig = await postSpxWebhook(baseUrl, { tracking_number: 'SPX-VT03-01', status: 'Delivered' }, { secret: 'wrong-secret' });
  assert.equal(res12BadSig.status, 401);
  const res12Unknown = await postSpxWebhook(baseUrl, { tracking_number: 'SPX-DOES-NOT-EXIST', status: 'Delivered' });
  assert.equal(res12Unknown.status, 200);
  assert.equal((await res12Unknown.json()).processed, false);

  // --- VT03-13: UTC, UTC+7, and Unix epoch seconds normalize consistently without 7-hour drift ---
  const utcIso = '2026-12-07T04:00:00.000Z';
  const ictStr = '2026-12-07 11:00:00'; // default +07:00
  const epochSec = Math.floor(Date.parse(utcIso) / 1000);
  assert.equal(resolveFirstValidCarrierTime([ictStr]).value.toISOString(), utcIso);
  assert.equal(resolveFirstValidCarrierTime([epochSec]).value.toISOString(), utcIso);
  assert.equal(resolveFirstValidCarrierTime([String(epochSec)]).value.toISOString(), utcIso);

  // --- VT03-14: Future event timestamp cannot poison provider_event_time; future/pre-creation delivery rejected ---
  const c14a = await seedShipment(pool, {
    orderNumber: 'GR-VT03-14A',
    trackingNumber: 'SPX-VT03-14A',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res14a = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-14A',
    status: 'Delivered',
    event_id: 'vt03-14a-future-evt',
    timestamp: tFuture.toISOString(),
    delivered_time: tDeliv1100.toISOString()
  });
  const body14a = await res14a.json();
  assert.equal(body14a.processed, false);
  assert.match(body14a.reason, /invalid_event_timestamp/);
  assert.equal(new Date((await pool.query('SELECT provider_event_time FROM carrier_shipments WHERE id = $1', [c14a.shipment.id])).rows[0].provider_event_time).toISOString(), tDb1105.toISOString());

  const c14b = await seedShipment(pool, {
    orderNumber: 'GR-VT03-14B',
    trackingNumber: 'SPX-VT03-14B',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res14b = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-14B',
    status: 'Delivered',
    event_id: 'vt03-14b-precreate-deliv',
    timestamp: tEvt1110.toISOString(),
    delivered_time: tPreCreate.toISOString()
  });
  assert.equal((await res14b.json()).processed, true);
  assert.equal((await pool.query('SELECT delivered_at_source FROM carrier_shipments WHERE id = $1', [c14b.shipment.id])).rows[0].delivered_at_source, 'sync_fallback');

  // --- VT03-15: SPX Polling with event_time=11:10 & delivered_time=11:00 vs DB 11:05 succeeds AND late delivering webhook cannot downgrade ---
  const c15 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-15',
    trackingNumber: 'SPX-VT03-15',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const poll15 = await syncShipmentTracking(pool, TEST_CONFIG, {
    orderId: c15.order.id,
    actor: { username: 'vt03_worker', source: 'shipping_worker' },
    fetcher: makeSpxFetcher({
      status: 'Delivered',
      status_description: 'Giao thành công',
      event_time: tEvt1110.toISOString(),
      delivered_time: tDeliv1100.toISOString()
    })
  });
  assert.equal(poll15.processed, true, 'VT03-15: SPX polling must also decouple event_time=11:10 from delivered_time=11:00');
  const s15 = (await pool.query('SELECT status, provider_event_time, delivered_at, delivered_at_source FROM carrier_shipments WHERE id = $1', [c15.shipment.id])).rows[0];
  assert.equal(s15.status, 'delivered');
  assert.equal(new Date(s15.provider_event_time).toISOString(), tEvt1110.toISOString());
  assert.equal(new Date(s15.delivered_at).toISOString(), tDeliv1100.toISOString());
  assert.equal(s15.delivered_at_source, 'carrier_event');

  // Late out-of-order webhook (delivering @ 11:08) cannot regress status or clock
  const lateWh15 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-15',
    status: 'Delivering',
    event_id: 'vt03-15-late-delivering',
    timestamp: new Date(nowMs - 7 * 60_000).toISOString()
  });
  assert.equal((await lateWh15.json()).processed, false);
  assert.equal((await pool.query('SELECT status FROM carrier_shipments WHERE id = $1', [c15.shipment.id])).rows[0].status, 'delivered');

  // --- VT03-20: Malformed primary field does NOT shadow valid fallback within the SAME semantic group ---
  const c20 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-20',
    trackingNumber: 'SPX-VT03-20',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const res20 = await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-20',
    status: 'Delivered',
    event_id: 'vt03-20-fallback-group',
    timestamp: 'bad-primary-timestamp',
    event_time: tEvt1110.toISOString(),
    delivered_time: 'bad-primary-delivery',
    delivery_time: tDeliv1100.toISOString()
  });
  assert.equal((await res20.json()).processed, true);
  const s20 = (await pool.query('SELECT provider_event_time, delivered_at, delivered_at_source FROM carrier_shipments WHERE id = $1', [c20.shipment.id])).rows[0];
  assert.equal(new Date(s20.provider_event_time).toISOString(), tEvt1110.toISOString());
  assert.equal(new Date(s20.delivered_at).toISOString(), tDeliv1100.toISOString());
  assert.equal(s20.delivered_at_source, 'carrier_event');

  // Also check SPX adapter unit contract for VT03-20 & VT03-01
  const adapter20 = await spxAdapter.queryTracking(
    { accountId: 'SHOP-VT03', secret: 'tok' },
    { trackingNumber: 'SPX-VT03-20' },
    {
      fetcher: makeSpxFetcher({
        status: 'Delivered',
        timestamp: 'bad-ts',
        event_time: tEvt1110.toISOString(),
        delivered_time: 'bad-deliv',
        delivery_time: tDeliv1100.toISOString()
      })
    }
  );
  assert.equal(adapter20.providerEventAt, tEvt1110.toISOString());
  assert.equal(adapter20.verifiedDeliveryAt, tDeliv1100.toISOString());
  assert.equal(adapter20.deliveryTimeVerified, true);
  assert.equal(adapter20.eventTimeMalformed, false);

  // --- VT03-18b: Prepaid unpaid bank_transfer order stays uncompleted on delivered webhook ---
  const c18 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-18',
    trackingNumber: 'SPX-VT03-18',
    paymentMethod: 'bank_transfer',
    paymentStatus: 'pending',
    orderStatus: 'confirmed',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  await postSpxWebhook(baseUrl, {
    tracking_number: 'SPX-VT03-18',
    status: 'Delivered',
    event_id: 'vt03-18-unpaid',
    timestamp: tEvt1110.toISOString(),
    delivered_time: tDeliv1100.toISOString()
  });
  const o18 = (await pool.query('SELECT status, payment_status FROM orders WHERE id = $1', [c18.order.id])).rows[0];
  assert.equal(o18.status, 'confirmed', 'Unpaid non-COD order must not auto-complete or earn Xu');
  assert.equal(Number((await pool.query(`SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1`, [c18.order.id])).rows[0].c), 0);

  // --- VT03-17: Atomic rollback if DB fails mid-transaction between shipment update and order completion ---
  const c17 = await seedShipment(pool, {
    orderNumber: 'GR-VT03-17',
    trackingNumber: 'SPX-VT03-17',
    providerEventTime: tDb1105.toISOString(),
    createdAt: tCreate
  });
  const failingPool = {
    query: (sql, params) => pool.query(sql, params),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql, params) => {
          if (/UPDATE orders SET status = \$2/i.test(String(sql))) {
            return Promise.reject(Object.assign(new Error('Simulated mid-tx order update failure'), { code: 'XX000' }));
          }
          return client.query(sql, params);
        },
        release: () => client.release()
      };
    }
  };
  await assert.rejects(
    () => handleCarrierWebhook(failingPool, TEST_CONFIG, 'spx', {
      tracking_number: 'SPX-VT03-17',
      status: 'Delivered',
      event_id: 'vt03-17-rollback',
      timestamp: tEvt1110.toISOString(),
      delivered_time: tDeliv1100.toISOString()
    }, { headers: { 'x-webhook-secret': WEBHOOK_SECRET } }),
    /Simulated mid-tx order update failure/
  );
  const s17 = (await pool.query('SELECT status, delivered_at FROM carrier_shipments WHERE id = $1', [c17.shipment.id])).rows[0];
  const o17 = (await pool.query('SELECT status FROM orders WHERE id = $1', [c17.order.id])).rows[0];
  const wh17 = Number((await pool.query(`SELECT count(*)::int AS c FROM carrier_webhook_events WHERE tracking_number = 'SPX-VT03-17'`, [])).rows[0].c);
  assert.equal(s17.status, 'delivering', 'VT03-17: Shipment status must roll back cleanly');
  assert.equal(s17.delivered_at, null);
  assert.equal(o17.status, 'shipped');
  assert.equal(wh17, 0, 'VT03-17: Webhook event record must also roll back so retry can succeed');
});
