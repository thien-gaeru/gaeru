const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { webcrypto } = crypto;
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase } = require('../src/migrate');
const { createStoreApi } = require('../src/store-api');
const { createMarketing } = require('../src/marketing');
const {
  handleCarrierWebhook,
  processNextCarrierWebhookInboxBatch,
  startCarrierWebhookInboxWorker,
  nudgeCarrierWebhookInboxWorker
} = require('../src/shipping-management');
const { seal } = require('../src/totp');

async function createTestPool(t) {
  const db = await PGlite.create();
  let txChain = Promise.resolve();
  const rawQuery = async (sql, params) => {
    const res = !params && typeof sql === 'string' && sql.includes(';')
      ? (await db.exec(sql)).at(-1)
      : await db.query(sql, params);
    const rows = res?.rows || [];
    return { ...res, rows, rowCount: res?.affectedRows ?? rows.length };
  };
  const pool = {
    query: (sql, params) => {
      const next = txChain.then(() => rawQuery(sql, params));
      txChain = next.catch(() => {});
      return next;
    },
    connect: async () => {
      let releaseLock;
      const myTurn = txChain;
      txChain = txChain.then(() => new Promise((resolve) => { releaseLock = resolve; }));
      await myTurn;
      let released = false;
      return {
        query: (sql, params) => rawQuery(sql, params),
        release: () => {
          if (!released) {
            released = true;
            releaseLock();
          }
        }
      };
    }
  };
  await migrateDatabase(pool);
  t.after(() => db.close());
  return pool;
}

function deviceStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: (n) => [...values.keys()][n],
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: (k) => values.delete(k)
  };
}

function createCheckoutBrowserHarness({ baseUrl, session = { customer: null }, sharedStorage, tabStorage, search = '?variant=fixture' }) {
  const { parseHTML } = require('linkedom');
  const { document, window: domWindow } = parseHTML('<html><head></head><body><main><section id="checkout-content"></section></main></body></html>');
  const root = document.querySelector('#checkout-content');
  const htmlDesc = Object.getOwnPropertyDescriptor(domWindow.Element.prototype, 'innerHTML');
  Object.defineProperty(root, 'innerHTML', {
    get() { return htmlDesc.get.call(this); },
    set(value) {
      htmlDesc.set.call(this, value);
      const f = this.querySelector('form');
      if (!f) return;
      f.elements = Object.fromEntries([...f.querySelectorAll('[name]')].map((x) => [x.name, x]));
      for (const sel of f.querySelectorAll('select')) {
        Object.defineProperty(sel, 'value', { value: sel.querySelector('option')?.value || '', writable: true });
      }
    }
  });
  const commerce = fs.readFileSync(path.join(__dirname, '../commerce.js'), 'utf8');
  const checkoutFlow = require('../checkout-flow');
  const windowObj = {
    GAERUCustomerSession: { ...session, async refresh() {} },
    addEventListener() {},
    GAERUCheckout: {
      ...checkoutFlow,
      hydrateContact() {},
      bindRecoveryConsent() {},
      watchBankTransfer() {}
    }
  };
  const ctx = vm.createContext({
    document,
    window: windowObj,
    localStorage: sharedStorage,
    sessionStorage: tabStorage,
    location: { search, assign() {} },
    crypto: webcrypto,
    TextEncoder,
    Headers,
    FormData,
    URLSearchParams,
    CustomEvent: domWindow.CustomEvent,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    fetch: (url, opts = {}) => fetch(baseUrl + url, opts)
  });
  vm.runInContext(commerce.replace(/bindGlobalControls\(\);\s*initializeStore\(\);\s*$/, ''), ctx);
  return { ctx, root, document, domWindow };
}

test('CHECKOUT-PRICE-01: rejects unconfirmed voucher/bundle/total changes before holding stock/Xu/voucher or calling MoMo, syncs UI before/after, preserves idempotent replay and backward compatibility', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);

  const custId = (await pool.query(
    "INSERT INTO customers(email,full_name,active) VALUES('price-buyer@example.invalid','Khach Gia',true) RETURNING id"
  )).rows[0].id;
  await pool.query(
    "INSERT INTO customer_loyalty(customer_id,points_balance,tier) VALUES($1,50000,'silver') ON CONFLICT(customer_id) DO UPDATE SET points_balance=50000",
    [custId]
  );

  const prodId = (await pool.query(
    "INSERT INTO products(name,slug,category,active) VALUES('Micro WaveF','micro-wave-f','audio',true) RETURNING id"
  )).rows[0].id;
  const var1 = (await pool.query(
    "INSERT INTO product_variants(product_id,name,sku,price_vnd,stock_quantity,active) VALUES($1,'USB-C','WF-V1',300000,10,true) RETURNING id",
    [prodId]
  )).rows[0].id;
  const var2 = (await pool.query(
    "INSERT INTO product_variants(product_id,name,sku,price_vnd,stock_quantity,active) VALUES($1,'Lightning','WF-V2',200000,10,true) RETURNING id",
    [prodId]
  )).rows[0].id;

  await pool.query(
    "INSERT INTO store_settings(setting_key,setting_value) VALUES('shipping_rates',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=$1",
    [JSON.stringify({ 'Toàn quốc': 0 })]
  );

  // Create active voucher WAVEF30 (30,000 VND fixed) granted to customer
  const voucherId = (await pool.query(
    `INSERT INTO marketing_vouchers(code,title,kind,amount,max_discount_vnd,min_spend_vnd,starts_at,ends_at,total_limit,per_customer_limit,public_claim,active)
     VALUES('WAVEF30','Giam 30k','fixed',30000,30000,100000,now()-interval '1 day',now()+interval '7 days',100,10,true,true) RETURNING id`
  )).rows[0].id;
  await pool.query("INSERT INTO customer_vouchers(customer_id,voucher_id,source) VALUES($1,$2,'saved')", [custId, voucherId]);

  const paymentChannels = {
    methods: ['cod', 'bank_transfer', 'momo'],
    bankTransfer: { bankName: 'MB Bank', accountNumber: '0987654321', accountHolder: 'GAERU', transferSyntax: 'GAERU {MA_DON}' },
    configs: {
      bank_transfer: { bankName: 'MB Bank', bankId: 'MB', accountNumber: '0987654321', accountHolder: 'GAERU', transferSyntax: 'GAERU {MA_DON}', qrTemplate: 'compact2' },
      momo: { partnerCode: 'MOMO_TEST', accessKey: 'AK', secretKey: 'SK', endpoint: 'https://test-payment.momo.vn/v2/gateway/api/create' }
    }
  };

  let momoGatewayCalls = 0;
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('momo.vn')) {
      momoGatewayCalls++;
      return { ok: true, status: 200, json: async () => ({ resultCode: 0, payUrl: 'https://test-payment.momo.vn/pay/wf' }) };
    }
    return origFetch(url, opts);
  };
  t.after(() => { global.fetch = origFetch; });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.sessionID = 'sess-wave-f';
    req.session = { csrfToken: 'csrf-wf', customer: { id: custId } };
    req.paymentChannels = paymentChannels;
    next();
  });
  app.get('/api/csrf', (_req, res) => res.json({ csrfToken: 'csrf-wf' }));
  app.get('/api/settings/public', (_req, res) => res.json({
    ordersEnabled: true,
    paymentMethods: ['cod', 'bank_transfer', 'momo'],
    bankTransfer: paymentChannels.bankTransfer,
    shippingRates: { 'Toàn quốc': 0 }
  }));
  const marketing = createMarketing(pool);
  app.use('/api/customer/marketing', marketing.customer);
  app.use('/api', marketing.publicApi);
  app.use('/api', createStoreApi(pool, {
    ordersEnabled: true,
    getPaymentChannels: async () => paymentChannels,
    config: { SESSION_SECRET: 'wave-f-test-secret-key-32-chars-minimum!' }
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const postOrder = async (body, idemKey) => {
    if (idemKey) {
      const issued = await origFetch(`${baseUrl}/api/orders/checkout-attempt/open`, {
        method: 'POST',
        headers: { 'X-CSRF-Token': 'csrf-wf', 'X-Checkout-Customer': custId, 'X-Idempotency-Key': idemKey }
      });
      assert.equal(issued.status, 200);
      idemKey = (await issued.json()).key;
    }
    const res = await origFetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'csrf-wf',
        ...(idemKey ? { 'X-Idempotency-Key': idemKey } : {})
      },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  // --- 1. Browser checkout: customer quotes WAVEF30 (30k -> 270k), admin lowers voucher to 10k, submit MUST block with 409 PRICE_CHANGED and show 270k -> 290k ---
  const shared = deviceStorage();
  const tab = deviceStorage();
  const h = createCheckoutBrowserHarness({
    baseUrl,
    session: { customer: { id: custId } },
    sharedStorage: shared,
    tabStorage: tab,
    search: `?variant=${var1}`
  });
  vm.runInContext(
    `products=[{id:'${prodId}',name:'Micro WaveF',active:true,variants:[{id:'${var1}',name:'USB-C',sku:'WF-V1',active:true,stockQuantity:10,priceVnd:300000}]}]`,
    h.ctx
  );
  await h.ctx.renderCheckout();
  const form = h.root.querySelector('form');
  form.elements.name.value = 'Khach Gia';
  form.elements.email.value = 'price-buyer@example.invalid';
  form.elements.phone.value = '0901234567';
  form.elements.address.value = '12 Le Loi, Hoan Kiem';
  form.elements.city.value = 'Hà Nội';
  form.elements.paymentMethod.value = 'cod';

  // Apply voucher at 30,000 VND
  const voucherInput = h.root.querySelector('#checkout-voucher-code');
  voucherInput.value = 'WAVEF30';
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150));
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /270\.000/);

  // Admin lowers voucher discount from 30,000 -> 10,000 while keeping voucher active & valid!
  await pool.query("UPDATE marketing_vouchers SET amount = 10000, max_discount_vnd = 10000 WHERE id = $1", [voucherId]);

  // Customer clicks Submit expecting 270,000 VND -> MUST be rejected with 409 PRICE_CHANGED!
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(Number((await pool.query('SELECT count(*)::int AS c FROM orders')).rows[0].c), 0, 'no order created on unconfirmed price rise');
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [var1])).rows[0].stock_quantity), 10, 'stock untouched');
  assert.equal(Number((await pool.query('SELECT points_balance FROM customer_loyalty WHERE customer_id=$1', [custId])).rows[0].points_balance), 50000, 'Xu untouched');
  assert.equal(Number((await pool.query('SELECT count(*)::int AS c FROM voucher_redemptions')).rows[0].c), 0, 'voucher not redeemed');
  assert.equal(tab.getItem(`gaeru-pending-checkout:${custId}`), null, 'definite PRICE_CHANGED rejection clears pending');

  const noticeEl = h.root.querySelector('[data-price-change-notice]');
  assert.equal(noticeEl.hidden, false, 'UI must display price change confirmation banner');
  assert.match(noticeEl.textContent, /270\.000/);
  assert.match(noticeEl.textContent, /290\.000/);
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /290\.000/, 'UI updates total to authoritative 290k');
  assert.match(form.querySelector('button[type="submit"]').textContent, /Xác nhận đặt hàng với giá mới/);

  // Customer explicitly confirms new 290,000 VND price -> order succeeds at 290,000 VND!
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 200));
  const ordersAfterConfirm = (await pool.query('SELECT order_number, total_vnd, discount_vnd FROM orders')).rows;
  assert.equal(ordersAfterConfirm.length, 1);
  assert.equal(Number(ordersAfterConfirm[0].total_vnd), 290000);
  assert.equal(Number(ordersAfterConfirm[0].discount_vnd), 10000);

  // --- 2. VietQR & MoMo also reject BEFORE holding stock/Xu/voucher or calling MoMo gateway ---
  for (const method of ['bank_transfer', 'momo']) {
    const r = await postOrder({
      customer: { name: 'Khach Gia', email: 'price-buyer@example.invalid', phone: '0901234567', address: '12 Le Loi, Hoan Kiem', city: 'Hà Nội', note: '' },
      paymentMethod: method,
      voucherCode: 'WAVEF30',
      loyaltyPointsToRedeem: 5000,
      expectedSubtotalVnd: 300000,
      expectedShippingFeeVnd: 0,
      expectedBundleDiscountVnd: 0,
      expectedVoucherDiscountVnd: 30000,
      expectedLoyaltyDiscountVnd: 5000,
      expectedTotalVnd: 265000,
      items: [{ variantId: var1, quantity: 1 }]
    }, crypto.randomBytes(32).toString('hex'));
    assert.equal(r.status, 409, `${method} must reject stale discount with 409`);
    assert.equal(r.body.code, 'PRICE_CHANGED');
    assert.equal(r.body.orderNotCreated, true);
    assert.equal(r.body.pricing.previous.totalVnd, 265000);
    assert.equal(r.body.pricing.current.totalVnd, 285000);
  }
  assert.equal(momoGatewayCalls, 0, 'MoMo gateway MUST NOT be called when price changed');
  assert.equal(Number((await pool.query('SELECT count(*)::int AS c FROM checkout_payment_intents')).rows[0].c), 0, 'no MoMo intent/holds created');
  assert.equal(Number((await pool.query('SELECT points_balance FROM customer_loyalty WHERE customer_id=$1', [custId])).rows[0].points_balance), 50000, 'Xu balance untouched');

  // --- 3. Bundle/combo expiration rejected with 409 PRICE_CHANGED ---
  const rBundle = await postOrder({
    customer: { name: 'Khach Gia', email: 'price-buyer@example.invalid', phone: '0901234567', address: '12 Le Loi, Hoan Kiem', city: 'Hà Nội', note: '' },
    paymentMethod: 'cod',
    expectedSubtotalVnd: 500000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 50000,
    expectedVoucherDiscountVnd: 0,
    expectedLoyaltyDiscountVnd: 0,
    expectedTotalVnd: 450000,
    items: [{ variantId: var1, quantity: 1 }, { variantId: var2, quantity: 1 }]
  }, crypto.randomBytes(32).toString('hex'));
  assert.equal(rBundle.status, 409);
  assert.equal(rBundle.body.code, 'PRICE_CHANGED');
  assert.equal(rBundle.body.pricing.previous.bundleDiscountVnd, 50000);
  assert.equal(rBundle.body.pricing.current.bundleDiscountVnd, 0);
  assert.equal(rBundle.body.pricing.current.totalVnd, 500000);

  // --- 4. Idempotent retry with SAME key for already-saved order returns saved order without re-pricing! ---
  const replayKey = crypto.randomBytes(32).toString('hex');
  const validBody = {
    customer: { name: 'Khach Gia', email: 'price-buyer@example.invalid', phone: '0901234567', address: '12 Le Loi, Hoan Kiem', city: 'Hà Nội', note: 'replay-test' },
    paymentMethod: 'cod',
    voucherCode: 'WAVEF30',
    expectedSubtotalVnd: 300000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 0,
    expectedVoucherDiscountVnd: 10000,
    expectedLoyaltyDiscountVnd: 0,
    expectedTotalVnd: 290000,
    items: [{ variantId: var1, quantity: 1 }]
  };
  const first = await postOrder(validBody, replayKey);
  assert.equal(first.status, 201);
  // Admin lowers voucher again to 5,000 VND AFTER order saved
  await pool.query("UPDATE marketing_vouchers SET amount = 5000, max_discount_vnd = 5000 WHERE id = $1", [voucherId]);
  const replayed = await postOrder(validBody, replayKey);
  assert.equal(replayed.status, 201, 'same-key idempotent retry MUST return saved order, not 409');
  assert.equal(replayed.body.order.orderNumber, first.body.order.orderNumber);
  assert.equal(Number(replayed.body.order.totalVnd), 290000);

  // --- 5. Backward compatibility: legacy API/mobile client omitting expectedTotalVnd still works ---
  const legacyRes = await postOrder({
    customer: { name: 'Khach Legacy', email: 'price-buyer@example.invalid', phone: '0901234567', address: '12 Le Loi, Hoan Kiem', city: 'Hà Nội', note: 'legacy' },
    paymentMethod: 'cod',
    expectedSubtotalVnd: 300000,
    expectedShippingFeeVnd: 0,
    items: [{ variantId: var1, quantity: 1 }]
  });
  assert.equal(legacyRes.status, 201, 'legacy client without expectedTotalVnd must remain compatible');
});

test('SHIP-LEASE-01: active leases on final attempt or TTL boundary are never revoked by concurrent quarantine; expired leases quarantine cleanly and row counts are exact', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const config = { NODE_ENV: 'test', SESSION_SECRET: 'ship-lease-01-secret-key-32-chars-min!' };
  const secret = 'spx-lease-secret-12345';
  await pool.query(
    `INSERT INTO store_settings (setting_key, setting_value)
     VALUES ('private_admin:shipping_spx', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [JSON.stringify({ version: 1, cipher: seal(JSON.stringify({ enabled: true, accountId: 'SHOP-L', secret: 'tok', webhookAuthMode: 'static_secret', webhookSecret: secret }), config.SESSION_SECRET) })]
  );

  // Seed unmatched webhook
  const track = 'SPX-LEASE01-001';
  const q = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track,
    event_id: 'EVT-LEASE-1',
    status: 'Delivered',
    timestamp: '2026-12-06T10:00:00Z',
    delivered_time: '2026-12-06T09:50:00Z'
  }, { headers: { 'x-webhook-secret': secret } });
  assert.equal(q.queued, true);

  // L01: Simulate Worker A having just claimed the FINAL attempt (attempts = 5 == maxAttempts, active lease_until in future)
  const workerAToken = crypto.randomUUID();
  await pool.query(
    `UPDATE carrier_webhook_inbox
        SET attempts = 5,
            lease_token = $2,
            lease_until = now() + interval '60 seconds',
            next_attempt_at = now() - interval '1 second'
      WHERE id = $1`,
    [q.inboxId, workerAToken]
  );

  // Worker B runs sweep with maxAttempts = 5 -> MUST NOT quarantine Worker A's active lease!
  const sweepB = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(sweepB.expired, 0, 'L01: Worker B MUST NOT quarantine actively leased final-attempt row');
  assert.equal(sweepB.claimed, 0);
  const rowStillLeased = (await pool.query('SELECT status, lease_token, attempts FROM carrier_webhook_inbox WHERE id=$1', [q.inboxId])).rows[0];
  assert.equal(rowStillLeased.status, 'pending');
  assert.equal(rowStillLeased.lease_token, workerAToken);

  // L04: Even if expires_at ticks past now() while Worker A holds an active lease, Worker B must not revoke it
  await pool.query("UPDATE carrier_webhook_inbox SET expires_at = now() - interval '1 second' WHERE id = $1", [q.inboxId]);
  const sweepBTtl = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(sweepBTtl.expired, 0, 'L04: active lease must not be revoked mid-flight at TTL boundary');
  assert.equal((await pool.query('SELECT status, lease_token FROM carrier_webhook_inbox WHERE id=$1', [q.inboxId])).rows[0].lease_token, workerAToken);

  // L03: Once Worker A crashes and lease expires (lease_until <= now()), Worker B DOES quarantine cleanly!
  await pool.query("UPDATE carrier_webhook_inbox SET lease_until = now() - interval '1 second' WHERE id = $1", [q.inboxId]);
  const sweepAfterCrash = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(sweepAfterCrash.expired, 1, 'L03: crashed expired lease must be quarantined');
  const rowQuarantined = (await pool.query('SELECT status, lease_token, last_error FROM carrier_webhook_inbox WHERE id=$1', [q.inboxId])).rows[0];
  assert.equal(rowQuarantined.status, 'expired');
  assert.equal(rowQuarantined.lease_token, null);
  assert.ok(rowQuarantined.last_error);

  // L07 & L12: Unmatched row not yet due is untouched (L12); once due on final attempt with no shipment, owner quarantines once (L07)
  const q2 = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: 'SPX-LEASE01-002',
    event_id: 'EVT-LEASE-2',
    status: 'Delivered',
    timestamp: '2026-12-06T10:00:00Z'
  }, { headers: { 'x-webhook-secret': secret } });
  await pool.query("UPDATE carrier_webhook_inbox SET attempts = 4, next_attempt_at = now() + interval '5 minutes' WHERE id = $1", [q2.inboxId]);
  const notDue = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(notDue.claimed, 0, 'L12: future next_attempt_at must not be claimed');
  assert.equal(notDue.expired, 0);

  await pool.query("UPDATE carrier_webhook_inbox SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [q2.inboxId]);
  const finalNoShip = await processNextCarrierWebhookInboxBatch(pool, { limit: 10, maxAttempts: 5 });
  assert.equal(finalNoShip.claimed, 1);
  assert.equal(finalNoShip.expired, 1, 'L07: owner quarantines unmatched row on final attempt');
  const row2 = (await pool.query('SELECT status, last_error FROM carrier_webhook_inbox WHERE id=$1', [q2.inboxId])).rows[0];
  assert.equal(row2.status, 'expired');
  assert.equal(row2.last_error, 'SHIPMENT_NOT_FOUND_MAX_RETRIES');
});

test('SHIP-STOP-01: nudge during in-flight batch never overwrites active promise, stop() awaits in-flight batch, and handles errors & queued nudges safely', { timeout: 60000 }, async () => {
  // --- S01-S05: In-flight barrier + multiple nudges + stop() before release ---
  let releaseBatch1;
  let batchCalls = 0;
  const batch1Entered = new Promise((resolve) => {
    void resolve;
  });
  let notifyBatch1Entered;
  const enteredPromise = new Promise((r) => { notifyBatch1Entered = r; });

  const stop = startCarrierWebhookInboxWorker({}, {}, {
    intervalMs: 60000,
    batchRunner: async () => {
      batchCalls++;
      if (batchCalls === 1) {
        notifyBatch1Entered();
        await new Promise((r) => { releaseBatch1 = r; });
        return { claimed: 1, replayed: 1, deferred: 0, expired: 0, failed: 0 };
      }
      return { claimed: 0, replayed: 0, deferred: 0, expired: 0, failed: 0 };
    }
  });

  await enteredPromise;
  assert.equal(batchCalls, 1);

  // S01 & S02: Fire multiple nudges while batch 1 is blocked at barrier
  nudgeCarrierWebhookInboxWorker();
  nudgeCarrierWebhookInboxWorker();
  nudgeCarrierWebhookInboxWorker();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(batchCalls, 1, 'S01/S02: nudges during in-flight batch MUST NOT spawn parallel batch');

  // S03: Call stop() BEFORE releasing barrier -> stopPromise MUST remain pending!
  let stopResolved = false;
  const stopPromise = stop().then(() => { stopResolved = true; });
  // S05: Nudge again after stop() -> must be ignored
  nudgeCarrierWebhookInboxWorker();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(stopResolved, false, 'S03: stop() MUST NOT resolve while in-flight batch is still running');

  // S04: Release barrier -> stop() resolves cleanly and NO rerun batch starts!
  releaseBatch1();
  await stopPromise;
  assert.equal(stopResolved, true, 'S04: stop() resolves once in-flight batch settles');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(batchCalls, 1, 'S04/S05: zero follow-up batches after stop()');

  // --- S06: DB error thrown during shutdown settles cleanly with zero unhandled rejection ---
  let releaseErrBatch;
  let notifyErrEntered;
  const errEntered = new Promise((r) => { notifyErrEntered = r; });
  const stopErr = startCarrierWebhookInboxWorker({}, {}, {
    intervalMs: 60000,
    batchRunner: async () => {
      notifyErrEntered();
      await new Promise((r) => { releaseErrBatch = r; });
      throw new Error('simulated_db_shutdown_disconnect');
    }
  });
  await errEntered;
  nudgeCarrierWebhookInboxWorker();
  await new Promise((r) => setImmediate(r));
  let errStopResolved = false;
  const errStopPromise = stopErr().then(() => { errStopResolved = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(errStopResolved, false, 'S06: must still wait for failing in-flight batch');
  releaseErrBatch();
  await errStopPromise;
  assert.equal(errStopResolved, true, 'S06: stop() settles cleanly when in-flight batch throws');

  // --- S08: Idle worker stop() resolves immediately ---
  let idleCalls = 0;
  const stopIdle = startCarrierWebhookInboxWorker({}, {}, {
    intervalMs: 60000,
    batchRunner: async () => {
      idleCalls++;
      return { claimed: 0, replayed: 0, deferred: 0, expired: 0, failed: 0 };
    }
  });
  await new Promise((r) => setTimeout(r, 20));
  const beforeStopIdle = idleCalls;
  await stopIdle();
  assert.equal(idleCalls, beforeStopIdle, 'S08: stopping idle worker starts no extra work');
});
