'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const session = require('express-session');
const { parseHTML } = require('linkedom');
const { PGlite } = require('@electric-sql/pglite');

const root = path.join(__dirname, '..');
const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');
const { viettelAdapter, spxAdapter } = require('../src/shipping-adapters');
const { createWaybill } = require('../src/shipping-management');
const { processOrderEmail } = require('../src/order-email');
const flow = require('../checkout-flow');

async function createMigratedPool(t) {
  const db = await PGlite.create();
  t.after(() => db.close());
  const pool = {
    async query(sql, values) {
      const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
      return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
    },
    async connect() {
      return { query: pool.query, release() {} };
    }
  };
  await migrateDatabase(pool);
  return pool;
}

test('T07: checkout follows nationwide-free or regional admin rates and T03 preserves the online payment floor', async () => {
  const source = fs.readFileSync(path.join(root, 'commerce.js'), 'utf8').replace(/bindGlobalControls\(\);\s*initializeStore\(\);\s*$/, '');

  async function mountCheckout({ shippingRates, paymentMethods = ['cod', 'momo'], loyaltyBalance = 50000, voucherDiscount = 0, shippingNote = 'Phí giao hàng được tính theo địa chỉ giao hàng và điều kiện áp dụng tại thời điểm đặt đơn.' }) {
    const { document, window } = parseHTML('<html><head></head><body><section id="checkout-content"></section></body></html>');
    const rootEl = document.querySelector('#checkout-content');
    const htmlProp = Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerHTML');
    Object.defineProperty(rootEl, 'innerHTML', {
      get() { return htmlProp.get.call(this); },
      set(val) {
        htmlProp.set.call(this, val);
        const form = this.querySelector('form');
        if (form) {
          form.elements = Object.fromEntries([...form.querySelectorAll('[name]')].map((x) => [x.name, x]));
        }
      }
    });
    const context = {
      document,
      window: {
        GAERUCheckout: { ...flow, hydrateContact() {} },
        GAERUCustomerSession: { customer: { id: 'cust-1', fullName: 'QA', email: 'qa@example.com' } },
        addEventListener() {},
        removeEventListener() {}
      },
      location: { search: '?variant=v1', assign() {} },
      localStorage: { getItem: () => '[]', setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      crypto: require('node:crypto').webcrypto,
      TextEncoder,
      Intl,
      URLSearchParams,
      Headers,
      FormData,
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      Event: window.Event,
      fetch: async (url) => {
        if (url === '/api/settings/public') {
          return { ok: true, status: 200, json: async () => ({ ordersEnabled: true, shippingRates, shippingNote, paymentMethods }) };
        }
        if (url === '/api/csrf') return { ok: true, status: 200, json: async () => ({ csrfToken: 'tok' }) };
        if (url === '/api/customer/loyalty') return { ok: true, status: 200, json: async () => ({ loyalty: { pointsBalance: loyaltyBalance } }) };
        if (url === '/api/customer/marketing/quote') {
          return { ok: true, status: 200, json: async () => ({ code: 'SAVE80', subtotalVnd: 100000, discountVnd: voucherDiscount, message: 'Đã áp mã' }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }
    };
    context.document.addEventListener = () => {};
    vm.createContext(context);
    vm.runInContext(source, context);
    vm.runInContext("products=[{name:'Item',active:true,variants:[{id:'v1',sku:'SKU1',active:true,stockQuantity:5,name:'Chuẩn',priceVnd:100000}]}]", context);
    await vm.runInContext('renderCheckout()', context);
    await new Promise((r) => setTimeout(r, 30));
    return { document, window, rootEl, form: rootEl.querySelector('#checkout-form') };
  }

  // Nationwide zero is already definitive before the customer selects an address.
  const c1 = await mountCheckout({ shippingRates: { 'Toàn quốc': 0 }, paymentMethods: ['momo', 'cod'], loyaltyBalance: 50000, voucherDiscount: 80000 });
  assert.equal(c1.rootEl.querySelector('[data-checkout-shipping]').textContent, 'Miễn phí (0 ₫)');
  assert.equal(c1.rootEl.querySelector('[data-checkout-total]').textContent.trim(), '100.000 ₫');
  assert.match(c1.rootEl.querySelector('[data-checkout-shipping-help]').textContent, /Miễn phí giao hàng toàn quốc/i);
  assert.doesNotMatch(c1.rootEl.querySelector('[data-checkout-shipping-help]').textContent, /tính theo địa chỉ/i);
  assert.match(c1.rootEl.querySelector('[data-checkout-shipping-notice]').textContent, /Miễn phí giao hàng toàn quốc/i);

  // After selecting Ninh Bình -> confirmed free (0 ₫)
  c1.form.elements.city.value = 'Ninh Bình';
  c1.form.elements.city.dispatchEvent(new c1.window.Event('change', { bubbles: true }));
  assert.equal(c1.rootEl.querySelector('[data-checkout-shipping]').textContent, 'Miễn phí (0 ₫)');
  assert.equal(c1.rootEl.querySelector('[data-checkout-total]').textContent.trim(), '100.000 ₫');

  // T03 UI check: Apply 80,000 voucher on 100,000 order (remaining 20,000)
  const voucherInp = c1.rootEl.querySelector('#checkout-voucher-code');
  voucherInp.value = 'SAVE80';
  c1.rootEl.querySelector('[data-voucher-apply]').click();
  await new Promise((r) => setTimeout(r, 30));
  const loyCb = c1.rootEl.querySelector('#checkout-use-loyalty');
  const loyInp = c1.rootEl.querySelector('#checkout-loyalty-points');
  loyCb.checked = true;
  loyCb.dispatchEvent(new c1.window.Event('change', { bubbles: true }));
  // Default payment method is COD -> allows full 20,000 Xu leaving 0 ₫
  assert.equal(loyInp.value, '20000');
  assert.equal(c1.rootEl.querySelector('[data-checkout-total]').textContent.trim(), '0 ₫');

  // Switching to MoMo auto-clamps default points to 19,000 Xu leaving 1,000 ₫ payable!
  c1.rootEl.querySelector('[data-payment-card="momo"]').click();
  assert.equal(loyInp.value, '19000');
  assert.equal(c1.rootEl.querySelector('[data-checkout-total]').textContent.trim(), '1.000 ₫');

  // Manually entering 19,001 Xu on MoMo shows explicit warning
  loyInp.value = '19001';
  loyInp.dispatchEvent(new c1.window.Event('input', { bubbles: true }));
  assert.equal(c1.rootEl.querySelector('[data-loyalty-note]').hidden, false);
  assert.match(c1.rootEl.querySelector('[data-loyalty-note]').textContent, /1\.000 ₫/);

  // Manually entering 50,000 Xu (> remaining 20,000) warns and clamps
  loyInp.value = '50000';
  loyInp.dispatchEvent(new c1.window.Event('input', { bubbles: true }));
  assert.match(c1.rootEl.querySelector('[data-loyalty-note]').textContent, /Tối đa 20\.000 Xu/);

  // Case 2: Regional rates — unsupported route never falls back to 0 ₫
  const c2 = await mountCheckout({ shippingRates: { 'Hà Nội': 0, 'Đà Nẵng': 25000 } });
  assert.equal(c2.rootEl.querySelector('[data-checkout-shipping]').textContent, 'Tính sau khi chọn địa chỉ');
  assert.match(c2.rootEl.querySelector('[data-checkout-total]').textContent, /\+ phí giao hàng/);
  assert.match(c2.rootEl.querySelector('[data-checkout-shipping-notice]').textContent, /Chọn tỉnh/);
  c2.form.elements.city.value = 'Đà Nẵng';
  c2.form.elements.city.dispatchEvent(new c2.window.Event('change', { bubbles: true }));
  assert.equal(c2.rootEl.querySelector('[data-checkout-shipping]').textContent, '25.000 ₫');
  assert.equal(c2.rootEl.querySelector('[data-checkout-total]').textContent.trim(), '125.000 ₫');
  assert.match(c2.rootEl.querySelector('[data-checkout-shipping-notice]').textContent, /25.000/);

  c2.form.elements.city.value = 'Hà Nội';
  c2.form.elements.city.dispatchEvent(new c2.window.Event('change', { bubbles: true }));
  assert.equal(c2.rootEl.querySelector('[data-checkout-shipping]').textContent, 'Miễn phí (0 ₫)');
  assert.equal(c2.rootEl.querySelector('[data-checkout-total]').textContent.trim(), '100.000 ₫');
  assert.match(c2.rootEl.querySelector('[data-checkout-shipping-notice]').textContent, /Miễn phí.*tuyến đã chọn/);

  c2.form.elements.city.value = 'Cà Mau';
  c2.form.elements.city.dispatchEvent(new c2.window.Event('change', { bubbles: true }));
  assert.equal(c2.rootEl.querySelector('[data-checkout-shipping]').textContent, 'Chưa hỗ trợ tuyến này');
  assert.match(c2.rootEl.querySelector('[data-checkout-total]').textContent, /Chưa hỗ trợ/);

  // A paid regional override prevents a nationwide-free promise before selection.
  const c3 = await mountCheckout({ shippingRates: { 'Toàn quốc': 0, 'Hà Nội': 30000 } });
  assert.equal(c3.rootEl.querySelector('[data-checkout-shipping]').textContent, 'Tính sau khi chọn địa chỉ');
  assert.doesNotMatch(c3.rootEl.querySelector('[data-checkout-shipping-notice]').textContent, /Miễn phí/);

  const c4 = await mountCheckout({ shippingRates: { 'Toàn quốc': 0 }, shippingNote: 'Phí giao hàng được tính theo địa chỉ giao hàng và điều kiện áp dụng tại thời điểm đặt đơn. Gọi trước khi giao hàng.' });
  assert.match(c4.rootEl.querySelector('[data-checkout-shipping-help]').textContent, /Gọi trước khi giao hàng/);
  assert.doesNotMatch(c4.rootEl.querySelector('[data-checkout-shipping-help]').textContent, /tính theo địa chỉ/);
});

test('T10: Viettel Post and SPX waybill payloads explicitly include co-inspection flag and SKU summary', async () => {
  let vtpBody = null;
  const vtpRes = await viettelAdapter.createWaybill(
    { secret: 'eyJhbGciOiJFUzI1NiJ9.fixture', defaultService: 'LCOD', pickupAddress: 'Hà Nội' },
    {
      orderNumber: 'GR-20261206-T10A',
      customerName: 'Khách T10',
      address: '123 Hoàn Kiếm',
      city: 'Hà Nội',
      phone: '0901234567',
      items: [{ productName: 'GAERU K9', sku: 'K9TC2M', quantity: 1 }],
      subtotalVnd: 286300,
      codAmountVnd: 286300
    },
    {
      fetcher: async (_url, opts) => {
        vtpBody = JSON.parse(opts.body);
        return { ok: true, json: async () => ({ status: 200, error: false, data: { ORDER_NUMBER: 'VTP-T10-001', MONEY_TOTAL: 22000 } }) };
      }
    }
  );
  assert.equal(vtpRes.coInspectionAllowed, true);
  assert.match(vtpBody.ORDER_NOTE, /CHO DONG KIEM NGOAI QUAN/);
  assert.match(vtpBody.ORDER_NOTE, /K9TC2M x1/);

  let spxBody = null;
  const spxRes = await spxAdapter.createWaybill(
    { accountId: 'SHOP1', secret: 'tok' },
    {
      orderNumber: 'GR-20261206-T10B',
      customerName: 'Khách T10 SPX',
      address: 'Xã Rạng Đông',
      city: 'Ninh Bình',
      phone: '0901234567',
      items: [{ productName: 'Đầu chuyển đổi', sku: 'G4', quantity: 2 }],
      codAmountVnd: 160000
    },
    {
      fetcher: async (_url, opts) => {
        spxBody = JSON.parse(opts.body);
        return { ok: true, json: async () => ({ code: 0, data: { tracking_number: 'SPX-T10-001', fee: 18000 } }) };
      }
    }
  );
  assert.equal(spxRes.coInspectionAllowed, true);
  assert.equal(spxBody.mutual_check, 1);
  assert.match(spxBody.note, /CHO DONG KIEM NGOAI QUAN/);
  assert.match(spxBody.note, /G4 x2/);
});

test('T15: is_test orders are blocked on production, and on staging do not deduct stock, emit carrier waybill, send real email, or enter revenue', async (t) => {
  const pool = await createMigratedPool(t);
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO store_settings(setting_key, setting_value) VALUES('orders_enabled','true'::jsonb),('shipping_rates','{\"Toàn quốc\":0}'::jsonb),('payment_methods','[\"cod\"]'::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value");
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-k9','GAERU K9','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9TC2M','Chân Type C · Bộ 2 Micro',286300,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10)", [wh.id, variant.id]);

  // 1. Production mode MUST reject isTest: true with 403 (even if ALLOW_TEST_ORDERS were mistakenly set)
  const prodApp = createApp({
    pool,
    sessionStore: new session.MemoryStore(),
    config: {
      NODE_ENV: 'production',
      ALLOW_TEST_ORDERS: true,
      STORE_ORDERS_ENABLED: true,
      TRUST_PROXY: '1',
      TRUST_LOCAL_X_FORWARDED_FOR: 'true',
      SESSION_SECRET: 'prod-secret-at-least-32-characters-long',
      AUTH_ENCRYPTION_KEY: 'prod-encryption-key-distinct-at-least-32-chars',
      PUBLIC_BASE_URL: 'https://gaeru.com'
    }
  });
  const prodServer = prodApp.listen(0, '127.0.0.1');
  await once(prodServer, 'listening');
  t.after(() => new Promise((r) => prodServer.close(r)));
  const prodBase = 'http://127.0.0.1:' + prodServer.address().port;
  const prodHeadersBase = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'gaeru.com', Host: 'gaeru.com' };
  const prodCsrf = await fetch(prodBase + '/api/csrf', { headers: prodHeadersBase });
  const prodCookies = (prodCsrf.headers.getSetCookie?.() || [prodCsrf.headers.get('set-cookie') || '']).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  const { csrfToken: prodTok } = await prodCsrf.json();
  const prodForbidden = await fetch(prodBase + '/api/orders', {
    method: 'POST',
    headers: { ...prodHeadersBase, 'Content-Type': 'application/json', Origin: 'https://gaeru.com', 'X-CSRF-Token': prodTok, Cookie: prodCookies },
    body: JSON.stringify({
      isTest: true,
      customer: { name: 'Tester', email: 'qa@example.com', phone: '0901234567', address: '123 Duong A', city: 'Hà Nội' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 1 }]
    })
  });
  const prodForbiddenJson = await prodForbidden.json();
  assert.equal(prodForbidden.status, 403, JSON.stringify(prodForbiddenJson));
  assert.equal(prodForbiddenJson.code, 'TEST_ORDER_DISABLED');

  // 2. Non-production/staging mode MUST ALSO reject isTest: true (even if legacy ALLOW_TEST_ORDERS is set)
  const sentEmails = [];
  const fakeMailer = { async sendMail(m) { sentEmails.push(m); return { accepted: [m.to], rejected: [] }; } };
  const stageConfig = {
    NODE_ENV: 'test',
    ALLOW_TEST_ORDERS: true,
    ALLOW_TEST_ORDER_EMAILS: true,
    STORE_ORDERS_ENABLED: true,
    SESSION_SECRET: 'stage-secret-at-least-32-characters-long',
    PUBLIC_BASE_URL: 'https://gaeru.com',
    smtp: { from: 'GAERU <business@gaeru.com>', publicBaseUrl: 'https://gaeru.com' }
  };
  const stageApp = createApp({ pool, sessionStore: new session.MemoryStore(), config: stageConfig, mailer: fakeMailer });
  const stageServer = stageApp.listen(0, '127.0.0.1');
  await once(stageServer, 'listening');
  t.after(() => new Promise((r) => stageServer.close(r)));
  const stageBase = 'http://127.0.0.1:' + stageServer.address().port;
  const stageCsrf = await fetch(stageBase + '/api/csrf');
  const stageCookies = (stageCsrf.headers.getSetCookie?.() || [stageCsrf.headers.get('set-cookie') || '']).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  const { csrfToken: stageTok } = await stageCsrf.json();

  const stageBlockedRes = await fetch(stageBase + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: stageBase, 'X-CSRF-Token': stageTok, 'X-Idempotency-Key': 't15-key-1', Cookie: stageCookies },
    body: JSON.stringify({
      isTest: true,
      customer: { name: 'QA Staging', email: 'qa-stage@example.com', phone: '0901234567', address: 'Xã Rạng Đông', city: 'Ninh Bình' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 2 }]
    })
  });
  const stageBlockedJson = await stageBlockedRes.json();
  assert.equal(stageBlockedRes.status, 403, JSON.stringify(stageBlockedJson));
  assert.equal(stageBlockedJson.code, 'TEST_ORDER_DISABLED');
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM orders')).rows[0].c), 0);

  // 3. Normal order on staging/test DB records shipping quote metadata cleanly
  const createRes = await fetch(stageBase + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: stageBase, 'X-CSRF-Token': stageTok, 'X-Idempotency-Key': 't15-key-real', Cookie: stageCookies },
    body: JSON.stringify({
      customer: { name: 'Real Staging', email: 'real-stage@example.com', phone: '0901234567', address: 'Xã Rạng Đông', city: 'Ninh Bình' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 2 }]
    })
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createJson));
  assert.match(createJson.order.orderNumber, /^GR-/);

  const ordRow = (await pool.query('SELECT is_test, shipping_quote_snapshot, shipping_subsidy_vnd FROM orders WHERE id=$1', [createJson.order.id])).rows[0];
  assert.equal(ordRow.is_test, false);
  assert.equal(ordRow.shipping_quote_snapshot.routeCity, 'Ninh Bình');
  assert.equal(ordRow.shipping_quote_snapshot.customerFeeVnd, 0);

  // 4. Historical TEST order row seeded in DB MUST skip email outbox unconditionally (even if ALLOW_TEST_ORDER_EMAILS was set) and block carrier waybill
  const legacyTest = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('TEST-LEGACY-01', 'Legacy QA', 'legacy-qa@example.com', '0901234567', 'Xã Rạng Đông', 'Ninh Bình', 'cod', 'pending', 'confirmed', 500000, 0, 500000, true)
     RETURNING id`
  )).rows[0];
  await pool.query("INSERT INTO order_email_outbox(order_id, kind, status) VALUES($1, 'receipt', 'pending')", [legacyTest.id]);
  for (let i = 0; i < 4; i++) {
    const did = await processOrderEmail(pool, stageConfig, fakeMailer);
    if (!did) break;
  }
  assert.equal(sentEmails.filter((m) => String(m.to).includes('legacy-qa@example.com')).length, 0, 'Historical TEST order must never send real email');
  const outboxRows = (await pool.query('SELECT status FROM order_email_outbox WHERE order_id=$1', [legacyTest.id])).rows;
  assert.ok(outboxRows.every((r) => r.status === 'skipped'));

  await assert.rejects(
    () => createWaybill(pool, stageConfig, { orderId: legacyTest.id, carrierId: 'viettel', actor: { username: 'admin' } }),
    (err) => err.status === 409 && /Đơn TEST/.test(err.message)
  );
});
