'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const { PGlite } = require('@electric-sql/pglite');

const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');
const { seal } = require('../src/totp');
const { createWaybill } = require('../src/shipping-management');
const { cancelCustomerOrder } = require('../src/customer-order-cancellation');
const { restoreOrder } = require('../src/order-restoration');
const { recordFullOrderPayment } = require('../src/finance-api');
const { channelReport } = require('../src/channel-reports');
const {
  captureAbandonedCart,
  markCartRecovered,
  sendRecoveryEmail,
  processAbandonedCartReminders,
  listAbandonedCarts,
  optOutAbandonedCart
} = require('../src/abandoned-cart');
const { guardContact, classify } = require('../src/order-review');
const { noticePage } = require('../src/admin-notice-feed');
const { audience } = require('../src/email-marketing');
const { calculateInventoryForecast } = require('../src/inventory-forecast');
const { excelColumnName } = require('../src/order-export');
const { createCustomerReturnRequest } = require('../src/order-after-sales');
const { hasBlockingCustomerActivity } = require('../src/customer-lifecycle');
const inventory = require('../src/inventory');
const { withTransaction } = require('../src/db');

function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function createSerializedPool(t) {
  const db = await PGlite.create();
  t.after(() => db.close());
  let queue = Promise.resolve();
  async function lock() {
    const before = queue;
    let release;
    queue = new Promise((r) => { release = r; });
    await before;
    return release;
  }
  async function rawQuery(sql, values) {
    const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
  }
  const pool = {
    async query(sql, values) {
      const release = await lock();
      try { return await rawQuery(sql, values); } finally { release(); }
    },
    async connect() {
      const release = await lock();
      return { query: rawQuery, release };
    }
  };
  await migrateDatabase(pool);
  return pool;
}

function mergeCookies(existing, res) {
  const map = new Map();
  for (const part of String(existing || '').split(';').map((s) => s.trim()).filter(Boolean)) {
    const idx = part.indexOf('=');
    if (idx > 0) map.set(part.slice(0, idx), part.slice(idx + 1));
  }
  const setCookies = res.headers.getSetCookie?.() || [res.headers.get('set-cookie') || ''];
  for (const raw of setCookies.filter(Boolean)) {
    const first = raw.split(';')[0].trim();
    const idx = first.indexOf('=');
    if (idx > 0) map.set(first.slice(0, idx), first.slice(idx + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function loginOwner(base, username, password) {
  let cookie = '';
  const csrfRes = await fetch(base + '/api/csrf');
  cookie = mergeCookies(cookie, csrfRes);
  let { csrfToken } = await csrfRes.json();

  const loginRes = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': csrfToken, Cookie: cookie },
    body: JSON.stringify({ username, password })
  });
  assert.equal(loginRes.status, 200, `Owner login failed: ${await loginRes.clone().text()}`);
  cookie = mergeCookies(cookie, loginRes);

  const csrfRes2 = await fetch(base + '/api/csrf', { headers: { Cookie: cookie } });
  cookie = mergeCookies(cookie, csrfRes2);
  ({ csrfToken } = await csrfRes2.json());
  return { cookie, csrfToken };
}

test('ORD-01: test-flag is immutable, idempotent when unchanged, and isolates stock, cancellations, receipts, restoration, and reports', async (t) => {
  const pool = await createSerializedPool(t);
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO store_settings(setting_key, setting_value) VALUES('orders_enabled','true'::jsonb),('shipping_rates','{\"Toàn quốc\":0}'::jsonb),('payment_methods','[\"cod\"]'::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value");

  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-k9','GAERU K9','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9TC2M','Chân Type C · Bộ 2 Micro',250000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10)", [wh.id, variant.id]);

  const customer = (await pool.query(
    "INSERT INTO customers(email,full_name,phone,password_hash,active,email_verified_at) VALUES('buyer-ord01@example.test','Khách ORD01','0901234567',$1,true,now()) RETURNING id",
    [bcrypt.hashSync('Customer-pass-2026!', 4)]
  )).rows[0];

  const adminPass = 'Owner-ord01-2026!';
  const config = {
    NODE_ENV: 'test',
    ALLOW_TEST_ORDERS: true,
    STORE_ORDERS_ENABLED: true,
    SESSION_SECRET: 'ord01-session-secret-at-least-32-chars',
    AUTH_ENCRYPTION_KEY: 'ord01-encryption-key-at-least-32-chars',
    ADMIN_USERNAME: 'owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync(adminPass, 4),
    PUBLIC_BASE_URL: 'https://gaeru.example'
  };
  const app = createApp({ pool, sessionStore: new session.MemoryStore(), config });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  // Create 1 real COD order (qty 2 -> stock drops 10 -> 8); TEST order creation via API is disabled (403)
  const guestCsrfRes = await fetch(base + '/api/csrf');
  const guestCookie = mergeCookies('', guestCsrfRes);
  const { csrfToken: guestTok } = await guestCsrfRes.json();

  const realRes = await fetch(base + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': guestTok, Cookie: guestCookie },
    body: JSON.stringify({
      customer: { name: 'Real Buyer', email: 'real-ord01@example.test', phone: '0901112222', address: '12 Le Loi', city: 'Hà Nội' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 2 }]
    })
  });
  assert.equal(realRes.status, 201, await realRes.clone().text());
  const realOrder = (await realRes.json()).order;

  const testRes = await fetch(base + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': guestTok, Cookie: guestCookie },
    body: JSON.stringify({
      isTest: true,
      customer: { name: 'Test Buyer', email: 'buyer-ord01@example.test', phone: '0901234567', address: '12 Le Loi', city: 'Hà Nội' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 2 }]
    })
  });
  assert.equal(testRes.status, 403);
  assert.equal((await testRes.json()).code, 'TEST_ORDER_DISABLED');

  // Seed a historical TEST order directly in DB to verify all historical isolation guards remain active
  const testOrder = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('TEST-HISTORICAL-01', $1, 'Test Buyer', 'buyer-ord01@example.test', '0901234567', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 500000, 0, 500000, true)
     RETURNING id, order_number AS "orderNumber"`,
    [customer.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO order_items(order_id, variant_id, product_name, variant_name, sku, unit_price_vnd, quantity, line_total_vnd)
     VALUES($1, $2, 'GAERU K9', 'Chân Type C · Bộ 2 Micro', 'K9TC2M', 250000, 2, 500000)`,
    [testOrder.id, variant.id]
  );

  // Verify stock after real (2) + historical test (2): 10 - 2 = 8
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity), 8);

  const owner = await loginOwner(base, 'owner', adminPass);

  // 1. Security checks & deprecation: unauthenticated 401, missing CSRF 403, invalid UUID 400, valid auth -> 410 TEST_ORDER_FEATURE_REMOVED (zero DB writes)
  const unauthRes = await fetch(base + `/api/gaeru_ceo/orders/${realOrder.id}/test-flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ isTest: true })
  });
  assert.equal(unauthRes.status, 401);

  const noCsrfRes = await fetch(base + `/api/gaeru_ceo/orders/${realOrder.id}/test-flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: true })
  });
  assert.equal(noCsrfRes.status, 403);

  const badUuidRes = await fetch(base + '/api/gaeru_ceo/orders/not-a-uuid/test-flag', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: true })
  });
  assert.equal(badUuidRes.status, 400);

  for (const [id, flag] of [[realOrder.id, true], [testOrder.id, false], [realOrder.id, false]]) {
    const goneRes = await fetch(base + `/api/gaeru_ceo/orders/${id}/test-flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
      body: JSON.stringify({ isTest: flag })
    });
    assert.equal(goneRes.status, 410);
    assert.equal((await goneRes.json()).code, 'TEST_ORDER_FEATURE_REMOVED');
  }
  assert.equal((await pool.query('SELECT is_test FROM orders WHERE id=$1', [realOrder.id])).rows[0].is_test, false);
  assert.equal((await pool.query('SELECT is_test FROM orders WHERE id=$1', [testOrder.id])).rows[0].is_test, true);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM order_stock_allocations WHERE order_id=$1 AND released_at IS NULL', [realOrder.id])).rows[0].c), 1);

  // 5. Financial isolation: cannot mark TEST order paid via order workflow or recordFullOrderPayment
  const markPaidRes = await fetch(base + `/api/gaeru_ceo/orders/${testOrder.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ status: 'completed', paymentStatus: 'paid', confirmDelivered: true })
  });
  assert.equal(markPaidRes.status, 409, await markPaidRes.clone().text());
  await assert.rejects(
    () => withTransaction(pool, (c) => recordFullOrderPayment(c, testOrder.id, { username: 'owner' })),
    (err) => err.status === 409
  );

  // 6. Reports overview & channelReport MUST exclude TEST orders
  const overviewRes = await fetch(base + '/api/gaeru_ceo/reports/overview', { headers: { Cookie: owner.cookie } });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.summary.orderCount, 1, 'reports/overview must count only the 1 real order, excluding TEST');
  assert.equal(overview.summary.orderValueVnd, 500000);
  const chan = await channelReport(pool, overview.from, overview.to);
  assert.equal(chan.channels.find((c) => c.id === 'web').orders, 0);

  // 7. Customer cancellation of TEST order MUST NOT trigger legacy_sale_release phantom stock addition!
  await withTransaction(pool, (c) => cancelCustomerOrder(c, {
    orderId: testOrder.id,
    customerId: customer.id,
    actor: { id: customer.id, username: 'buyer-ord01@example.test', source: 'customer' },
    reason: 'Hủy đơn test',
    inventory
  }));
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity), 8, 'Cancelling TEST order must NOT add phantom stock');
  assert.equal(Number((await pool.query('SELECT quantity FROM warehouse_stock WHERE variant_id=$1', [variant.id])).rows[0].quantity), 8);

  // 8. Restoring a cancelled TEST order MUST be blocked with 409
  const curVer = Number((await pool.query('SELECT management_version FROM orders WHERE id=$1', [testOrder.id])).rows[0].management_version);
  await assert.rejects(
    () => withTransaction(pool, (c) => restoreOrder(c, {
      id: testOrder.id,
      data: { version: curVer, requestKey: '11111111-1111-4111-8111-111111111111', reason: 'Try restoring test order', confirmedUnpaid: true },
      actor: { username: 'owner', permissions: ['orders.write'] },
      inventory
    })),
    (err) => err.status === 409
  );

  // 9. Anomalous data guard: if a TEST order somehow has an active real allocation, releaseOrderStock fails closed
  await pool.query('INSERT INTO order_stock_allocations(order_id, variant_id, warehouse_id, quantity) VALUES($1,$2,$3,1)', [testOrder.id, variant.id, wh.id]);
  await assert.rejects(
    () => withTransaction(pool, (c) => inventory.releaseOrderStock(c, { orderId: testOrder.id, actor: { username: 'owner' } })),
    (err) => err.status === 409 && /phân bổ kho thật/.test(err.message)
  );
  await pool.query('DELETE FROM order_stock_allocations WHERE order_id=$1', [testOrder.id]);

  // 10. Cancelling the REAL order restores exactly 2 units (8 -> 10)
  const cancelRealRes = await fetch(base + `/api/gaeru_ceo/orders/${realOrder.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ status: 'cancelled' })
  });
  assert.equal(cancelRealRes.status, 200, await cancelRealRes.clone().text());
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity), 10);
});

test('ORD-03: deterministic concurrency barrier blocks test-flag while waybill attempt is in flight or unknown', async (t) => {
  const pool = await createSerializedPool(t);
  const encKey = 'ord03-encryption-key-at-least-32-chars';
  const adminPass = 'Owner-ord03-2026!';
  const config = {
    NODE_ENV: 'test',
    ALLOW_TEST_ORDERS: true,
    STORE_ORDERS_ENABLED: true,
    SESSION_SECRET: 'ord03-session-secret-at-least-32-chars',
    AUTH_ENCRYPTION_KEY: encKey,
    ADMIN_USERNAME: 'owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync(adminPass, 4),
    PUBLIC_BASE_URL: 'https://gaeru.example'
  };

  // Seed verified SPX carrier config
  const cipher = seal(JSON.stringify({
    accountId: 'SPX12345',
    pickupName: 'GAERU Kho',
    pickupPhone: '0901234567',
    pickupAddress: '123 Cầu Giấy, Hà Nội',
    secret: 'mock-spx-secret'
  }), encKey);
  await pool.query(
    "INSERT INTO store_settings(setting_key, setting_value) VALUES('private_admin:shipping_spx', $1) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value",
    [JSON.stringify({ version: 1, cipher })]
  );
  await pool.query("INSERT INTO shipping_carrier_connections(carrier_id, config_version, verified_at, enabled) VALUES('spx', 1, now(), true) ON CONFLICT (carrier_id) DO UPDATE SET enabled=true, verified_at=now()");

  const orderId = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('GR-20261206-ORD03', 'Khách ORD03', 'ord03@example.test', '0901234567', '10 Trang Tien', 'Hà Nội', 'cod', 'pending', 'confirmed', 250000, 0, 250000, false)
     RETURNING id`
  )).rows[0].id;
  await pool.query(
    "INSERT INTO order_items(order_id, product_name, variant_name, sku, unit_price_vnd, quantity, line_total_vnd) VALUES($1, 'GAERU K9', 'Type-C', 'K9TC1M', 250000, 1, 250000)",
    [orderId]
  );

  const app = createApp({ pool, sessionStore: new session.MemoryStore(), config });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const owner = await loginOwner(base, 'owner', adminPass);

  const carrierStarted = createDeferred();
  const carrierBarrier = createDeferred();
  let carrierCalls = 0;

  const mockFetcher = async () => {
    carrierCalls++;
    carrierStarted.resolve();
    await carrierBarrier.promise;
    return {
      ok: true,
      json: async () => ({ code: 0, message: 'success', data: { tracking_number: 'SPX-ORD03-001', total_fee: 18000 } })
    };
  };

  const waybillPromise = createWaybill(pool, config, {
    orderId,
    carrierId: 'spx',
    autoShip: false,
    actor: { username: 'owner' },
    fetcher: mockFetcher
  });

  await carrierStarted.promise;
  try {
    // Attempt is now committed in status='sending' while carrier HTTP call is suspended
    const att = (await pool.query("SELECT status FROM carrier_shipment_attempts WHERE order_id=$1", [orderId])).rows[0];
    assert.equal(att.status, 'sending');

    // Concurrent attempt to call deprecated test-flag MUST be rejected with 410 without touching order
    const flagRes = await fetch(base + `/api/gaeru_ceo/orders/${orderId}/test-flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
      body: JSON.stringify({ isTest: true, reason: 'Concurrent race test' })
    });
    const flagJson = await flagRes.json();
    assert.equal(flagRes.status, 410, JSON.stringify(flagJson));
    assert.equal(flagJson.code, 'TEST_ORDER_FEATURE_REMOVED');
    assert.equal((await pool.query('SELECT is_test FROM orders WHERE id=$1', [orderId])).rows[0].is_test, false);
  } finally {
    carrierBarrier.resolve();
  }

  const wbResult = await waybillPromise;
  assert.equal(wbResult.success, true);
  assert.equal(wbResult.shipment.trackingNumber, 'SPX-ORD03-001');
  assert.equal(carrierCalls, 1);

  // Also test deprecated test-flag on order with unresolved 'unknown' attempt
  const orderId2 = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('GR-20261206-ORD03B', 'Khách ORD03B', 'ord03b@example.test', '0901234568', '11 Trang Tien', 'Hà Nội', 'cod', 'pending', 'confirmed', 250000, 0, 250000, false)
     RETURNING id`
  )).rows[0].id;
  await pool.query("INSERT INTO carrier_shipment_attempts(order_id, carrier_id, config_version, status) VALUES($1, 'spx', 1, 'unknown')", [orderId2]);
  const unknownRes = await fetch(base + `/api/gaeru_ceo/orders/${orderId2}/test-flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: true })
  });
  const unknownJson = await unknownRes.json();
  assert.equal(unknownRes.status, 410, JSON.stringify(unknownJson));
  assert.equal(unknownJson.code, 'TEST_ORDER_FEATURE_REMOVED');
});

test('ORD-02: fail-closed TEST isolation blocks online payment, voucher, Xu, cart/customer mutation, and gateway reconciliation', async (t) => {
  const pool = await createSerializedPool(t);
  const { reconcilePrepaidOrder } = require('../src/payment-channels');
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO store_settings(setting_key, setting_value) VALUES('orders_enabled','true'::jsonb),('shipping_rates','{\"Toàn quốc\":0}'::jsonb),('payment_methods','[\"cod\",\"bank_transfer\",\"momo\"]'::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value");

  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-m3','GAERU M3','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'M3-01','Chân Type C',590000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10)", [wh.id, variant.id]);

  // Seed customer with loyalty points, saved cart item, and abandoned cart
  const custPass = 'Cust-ord02-2026!';
  const cust = (await pool.query(
    "INSERT INTO customers(email,full_name,phone,password_hash,active,email_verified_at) VALUES('ord02-cust@example.test','Khách ORD02','0908889999',$1,true,now()) RETURNING id",
    [bcrypt.hashSync(custPass, 4)]
  )).rows[0];
  await pool.query("INSERT INTO customer_loyalty(customer_id, points_balance) VALUES($1, 50000) ON CONFLICT (customer_id) DO UPDATE SET points_balance=50000", [cust.id]);
  await pool.query("INSERT INTO customer_cart_items(customer_id, variant_id, quantity) VALUES($1, $2, 1)", [cust.id, variant.id]);
  await pool.query(
    "INSERT INTO abandoned_carts(email, customer_id, items, subtotal_vnd, recovery_token, recovery_token_hash) VALUES('ord02-cust@example.test', $1, $2::jsonb, 590000, 'tok-ord02-abandoned', 'hash-ord02-abandoned')",
    [cust.id, JSON.stringify([{ variantId: variant.id, quantity: 1 }])]
  );
  await pool.query(
    "INSERT INTO marketing_vouchers(code, title, kind, amount, min_spend_vnd, starts_at, ends_at, total_limit, active) VALUES('ORD02SAVE', 'Test Voucher', 'fixed', 50000, 100000, now() - interval '1 day', now() + interval '7 days', 5, true)"
  );

  let gatewayFetchCalls = 0;
  const stageConfig = {
    NODE_ENV: 'test',
    ALLOW_TEST_ORDERS: true,
    STORE_ORDERS_ENABLED: true,
    SESSION_SECRET: 'ord02-session-secret-at-least-32-chars',
    PUBLIC_BASE_URL: 'https://gaeru.example'
  };
  const app = createApp({
    pool,
    sessionStore: new session.MemoryStore(),
    config: stageConfig,
    paymentFetcher: async () => { gatewayFetchCalls++; return { ok: true, json: async () => ({}) }; }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  // Log in as customer
  let cookie = '';
  const c1 = await fetch(base + '/api/csrf');
  cookie = mergeCookies(cookie, c1);
  let { csrfToken } = await c1.json();
  const cLogin = await fetch(base + '/api/customer-auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': csrfToken, Cookie: cookie },
    body: JSON.stringify({ email: 'ord02-cust@example.test', password: custPass })
  });
  assert.equal(cLogin.status, 200, await cLogin.clone().text());
  cookie = mergeCookies(cookie, cLogin);
  const c2 = await fetch(base + '/api/csrf', { headers: { Cookie: cookie } });
  cookie = mergeCookies(cookie, c2);
  ({ csrfToken } = await c2.json());

  const postOrder = (body) => fetch(base + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': csrfToken, Cookie: cookie },
    body: JSON.stringify(body)
  });

  const basePayload = {
    isTest: true,
    customer: { name: 'Khách ORD02', email: 'ord02-cust@example.test', phone: '0908889999', address: '99 Nguyen Hue', city: 'TP. Hồ Chí Minh' },
    paymentMethod: 'cod',
    items: [{ variantId: variant.id, quantity: 1 }]
  };

  // 1. ALL isTest: true checkout attempts (COD, MoMo, bank_transfer, voucher, Xu, guest) MUST fail-closed with 403 TEST_ORDER_DISABLED before ANY side effect
  for (const variantPayload of [
    { ...basePayload, paymentMethod: 'momo' },
    { ...basePayload, paymentMethod: 'bank_transfer' },
    { ...basePayload, voucherCode: 'ORD02SAVE' },
    { ...basePayload, loyaltyPointsToRedeem: 10000 },
    { ...basePayload, cartSource: 'cart' }
  ]) {
    const blockedRes = await postOrder(variantPayload);
    assert.equal(blockedRes.status, 403);
    assert.equal((await blockedRes.json()).code, 'TEST_ORDER_DISABLED');
  }
  assert.equal(gatewayFetchCalls, 0);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM orders')).rows[0].c), 0);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM checkout_payment_intents')).rows[0].c), 0);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM payment_attempts')).rows[0].c), 0);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM voucher_redemptions')).rows[0].c), 0);
  assert.equal(Number((await pool.query('SELECT points_balance FROM customer_loyalty WHERE customer_id=$1', [cust.id])).rows[0].points_balance), 50000);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM customer_cart_items WHERE customer_id=$1', [cust.id])).rows[0].c), 1);
  assert.equal((await pool.query('SELECT recovered_at FROM abandoned_carts WHERE customer_id=$1', [cust.id])).rows[0].recovered_at, null);
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity), 10);

  // Guest isTest: true MUST also be blocked with 403 without enrolling customer or writing outbox
  const gCsrfRes = await fetch(base + '/api/csrf');
  const gCookie = mergeCookies('', gCsrfRes);
  const { csrfToken: gTok } = await gCsrfRes.json();
  const guestTestRes = await fetch(base + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': gTok, Cookie: gCookie },
    body: JSON.stringify({
      isTest: true,
      customer: { name: 'Guest QA', email: 'guest-never-enroll@example.test', phone: '0907778888', address: '10 Tran Phu', city: 'Hà Nội' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 1 }]
    })
  });
  assert.equal(guestTestRes.status, 403);
  assert.equal((await guestTestRes.json()).code, 'TEST_ORDER_DISABLED');
  assert.equal(Number((await pool.query("SELECT COUNT(*)::int AS c FROM customers WHERE email='guest-never-enroll@example.test'")).rows[0].c), 0);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM order_email_outbox')).rows[0].c), 0);

  // 5. Gateway payment reconciliation MUST reject any TEST order
  const fakeTestOrderNum = 'TEST-20261206-CB01';
  await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES($1, 'Fake CB', 'cb@example.test', '0901113333', '10 ABC', 'Hà Nội', 'bank_transfer', 'pending', 'pending', 590000, 0, 590000, true)`,
    [fakeTestOrderNum]
  );
  const recon = await reconcilePrepaidOrder(pool, {
    provider: 'bank_transfer',
    orderNumber: fakeTestOrderNum,
    amountVnd: 590000,
    successful: true,
    actor: { username: 'owner', role: 'owner' }
  });
  assert.equal(recon.matched, false);
  assert.equal(recon.code, '09');
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE order_number=$1', [fakeTestOrderNum])).rows[0].payment_status, 'pending');
});

test('ORD-04: abandoned-cart worker, markCartRecovered, and recovery report ignore TEST orders while preserving real recovery', async (t) => {
  const pool = await createSerializedPool(t);
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('k9-ord04','GAERU K9 ORD04','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9-ORD04','Type C',250000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query('INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10) ON CONFLICT (warehouse_id,variant_id) DO UPDATE SET quantity=10', [wh.id, variant.id]);

  const cust = (await pool.query("INSERT INTO customers(full_name,email,phone,password_hash,active,email_verified_at) VALUES('ORD04 Buyer','ord04-buyer@example.com','0904441111','hash',true,now()) RETURNING id")).rows[0];

  // Seed 3 due carts: (A) matching customer + mixed-case email, (B) same customer_id different email, (C) guest customer_id IS NULL
  const cartA = (await captureAbandonedCart(pool, {
    customerId: cust.id, email: 'ORD04-BUYER@example.com', customerName: 'ORD04 Buyer',
    items: [{ variantId: variant.id, quantity: 1 }], recoveryConsent: true
  })).cart;
  const cartB = (await captureAbandonedCart(pool, {
    customerId: cust.id, email: 'ord04-alias@example.com', customerName: 'ORD04 Alias',
    items: [{ variantId: variant.id, quantity: 1 }], recoveryConsent: true
  })).cart;
  const cartC = (await captureAbandonedCart(pool, {
    customerId: null, email: 'ord04-guest@example.com', customerName: 'ORD04 Guest',
    items: [{ variantId: variant.id, quantity: 1 }], recoveryConsent: true
  })).cart;
  const cartOptOut = (await captureAbandonedCart(pool, {
    customerId: null, email: 'ord04-optout@example.com', customerName: 'ORD04 OptOut',
    items: [{ variantId: variant.id, quantity: 1 }], recoveryConsent: true
  })).cart;
  await pool.query("UPDATE abandoned_carts SET next_reminder_at = now() - interval '5 minutes', created_at = now() - interval '2 hours'");

  // Seed TEST orders created AFTER the carts for both cust and guest
  const testCustOrder = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, created_at)
     VALUES('TEST-ORD04-CUST', $1, 'QA', 'ord04-buyer@example.com', '0904441111', '10 Test', 'Hà Nội', 'cod', 'pending', 'pending', 250000, 0, 250000, true, now() - interval '10 minutes')
     RETURNING id`,
    [cust.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, created_at)
     VALUES('TEST-ORD04-GUEST', NULL, 'QA Guest', 'ord04-guest@example.com', '0904442222', '10 Test', 'Hà Nội', 'cod', 'pending', 'pending', 250000, 0, 250000, true, now() - interval '10 minutes')`
  );

  // Also seed a CANCELLED real order and an OLDER real order (before cart creation) — neither may trigger recovery
  await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, created_at)
     VALUES
       ('GR-ORD04-CANC', $1, 'Buyer', 'ord04-buyer@example.com', '0904441111', '10 Real', 'Hà Nội', 'cod', 'pending', 'cancelled', 250000, 0, 250000, false, now() - interval '5 minutes'),
       ('GR-ORD04-OLD',  $1, 'Buyer', 'ord04-buyer@example.com', '0904441111', '10 Real', 'Hà Nội', 'cod', 'pending', 'completed', 250000, 0, 250000, false, now() - interval '5 hours')`,
    [cust.id]
  );

  // Opt-out guard check
  await optOutAbandonedCart(pool, cartOptOut.recovery_token);

  // 1. Direct defensive guard on markCartRecovered() MUST ignore TEST orderId
  await markCartRecovered(pool, { orderId: testCustOrder.id, email: 'ord04-buyer@example.com', customerId: cust.id });
  const afterDirectMark = (await pool.query('SELECT id, status, order_id FROM abandoned_carts WHERE id = ANY($1::uuid[])', [[cartA.id, cartB.id]])).rows;
  for (const row of afterDirectMark) {
    assert.equal(row.status, 'abandoned', 'markCartRecovered must not mark cart recovered for a TEST order');
    assert.equal(row.order_id, null);
  }

  // 2. Worker executes with fake SMTP: TEST orders must NOT mark carts recovered; fake SMTP sends stage-1 emails
  const sentEmails = [];
  const fakeMailer = { async sendMail(msg) { sentEmails.push(msg); return { accepted: [msg.to], rejected: [] }; } };
  const cfg = { NODE_ENV: 'test', PUBLIC_BASE_URL: 'https://gaeru.com', smtp: { from: 'GAERU <noreply@gaeru.com>' } };
  for (let i = 0; i < 6; i++) {
    const handled = await processAbandonedCartReminders(pool, cfg, fakeMailer);
    if (!handled) break;
  }

  assert.equal(sentEmails.length, 3, 'All 3 eligible carts (A, B, C) must receive stage-1 reminders despite TEST orders');
  const sentTo = new Set(sentEmails.map((m) => String(m.to).toLowerCase()));
  assert.ok(sentTo.has('ord04-buyer@example.com'));
  assert.ok(sentTo.has('ord04-alias@example.com'));
  assert.ok(sentTo.has('ord04-guest@example.com'));
  assert.ok(!sentTo.has('ord04-optout@example.com'), 'Opted-out cart must remain suppressed');

  const statesAfterWorker = (await pool.query('SELECT id, status, order_id, reminder_count FROM abandoned_carts WHERE id = ANY($1::uuid[])', [[cartA.id, cartB.id, cartC.id]])).rows;
  for (const row of statesAfterWorker) {
    assert.equal(row.status, 'abandoned');
    assert.equal(row.order_id, null);
    assert.equal(Number(row.reminder_count), 1);
  }

  // Re-running worker immediately must be idempotent (no duplicate emails)
  assert.equal(await processAbandonedCartReminders(pool, cfg, fakeMailer), false);
  assert.equal(sentEmails.length, 3);

  // 3. Control: a real non-cancelled order after cart creation MUST stop reminders & mark recovered
  const realOrder = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, created_at)
     VALUES('GR-ORD04-REAL', $1, 'Buyer', 'ord04-buyer@example.com', '0904441111', '10 Real', 'Hà Nội', 'cod', 'pending', 'pending', 250000, 0, 250000, false, now())
     RETURNING id`,
    [cust.id]
  )).rows[0];
  const cartAReloaded = (await pool.query('SELECT * FROM abandoned_carts WHERE id=$1', [cartA.id])).rows[0];
  const recRes = await sendRecoveryEmail(pool, cfg, cartAReloaded, fakeMailer);
  assert.equal(recRes.success, false);
  assert.equal(sentEmails.length, 3, 'Real order must suppress further recovery mail');
  const cartAFinal = (await pool.query('SELECT status, order_id, next_reminder_at FROM abandoned_carts WHERE id=$1', [cartA.id])).rows[0];
  assert.equal(cartAFinal.status, 'recovered');
  assert.equal(cartAFinal.order_id, realOrder.id);
  assert.equal(cartAFinal.next_reminder_at, null);

  // 4. Recovery report excludes any legacy cart linked to a TEST order from recovered KPIs
  await pool.query("UPDATE abandoned_carts SET status='recovered', order_id=$1, recovered_at=now() WHERE id=$2", [testCustOrder.id, cartC.id]);
  const report = await listAbandonedCarts(pool, { page: 1, pageSize: 25 });
  assert.equal(report.summary.recovered_count, 1, 'Recovered count must exclude legacy TEST-linked cart');
  assert.equal(Number(report.summary.recovered_revenue_vnd), 250000, 'Recovered revenue must exclude legacy TEST-linked cart');
});

test('ORD-05: guardContact ignores TEST orders in 15-minute window while strictly enforcing real-order rate limit', async (t) => {
  const pool = await createSerializedPool(t);
  const insertOrd = async ({ num, email, phone, isTest, ageMinutes = 1 }) => {
    await pool.query(
      `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, created_at)
       VALUES($1, 'Buyer', $2, $3, '10 Street', 'Hà Nội', 'cod', 'pending', 'pending', 200000, 0, 200000, $4, now() - ($5 || ' minutes')::interval)`,
      [num, email, phone, isTest, String(ageMinutes)]
    );
  };

  // 1. 4 TEST orders with same email + 4 TEST orders with same phone -> guardContact MUST allow real order
  for (let i = 1; i <= 4; i++) {
    await insertOrd({ num: `TEST-E-${i}`, email: 'ord05@example.com', phone: `090100000${i}`, isTest: true });
    await insertOrd({ num: `TEST-P-${i}`, email: `other${i}@example.com`, phone: '0905556677', isTest: true });
  }
  await withTransaction(pool, async (client) => {
    await guardContact(client, { email: 'ORD05@example.com', phone: '0905-556-677' });
  });

  // 2. 4 old REAL orders outside 15-minute window -> MUST allow
  for (let i = 1; i <= 4; i++) {
    await insertOrd({ num: `GR-OLD-${i}`, email: 'ord05@example.com', phone: '0905556677', isTest: false, ageMinutes: 25 });
  }
  await withTransaction(pool, async (client) => {
    await guardContact(client, { email: 'ord05@example.com', phone: '0905556677' });
  });

  // 3. 3 recent REAL orders + existing 8 TEST orders -> still allowed (threshold is n > 3)
  for (let i = 1; i <= 3; i++) {
    await insertOrd({ num: `GR-NOW-${i}`, email: 'ord05@example.com', phone: '0905556677', isTest: false, ageMinutes: 2 });
  }
  await withTransaction(pool, async (client) => {
    await guardContact(client, { email: 'ord05@example.com', phone: '0905556677' });
  });

  // 4. 4th recent REAL order -> MUST throw 429 for both exact email and formatted phone match
  await insertOrd({ num: 'GR-NOW-4', email: 'ord05@example.com', phone: '0905556677', isTest: false, ageMinutes: 1 });
  await assert.rejects(
    () => withTransaction(pool, (client) => guardContact(client, { email: 'ORD05@EXAMPLE.COM', phone: '0909999999' })),
    (err) => err.status === 429
  );
  await assert.rejects(
    () => withTransaction(pool, (client) => guardContact(client, { email: 'different@example.com', phone: '0905.556.677' })),
    (err) => err.status === 429
  );
});

test('ORD-06: admin notices, marketing audience, customer portal, admin orders scope/counts/export, owner/review/forecast isolate TEST orders', async (t) => {
  const pool = await createSerializedPool(t);
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO store_settings(setting_key, setting_value) VALUES('orders_enabled','true'::jsonb),('shipping_rates','{\"Toàn quốc\":0}'::jsonb),('payment_methods','[\"cod\"]'::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value");

  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('k9-ord06','GAERU K9 ORD06','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9-ORD06','Type C',250000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query('INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10) ON CONFLICT (warehouse_id,variant_id) DO UPDATE SET quantity=10', [wh.id, variant.id]);

  const ownerPassword = 'Owner-Ord06-Password-2026!';
  const ownerHash = await bcrypt.hash(ownerPassword, 4);
  const custPassword = 'Cust-Ord06-Password-2026!';
  const custHash = await bcrypt.hash(custPassword, 4);

  const cust = (await pool.query("INSERT INTO customers(full_name,email,phone,password_hash,active,email_verified_at) VALUES('ORD06 Real','ord06-real@example.com','0906661111',$1,true,now()) RETURNING id", [custHash])).rows[0];
  await pool.query("INSERT INTO customers(full_name,email,phone,password_hash,active,email_verified_at) VALUES('ORD06 TestOnly','ord06-testonly@example.com','0906662222',$1,true,now())", [custHash]);

  // Seed double opt-in subscriptions
  await pool.query(
    `INSERT INTO marketing_email_subscriptions(email, status, confirmed_at) VALUES
      ('ord06-real@example.com', 'subscribed', now()),
      ('ord06-testonly@example.com', 'subscribed', now()),
      ('ord06-unconfirmed@example.com', 'pending', NULL),
      ('ord06-suppressed@example.com', 'subscribed', now())`
  );
  await pool.query("INSERT INTO marketing_email_suppressions(email) VALUES('ord06-suppressed@example.com')");

  // Seed REAL orders (1 pending, 1 completed, 1 cancelled) + TEST orders (2 pending, 1 completed, 1 cancelled)
  const realPending = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('GR-ORD06-P1', $1, 'ORD06 Real', 'ord06-real@example.com', '0906661111', '10 Real', 'Hà Nội', 'cod', 'pending', 'pending', 250000, 0, 250000, false) RETURNING id`,
    [cust.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES
       ('GR-ORD06-C1', $1, 'ORD06 Real', 'ord06-real@example.com', '0906661111', '10 Real', 'Hà Nội', 'cod', 'paid', 'completed', 250000, 0, 250000, false),
       ('GR-ORD06-X1', $1, 'ORD06 Real', 'ord06-real@example.com', '0906661111', '10 Real', 'Hà Nội', 'cod', 'pending', 'cancelled', 250000, 0, 250000, false),
       ('GR-ORD06-SUP', NULL, 'Suppressed', 'ord06-suppressed@example.com', '0906663333', '10 Real', 'Hà Nội', 'cod', 'pending', 'cancelled', 250000, 0, 250000, false)`,
    [cust.id]
  );
  const testPending = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('TEST-ORD06-P1', $1, 'ORD06 Real', 'ord06-real@example.com', '0906661111', '10 Test', 'Hà Nội', 'cod', 'pending', 'pending', 9999000, 0, 9999000, true) RETURNING id`,
    [cust.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES
       ('TEST-ORD06-P2', NULL, 'ORD06 TestOnly', 'ord06-testonly@example.com', '0906662222', '10 Test', 'Hà Nội', 'cod', 'pending', 'pending', 8888000, 0, 8888000, true),
       ('TEST-ORD06-C1', $1, 'ORD06 Real', 'ord06-real@example.com', '0906661111', '10 Test', 'Hà Nội', 'cod', 'paid', 'completed', 7777000, 0, 7777000, true),
       ('TEST-ORD06-X1', $1, 'ORD06 Real', 'ord06-real@example.com', '0906661111', '10 Test', 'Hà Nội', 'cod', 'pending', 'cancelled', 6666000, 0, 6666000, true)`,
    [cust.id]
  );

  // Seed legacy TEST outbox failure & stock allocation to verify classify() and inventory forecast ignore TEST
  await pool.query("INSERT INTO order_email_outbox(order_id, kind, status, result) VALUES($1, 'receipt', 'failed', 'SMTP từ chối')", [testPending.id]);
  await pool.query('INSERT INTO order_stock_allocations(order_id, warehouse_id, variant_id, quantity) VALUES($1, $2, $3, 99)', [testPending.id, wh.id, variant.id]);
  await pool.query('INSERT INTO order_stock_allocations(order_id, warehouse_id, variant_id, quantity) VALUES($1, $2, $3, 2)', [realPending.id, wh.id, variant.id]);

  // 1. Admin notice feed excludes TEST pending orders; respects permissions
  const notices = await noticePage(pool, { permissions: ['orders.read'] }, {}, 'owner', { page: 1, pageSize: 50 });
  const orderNoticeDetails = notices.items.filter((n) => n.target === 'orders').map((n) => n.detail);
  assert.deepEqual(orderNoticeDetails, ['GR-ORD06-P1']);
  const noPermNotices = await noticePage(pool, { permissions: ['catalog.read'] }, {}, 'staff', { page: 1, pageSize: 50 });
  assert.equal(noPermNotices.items.filter((n) => n.target === 'orders').length, 0);

  // 2. Marketing audience('orders') excludes TEST-only customers & preserves double opt-in + suppression
  const orderAudience = await audience(pool, ['orders']);
  assert.deepEqual(orderAudience, ['ord06-real@example.com']);
  const subAudience = await audience(pool, ['subscribers']);
  assert.ok(subAudience.includes('ord06-testonly@example.com'), 'Subscribed user remains in subscribers source');
  assert.ok(!subAudience.includes('ord06-suppressed@example.com'));
  assert.ok(!subAudience.includes('ord06-unconfirmed@example.com'));

  // 3. order-review classify() ignores TEST outbox failures
  await classify(pool, { smtpConfigured: true });
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM order_reviews WHERE order_id=$1', [testPending.id])).rows[0].c), 0);

  // 4. Inventory forecast excludes TEST allocations
  const forecast = await calculateInventoryForecast(pool, { days: 30, warehouseId: wh.id, useCache: false });
  const k9Forecast = forecast.items.find((it) => it.sku === 'K9-ORD06');
  assert.ok(k9Forecast);
  assert.equal(k9Forecast.soldUnits, 2, 'Forecast must exclude 99-unit TEST allocation');

  // Start HTTP app to verify Customer Portal, Admin Orders (real/test/all + XLSX), Customers, Owner, and Review endpoints
  const config = {
    NODE_ENV: 'test',
    ALLOW_TEST_ORDERS: true,
    STORE_ORDERS_ENABLED: true,
    SESSION_SECRET: 'ord06-session-secret-at-least-32-chars',
    ADMIN_USERNAME: 'owner',
    ADMIN_PASSWORD_HASH: ownerHash,
    PUBLIC_BASE_URL: 'https://gaeru.com'
  };
  const app = createApp({ pool, sessionStore: new session.MemoryStore(), config });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  // 5. Customer portal hides TEST orders across list, detail, eligibility, and cancel
  let custCookie = '';
  const cCsrf = await fetch(base + '/api/csrf');
  custCookie = mergeCookies(custCookie, cCsrf);
  let { csrfToken: cTok } = await cCsrf.json();
  const cLogin = await fetch(base + '/api/customer-auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, Cookie: custCookie },
    body: JSON.stringify({ email: 'ord06-real@example.com', password: custPassword })
  });
  assert.equal(cLogin.status, 200);
  custCookie = mergeCookies(custCookie, cLogin);
  const cCsrf2 = await fetch(base + '/api/csrf', { headers: { Cookie: custCookie } });
  custCookie = mergeCookies(custCookie, cCsrf2);
  ({ csrfToken: cTok } = await cCsrf2.json());

  const myOrdersRes = await fetch(base + '/api/customer/orders', { headers: { Cookie: custCookie } });
  assert.equal(myOrdersRes.status, 200);
  const myOrders = (await myOrdersRes.json()).orders;
  assert.equal(myOrders.length, 3);
  assert.ok(myOrders.every((o) => !String(o.orderNumber).startsWith('TEST-')), 'Customer order history must not contain TEST orders');

  assert.equal((await fetch(base + `/api/customer/orders/${testPending.id}`, { headers: { Cookie: custCookie } })).status, 404);
  assert.equal((await fetch(base + `/api/customer/orders/${testPending.id}/after-sales/eligibility`, { headers: { Cookie: custCookie } })).status, 404);
  const rmaTestRes = await fetch(base + `/api/customer/orders/${testPending.id}/after-sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, Cookie: custCookie },
    body: JSON.stringify({ returnType: 'refund', reasonCategory: 'faulty', reason: 'Try opening RMA return on a TEST order' })
  });
  assert.equal(rmaTestRes.status, 404);

  // 6. Admin orders API: default real, explicit test, all, invalid 400, and XLSX export scope=all compatibility
  const owner = await loginOwner(base, 'owner', ownerPassword);

  const realListRes = await fetch(base + '/api/gaeru_ceo/orders?overview=1', { headers: { Cookie: owner.cookie } });
  assert.equal(realListRes.status, 200);
  assert.match(realListRes.headers.get('cache-control') || '', /no-store/i);
  const realList = await realListRes.json();
  assert.equal(realList.orderScope, 'real');
  assert.equal(realList.pagination.total, 4);
  assert.equal(realList.overview.pending, 1);
  assert.equal(realList.overview.completed, 1);
  assert.equal(realList.overview.cancelled, 2);
  assert.equal(realList.overview.cancelled_or_returned, 2);
  assert.ok(realList.orders.every((o) => o.isTest === false));

  const testListRes = await fetch(base + '/api/gaeru_ceo/orders?orderScope=test&overview=1', { headers: { Cookie: owner.cookie } });
  assert.equal(testListRes.status, 410);
  assert.equal((await testListRes.json()).code, 'TEST_ORDER_FEATURE_REMOVED');

  const allListRes = await fetch(base + '/api/gaeru_ceo/orders?orderScope=all&overview=1', { headers: { Cookie: owner.cookie } });
  assert.equal(allListRes.status, 410);
  assert.equal((await allListRes.json()).code, 'TEST_ORDER_FEATURE_REMOVED');

  const badScopeRes = await fetch(base + '/api/gaeru_ceo/orders?orderScope=injected', { headers: { Cookie: owner.cookie } });
  assert.equal(badScopeRes.status, 400);

  // Excel export with scope=all MUST continue working without colliding with orderScope
  const xlsxRes = await fetch(base + '/api/gaeru_ceo/orders?format=xlsx&scope=all', { headers: { Cookie: owner.cookie } });
  assert.equal(xlsxRes.status, 200);
  assert.match(xlsxRes.headers.get('content-type') || '', /spreadsheetml/);

  // 7. Admin customers & Owner dashboard counts exclude TEST orders
  const custList = await (await fetch(base + '/api/gaeru_ceo/customers', { headers: { Cookie: owner.cookie } })).json();
  const realCustRow = custList.customers.find((c) => c.email === 'ord06-real@example.com');
  const testOnlyCustRow = custList.customers.find((c) => c.email === 'ord06-testonly@example.com');
  assert.equal(realCustRow.orderCount, 3, 'Customer orderCount must count only real orders');
  assert.equal(testOnlyCustRow.orderCount, 0, 'TEST-only customer must have 0 real orders');

  const custDetail = await (await fetch(base + `/api/gaeru_ceo/customers/${cust.id}`, { headers: { Cookie: owner.cookie } })).json();
  assert.equal(custDetail.orders.length, 3);
  assert.ok(custDetail.orders.every((o) => !String(o.orderNumber).startsWith('TEST-')));

  const ownerDashRes = await fetch(base + '/api/gaeru_ceo/owner', { headers: { Cookie: owner.cookie } });
  assert.equal(ownerDashRes.status, 200);
  const ownerDash = await ownerDashRes.json();
  assert.equal(ownerDash.counts.openOrders, 1, 'Owner openOrders must exclude TEST orders');

  // Even if a legacy TEST row existed in order_reviews, GET /orders/review excludes it
  await pool.query("INSERT INTO order_reviews(order_id, reason) VALUES($1, 'delivery_failed') ON CONFLICT DO NOTHING", [testPending.id]);
  const reviewRes = await fetch(base + '/api/gaeru_ceo/orders/review', { headers: { Cookie: owner.cookie } });
  assert.equal(reviewRes.status, 200);
  const reviewData = await reviewRes.json();
  assert.equal(reviewData.total, 0);
  assert.equal(reviewData.orders.length, 0);
});

test('ORD-07..11: historical TEST guards protect print/carrier-label, Excel columns, abandoned-cart pagination, tracking/RMA, and customer deletion', async (t) => {
  const pool = await createSerializedPool(t);
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('k9-ord711','GAERU K9','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9-711','Type C',250000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query('INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10) ON CONFLICT (warehouse_id,variant_id) DO UPDATE SET quantity=10', [wh.id, variant.id]);

  const ownerPassword = 'Owner-Ord711-Password-2026!';
  const ownerHash = await bcrypt.hash(ownerPassword, 4);
  const custPureTest = (await pool.query("INSERT INTO customers(full_name,email,phone,password_hash,active,email_verified_at) VALUES('Pure Test Cust','puretest@example.com','0907110001','h',true,now()) RETURNING id")).rows[0];
  const custRealOblig = (await pool.query("INSERT INTO customers(full_name,email,phone,password_hash,active,email_verified_at) VALUES('Oblig Test Cust','obligtest@example.com','0907110002','h',true,now()) RETURNING id")).rows[0];

  const realOrder = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, delivered_at)
     VALUES('GR-ORD711-REAL', 'Real Buyer', 'real711@example.com', '0907119999', '10 Real St', 'Hà Nội', 'cod', 'pending', 'processing', 250000, 0, 250000, false, NULL) RETURNING id`
  )).rows[0];
  // Historical TEST order using a GR- prefix (proving guards rely on boolean is_test, NOT orderNumber prefix!)
  const histTestOrder = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, delivered_at)
     VALUES('GR-LEGACY-TEST-01', $1, 'Pure Test Cust', 'puretest@example.com', '0907110001', '10 Test St', 'Hà Nội', 'cod', 'pending', 'shipped', 250000, 0, 250000, true, now() - interval '1 day') RETURNING id`,
    [custPureTest.id]
  )).rows[0];
  const histTestWithReceipt = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('TEST-OBLIG-01', $1, 'Oblig Test Cust', 'obligtest@example.com', '0907110002', '10 Test St', 'Hà Nội', 'cod', 'pending', 'shipped', 250000, 0, 250000, true) RETURNING id`,
    [custRealOblig.id]
  )).rows[0];
  await pool.query("INSERT INTO sales_receipts(order_id, amount_vnd, method, reference, request_key, request_hash, created_by) VALUES($1, 250000, 'cash', 'REC-LEGACY-1', 'rk-legacy-1', 'rh-legacy-1', 'owner')", [histTestWithReceipt.id]);
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, status, label_url)
     VALUES($1, 'spx', 'SPX-LEGACY-TEST', 'created', 'https://spx.vn/label/test')`,
    [histTestOrder.id]
  );

  // ORD-08: Dynamic Excel column naming
  assert.equal(excelColumnName(16), 'P');
  assert.equal(excelColumnName(17), 'Q');
  assert.equal(excelColumnName(27), 'AA');

  // ORD-09: Abandoned cart operational list, total, and summary stay strictly aligned when legacy TEST-recovered rows exist
  const acReal = (await captureAbandonedCart(pool, { email: 'ac-real711@example.com', items: [{ variantId: variant.id, quantity: 1 }], recoveryConsent: true })).cart;
  const acTest = (await captureAbandonedCart(pool, { email: 'ac-test711@example.com', items: [{ variantId: variant.id, quantity: 1 }], recoveryConsent: true })).cart;
  await pool.query("UPDATE abandoned_carts SET status='recovered', order_id=$1, recovered_at=now() WHERE id=$2", [realOrder.id, acReal.id]);
  await pool.query("UPDATE abandoned_carts SET status='recovered', order_id=$1, recovered_at=now() WHERE id=$2", [histTestOrder.id, acTest.id]);
  const opList = await listAbandonedCarts(pool, { status: 'recovered', view: 'operational' });
  assert.equal(opList.total, 1);
  assert.equal(opList.carts.length, 1);
  assert.equal(opList.carts[0].id, acReal.id);
  assert.equal(opList.summary.recovered_count, 1);
  assert.equal(opList.summary.legacy_test_recovered_count, 1);
  const recList = await listAbandonedCarts(pool, { status: 'recovered', view: 'reconciliation' });
  assert.equal(recList.total, 1);
  assert.equal(recList.carts.length, 1);
  assert.equal(recList.carts[0].id, acTest.id);

  // ORD-10 (service layer): createCustomerReturnRequest rejects historical TEST order even without customerId
  await assert.rejects(
    () => withTransaction(pool, (c) => createCustomerReturnRequest(c, {
      orderId: histTestOrder.id,
      requestedBy: 'guest',
      returnType: 'refund',
      reasonCategory: 'faulty',
      reason: 'Direct service test without customerId'
    })),
    (err) => err.status === 404
  );

  // ORD-11: Pure simulated TEST shipped order MUST NOT block account deletion, while historical TEST with real receipt/shipment MUST block
  // Remove shipment from histTestOrder temporarily to prove pure simulated shipped TEST does not block
  await pool.query('DELETE FROM carrier_shipments WHERE order_id=$1', [histTestOrder.id]);
  const pureGuard = await withTransaction(pool, (c) => hasBlockingCustomerActivity(c, custPureTest.id));
  assert.equal(pureGuard.blocked, false, 'Pure simulated historical TEST shipped order must not block account deletion');
  const obligGuard = await withTransaction(pool, (c) => hasBlockingCustomerActivity(c, custRealOblig.id));
  assert.equal(obligGuard.blocked, true, 'Historical TEST order with real sales_receipt must still block account deletion');

  // Re-attach shipment on histTestOrder to verify ORD-07 carrier-label block & ORD-11 shipment block
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, status, label_url)
     VALUES($1, 'spx', 'SPX-LEGACY-TEST', 'created', 'https://spx.vn/label/test')`,
    [histTestOrder.id]
  );
  const shipGuard = await withTransaction(pool, (c) => hasBlockingCustomerActivity(c, custPureTest.id));
  assert.equal(shipGuard.blocked, true, 'Historical TEST order with active carrier_shipment must block account deletion');

  const config = {
    NODE_ENV: 'test',
    STORE_ORDERS_ENABLED: true,
    SESSION_SECRET: 'ord711-session-secret-at-least-32-chars',
    ADMIN_USERNAME: 'owner',
    ADMIN_PASSWORD_HASH: ownerHash,
    PUBLIC_BASE_URL: 'https://gaeru.com'
  };
  const app = createApp({ pool, sessionStore: new session.MemoryStore(), config });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const owner = await loginOwner(base, 'owner', ownerPassword);

  // ORD-07: Label print blocks historical TEST (single and mixed REAL+TEST batch); invoice renders TEST banner without barcode; carrier-label blocks with 409
  const labelTestRes = await fetch(base + '/api/gaeru_ceo/orders/print', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ ids: [histTestOrder.id], format: 'label' })
  });
  assert.equal(labelTestRes.status, 409);
  assert.equal((await labelTestRes.json()).code, 'TEST_ORDER_LABEL_FORBIDDEN');

  const labelMixedRes = await fetch(base + '/api/gaeru_ceo/orders/print', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ ids: [realOrder.id, histTestOrder.id], format: 'label' })
  });
  assert.equal(labelMixedRes.status, 409);

  const invoiceTestRes = await fetch(base + '/api/gaeru_ceo/orders/print', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ ids: [histTestOrder.id], format: 'invoice' })
  });
  assert.equal(invoiceTestRes.status, 200);
  const invoiceHtml = await invoiceTestRes.text();
  assert.match(invoiceHtml, /TEST — KHÔNG GIAO HÀNG \/ KHÔNG THU TIỀN/);
  assert.doesNotMatch(invoiceHtml, /class="order-scan-code"/);

  const carrierLabelRes = await fetch(base + `/api/gaeru_ceo/orders/${histTestOrder.id}/carrier-label`, {
    headers: { Cookie: owner.cookie },
    redirect: 'manual'
  });
  assert.equal(carrierLabelRes.status, 409);
  assert.equal((await carrierLabelRes.json()).code, 'TEST_ORDER_LABEL_FORBIDDEN');

  // ORD-10 (public HTTP): Tracking lookup & return-request reject historical TEST order even with matching phone & delivered status
  const trackRes = await fetch(base + '/api/tracking/lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ orderNumber: 'GR-LEGACY-TEST-01', challenge: '0907110001' })
  });
  assert.equal(trackRes.status, 404);

  const pubReturnRes = await fetch(base + '/api/tracking/return-request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({
      orderNumber: 'GR-LEGACY-TEST-01',
      challenge: '0907110001',
      returnType: 'refund',
      reasonCategory: 'faulty',
      reason: 'Attempt public return on historical TEST order'
    })
  });
  assert.equal(pubReturnRes.status, 404);
});
