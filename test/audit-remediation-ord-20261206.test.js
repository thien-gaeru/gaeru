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

  // Create 1 real COD order (qty 2 -> stock drops 10 -> 8) and 1 TEST COD order (qty 2 -> stock stays 8)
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
  assert.equal(testRes.status, 201, await testRes.clone().text());
  const testOrder = (await testRes.json()).order;
  await pool.query('UPDATE orders SET customer_id = $2 WHERE id = $1', [testOrder.id, customer.id]);

  // Verify stock after real (2) + test (2): 10 - 2 = 8
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity), 8);

  const owner = await loginOwner(base, 'owner', adminPass);

  // 1. Security checks: unauthenticated 401, missing CSRF 403, invalid UUID 400, missing order 404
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

  const missingRes = await fetch(base + '/api/gaeru_ceo/orders/00000000-0000-4000-8000-000000000099/test-flag', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: true })
  });
  assert.equal(missingRes.status, 404);

  // 2. Flip real -> TEST MUST return 409; allocations & flag unchanged
  const flipRealRes = await fetch(base + `/api/gaeru_ceo/orders/${realOrder.id}/test-flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: true, reason: 'Try flipping real order' })
  });
  assert.equal(flipRealRes.status, 409);
  assert.equal((await pool.query('SELECT is_test FROM orders WHERE id=$1', [realOrder.id])).rows[0].is_test, false);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM order_stock_allocations WHERE order_id=$1 AND released_at IS NULL', [realOrder.id])).rows[0].c), 1);

  // 3. Flip TEST -> real MUST return 409
  const flipTestRes = await fetch(base + `/api/gaeru_ceo/orders/${testOrder.id}/test-flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: false, reason: 'Try flipping test order' })
  });
  assert.equal(flipTestRes.status, 409);
  assert.equal((await pool.query('SELECT is_test FROM orders WHERE id=$1', [testOrder.id])).rows[0].is_test, true);

  // 4. Idempotent same-flag call returns 200 without fake audit log or stock change
  const auditCountBefore = Number((await pool.query("SELECT COUNT(*)::int AS c FROM audit_events WHERE action='order.test_flag.update'")).rows[0].c);
  const idemRes = await fetch(base + `/api/gaeru_ceo/orders/${realOrder.id}/test-flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: false })
  });
  assert.equal(idemRes.status, 200);
  const idemJson = await idemRes.json();
  assert.equal(idemJson.order.isTest, false);
  assert.equal(idemJson.order.unchanged, true);
  assert.equal(Number((await pool.query("SELECT COUNT(*)::int AS c FROM audit_events WHERE action='order.test_flag.update'")).rows[0].c), auditCountBefore);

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

    // Concurrent attempt to flip order to TEST MUST be rejected with 409 referencing unresolved attempt
    const flagRes = await fetch(base + `/api/gaeru_ceo/orders/${orderId}/test-flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
      body: JSON.stringify({ isTest: true, reason: 'Concurrent race test' })
    });
    const flagJson = await flagRes.json();
    assert.equal(flagRes.status, 409, JSON.stringify(flagJson));
    assert.match(flagJson.error || '', /đang tạo hoặc chờ đối soát vận đơn/i);
    assert.equal((await pool.query('SELECT is_test FROM orders WHERE id=$1', [orderId])).rows[0].is_test, false);
  } finally {
    carrierBarrier.resolve();
  }

  const wbResult = await waybillPromise;
  assert.equal(wbResult.success, true);
  assert.equal(wbResult.shipment.trackingNumber, 'SPX-ORD03-001');
  assert.equal(carrierCalls, 1);

  // Also test unresolved 'unknown' attempt on a fresh order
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
  assert.equal(unknownRes.status, 409, JSON.stringify(unknownJson));
  assert.match(unknownJson.error || '', /đang tạo hoặc chờ đối soát vận đơn/i);
});
