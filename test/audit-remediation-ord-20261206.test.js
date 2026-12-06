'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const { PGlite } = require('@electric-sql/pglite');

const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');
const { recordFullOrderPayment } = require('../src/finance-api');
const { channelReport } = require('../src/channel-reports');
const {
  captureAbandonedCart,
  markCartRecovered,
  sendRecoveryEmail,
  listAbandonedCarts,
  optOutAbandonedCart
} = require('../src/abandoned-cart');
const { guardContact, classify } = require('../src/order-review');
const { noticePage } = require('../src/admin-notice-feed');
const { audience } = require('../src/email-marketing');
const { calculateInventoryForecast } = require('../src/inventory-forecast');
const { excelColumnName } = require('../src/order-export');
const { hasBlockingCustomerActivity } = require('../src/customer-lifecycle');
const { withTransaction } = require('../src/db');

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

test('ORD-01..03 (Stage A/D/E): checkout rejects isTest:true with zero side effects and test-flag returns 410', async (t) => {
  const pool = await createSerializedPool(t);
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO store_settings(setting_key, setting_value) VALUES('orders_enabled','true'::jsonb),('shipping_rates','{\"Toàn quốc\":0}'::jsonb),('payment_methods','[\"cod\",\"momo\"]'::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value");

  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-k9','GAERU K9','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9TC2M','Chân Type C · Bộ 2 Micro',250000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10)", [wh.id, variant.id]);

  const voucher = (await pool.query(
    `INSERT INTO marketing_vouchers(code, title, kind, amount, min_spend_vnd, starts_at, ends_at, total_limit, per_customer_limit, public_claim, active)
     VALUES('TESTBLOCK50', 'Voucher 50k', 'fixed', 50000, 100000, now() - interval '1 day', now() + interval '7 days', 5, 1, true, true)
     RETURNING id`
  )).rows[0];
  assert.ok(voucher.id);

  const custPass = 'Customer-ord01-2026!';
  const customer = (await pool.query(
    "INSERT INTO customers(email,full_name,phone,password_hash,active,email_verified_at) VALUES('buyer-ord01@example.test','Khách ORD01','0901234567',$1,true,now()) RETURNING id",
    [bcrypt.hashSync(custPass, 4)]
  )).rows[0];
  await pool.query("INSERT INTO customer_loyalty(customer_id, points_balance, lifetime_earned) VALUES($1, 20000, 20000) ON CONFLICT (customer_id) DO UPDATE SET points_balance=20000", [customer.id]);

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

  // Capture an abandoned cart for this customer before attempting blocked TEST checkout
  await captureAbandonedCart(pool, {
    customerId: customer.id,
    email: 'buyer-ord01@example.test',
    customerName: 'Khách ORD01',
    phone: '0901234567',
    items: [{ variantId: variant.id, productName: 'GAERU K9', variantName: 'Type-C 2 mic', priceVnd: 250000, quantity: 1 }],
    subtotalVnd: 250000,
    recoveryConsent: true
  });

  // Login customer and attempt isTest: true with voucher + loyalty points + idempotency key
  let cCookie = '';
  const cCsrf1 = await fetch(base + '/api/csrf');
  cCookie = mergeCookies(cCookie, cCsrf1);
  let { csrfToken: cTok } = await cCsrf1.json();
  const cLogin = await fetch(base + '/api/customer-auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, Cookie: cCookie },
    body: JSON.stringify({ email: 'buyer-ord01@example.test', password: custPass })
  });
  assert.equal(cLogin.status, 200);
  cCookie = mergeCookies(cCookie, cLogin);
  const cCsrf2 = await fetch(base + '/api/csrf', { headers: { Cookie: cCookie } });
  cCookie = mergeCookies(cCookie, cCsrf2);
  ({ csrfToken: cTok } = await cCsrf2.json());

  const idemKey = 'ord01-blocked-test-idem-key';
  for (let attempt = 0; attempt < 2; attempt++) {
    const blockedRes = await fetch(base + '/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, 'X-Idempotency-Key': idemKey, Cookie: cCookie },
      body: JSON.stringify({
        isTest: true,
        voucherCode: 'TESTBLOCK50',
        loyaltyPointsToRedeem: 10000,
        customer: { name: 'Test Buyer', email: 'buyer-ord01@example.test', phone: '0901234567', address: '12 Le Loi', city: 'Hà Nội' },
        paymentMethod: 'cod',
        items: [{ variantId: variant.id, quantity: 2 }]
      })
    });
    assert.equal(blockedRes.status, 403);
    assert.equal((await blockedRes.json()).code, 'TEST_ORDER_DISABLED');
  }

  // Wrong-type isTest payload MUST fail with 400 and zero side effects
  const wrongTypeRes = await fetch(base + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, 'X-Idempotency-Key': 'ord01-bad-type', Cookie: cCookie },
    body: JSON.stringify({
      isTest: 'true',
      customer: { name: 'Bad Type', email: 'buyer-ord01@example.test', phone: '0901234567', address: '12 Le Loi', city: 'Hà Nội' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 1 }]
    })
  });
  assert.equal(wrongTypeRes.status, 400);

  // Assert ZERO side effects across DB
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM orders')).rows[0].c), 0);
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity), 10);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM voucher_redemptions')).rows[0].c), 0);
  assert.equal(Number((await pool.query('SELECT points_balance FROM customer_loyalty WHERE customer_id=$1', [customer.id])).rows[0].points_balance), 20000);
  assert.equal(Number((await pool.query('SELECT COUNT(*)::int AS c FROM order_email_outbox')).rows[0].c), 0);
  assert.equal((await pool.query("SELECT status FROM abandoned_carts WHERE email='buyer-ord01@example.test'")).rows[0].status, 'abandoned');

  // Create 1 normal real COD order (qty 2 -> stock drops 10 -> 8)
  const realRes = await fetch(base + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, 'X-Idempotency-Key': 'ord01-real-key', Cookie: cCookie },
    body: JSON.stringify({
      customer: { name: 'Real Buyer', email: 'buyer-ord01@example.test', phone: '0901234567', address: '12 Le Loi', city: 'Hà Nội' },
      paymentMethod: 'cod',
      items: [{ variantId: variant.id, quantity: 2 }]
    })
  });
  assert.equal(realRes.status, 201, await realRes.clone().text());
  const realOrder = (await realRes.json()).order;
  assert.equal(Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity), 8);

  // Deprecated test-flag endpoint keeps auth/CSRF/UUID security and returns 410 TEST_ORDER_FEATURE_REMOVED
  const owner = await loginOwner(base, 'owner', adminPass);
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

  const goneRes = await fetch(base + `/api/gaeru_ceo/orders/${realOrder.id}/test-flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ isTest: true })
  });
  assert.equal(goneRes.status, 410);
  assert.equal((await goneRes.json()).code, 'TEST_ORDER_FEATURE_REMOVED');

  // Record payment and verify channel report works cleanly without is_test
  await withTransaction(pool, async (client) => {
    await client.query("UPDATE orders SET status='completed', payment_status='paid' WHERE id=$1", [realOrder.id]);
    await recordFullOrderPayment(client, realOrder.id, { username: 'owner' });
  });
  const todayVn = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
  const report = await channelReport(pool, todayVn, todayVn);
  const webChannel = report.channels.find((c) => c.id === 'web');
  assert.equal(webChannel.orders, 1);
});

test('ORD-04: abandoned-cart recovery, pagination, summary, and opt-out operate cleanly without is_test', async (t) => {
  const pool = await createSerializedPool(t);
  const cust = (await pool.query(
    "INSERT INTO customers(email,full_name,phone,password_hash,active,email_verified_at) VALUES('ord04@example.test','Khách ORD04','0904445555','x',true,now()) RETURNING id"
  )).rows[0];

  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-k9-ord04','GAERU K9','audio',true) RETURNING id")).rows[0];
  const v1 = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9TC2M-O4','Type-C 2 mic',286300,10,true) RETURNING id", [prod.id])).rows[0];
  const v2 = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9IP1M-O4','Lightning 1 mic',199000,10,true) RETURNING id", [prod.id])).rows[0];

  const cart1 = await captureAbandonedCart(pool, {
    customerId: cust.id,
    email: 'ord04@example.test',
    customerName: 'Khách ORD04',
    phone: '0904445555',
    items: [{ variantId: v1.id, quantity: 1 }],
    recoveryConsent: true
  });
  const cart2 = await captureAbandonedCart(pool, {
    email: 'ord04-optout@example.test',
    customerName: 'Khách OptOut',
    phone: '0904445556',
    items: [{ variantId: v2.id, quantity: 1 }],
    recoveryConsent: true
  });

  const realOrder = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-ORD04-01', $1, 'Khách ORD04', 'ord04@example.test', '0904445555', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 286300, 0, 286300)
     RETURNING id`,
    [cust.id]
  )).rows[0];

  await withTransaction(pool, async (client) => {
    await markCartRecovered(client, { email: 'ord04@example.test', customerId: cust.id, orderId: realOrder.id });
  });

  const sent = [];
  const fakeMailer = { async sendMail(m) { sent.push(m); return { accepted: [m.to], rejected: [] }; } };
  const cart1Row = (await pool.query('SELECT * FROM abandoned_carts WHERE id=$1', [cart1.cart.id])).rows[0];
  assert.equal(cart1Row.status, 'recovered');
  assert.equal(cart1Row.order_id, realOrder.id);

  const sendResult = await sendRecoveryEmail(pool, { smtp: { from: 'GAERU <business@gaeru.com>', publicBaseUrl: 'https://gaeru.com' } }, cart1Row, fakeMailer);
  assert.equal(sendResult.success, false);
  assert.equal(sent.length, 0);

  const optedOut = await optOutAbandonedCart(pool, cart2.recoveryToken);
  assert.equal(optedOut, true);

  const listed = await listAbandonedCarts(pool, { page: 1, pageSize: 10 });
  assert.equal(listed.total, 2);
  assert.equal(listed.carts.length, 2);
  assert.equal(listed.summary.total_count, 2);
  assert.equal(listed.summary.recovered_count, 1);
  assert.equal(listed.summary.opted_out_count, 1);
  assert.equal(Number(listed.summary.recovered_revenue_vnd), 286300);
});

test('ORD-05: guardContact strictly enforces 15-minute rate limit without is_test', async (t) => {
  const pool = await createSerializedPool(t);
  for (let i = 1; i <= 4; i++) {
    await pool.query(
      `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
       VALUES($1, 'Buyer', 'ord05@example.test', '0905556666', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 200000, 0, 200000)`,
      [`GR-ORD05-${i}`]
    );
  }
  await assert.rejects(
    () => withTransaction(pool, (client) => guardContact(client, { email: 'ord05@example.test', phone: '0905556666' })),
    (err) => err.status === 429
  );
  await withTransaction(pool, (client) => guardContact(client, { email: 'other-ord05@example.test', phone: '0905556699' }));
});

test('ORD-06..11: operational endpoints, orderScope 410/400, dynamic Excel columns, print, tracking/RMA, and customer lifecycle operate without is_test', async (t) => {
  const pool = await createSerializedPool(t);
  const wh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN' LIMIT 1")).rows[0]
    || (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('MAIN','Kho chính',true) RETURNING id")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-k9','GAERU K9','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9TC2M','Chân Type C · Bộ 2 Micro',250000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10)", [wh.id, variant.id]);

  const ownerPass = 'Owner-ord06-2026!';
  const custPass = 'Customer-ord06-2026!';
  const cust = (await pool.query(
    "INSERT INTO customers(email,full_name,phone,password_hash,active,email_verified_at) VALUES('ord06-real@example.com','Khách Thật','0906667777',$1,true,now()) RETURNING id",
    [bcrypt.hashSync(custPass, 4)]
  )).rows[0];
  const cleanCust = (await pool.query(
    "INSERT INTO customers(email,full_name,phone,password_hash,active,email_verified_at) VALUES('ord06-clean@example.com','Khách Sạch','0906667788',$1,true,now()) RETURNING id",
    [bcrypt.hashSync(custPass, 4)]
  )).rows[0];

  await pool.query("INSERT INTO marketing_email_subscriptions(email, status, confirmed_at) VALUES('ord06-real@example.com', 'subscribed', now()) ON CONFLICT DO NOTHING");

  const pendingOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-ORD06-01', $1, 'Khách Thật', 'ord06-real@example.com', '0906667777', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 250000, 0, 250000)
     RETURNING id`,
    [cust.id]
  )).rows[0];
  const completedOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, delivered_at)
     VALUES('GR-ORD06-02', $1, 'Khách Thật', 'ord06-real@example.com', '0906667777', '12 Le Loi', 'Hà Nội', 'cod', 'paid', 'completed', 250000, 0, 250000, now() - interval '1 day')
     RETURNING id`,
    [cust.id]
  )).rows[0];
  const shippedOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-ORD06-03', $1, 'Khách Thật', 'ord06-real@example.com', '0906667777', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'shipped', 250000, 0, 250000)
     RETURNING id`,
    [cust.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO order_items(order_id, variant_id, product_name, variant_name, sku, unit_price_vnd, quantity, line_total_vnd)
     VALUES($1,$4,'GAERU K9','Type-C 2 mic','K9TC2M',250000,1,250000),($2,$4,'GAERU K9','Type-C 2 mic','K9TC2M',250000,1,250000),($3,$4,'GAERU K9','Type-C 2 mic','K9TC2M',250000,1,250000)`,
    [pendingOrd.id, completedOrd.id, shippedOrd.id, variant.id]
  );
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, status, label_url, cod_amount_vnd, cod_settlement_status)
     VALUES($1, 'viettel', 'VTP-REAL-01', 'delivering', 'https://viettelpost.vn/label/VTP-REAL-01', 250000, 'unsettled')`,
    [shippedOrd.id]
  );

  const config = {
    NODE_ENV: 'test',
    STORE_ORDERS_ENABLED: true,
    SESSION_SECRET: 'ord06-session-secret-at-least-32-chars',
    AUTH_ENCRYPTION_KEY: 'ord06-encryption-key-at-least-32-chars',
    ADMIN_USERNAME: 'owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync(ownerPass, 4),
    PUBLIC_BASE_URL: 'https://gaeru.example'
  };
  const app = createApp({ pool, sessionStore: new session.MemoryStore(), config });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  // Dynamic Excel column helper
  assert.equal(excelColumnName(1), 'A');
  assert.equal(excelColumnName(16), 'P');
  assert.equal(excelColumnName(27), 'AA');

  // Notice feed, marketing audience, review classify, inventory forecast
  const notices = await noticePage(pool, { permissions: ['orders.read'] }, config, 'owner', {});
  assert.ok(notices.items.some((n) => n.detail === 'GR-ORD06-01'));
  const emails = await audience(pool, ['orders']);
  assert.ok(emails.includes('ord06-real@example.com'));
  await classify(pool, { smtpConfigured: true });
  const forecast = await calculateInventoryForecast(pool, { days: 30 });
  assert.ok(Array.isArray(forecast.items));

  // Admin API: orderScope=real OK, test/all -> 410, invalid -> 400, XLSX export OK
  const owner = await loginOwner(base, 'owner', ownerPass);
  const realListRes = await fetch(base + '/api/gaeru_ceo/orders?overview=1', { headers: { Cookie: owner.cookie } });
  assert.equal(realListRes.status, 200);
  const realList = await realListRes.json();
  assert.equal(realList.orderScope, 'real');
  assert.equal(realList.pagination.total, 3);
  assert.equal(realList.overview.pending, 1);
  assert.equal(realList.overview.completed, 1);
  assert.equal(realList.overview.shipped, 1);

  for (const retiredScope of ['test', 'all']) {
    const res = await fetch(base + `/api/gaeru_ceo/orders?orderScope=${retiredScope}&overview=1`, { headers: { Cookie: owner.cookie } });
    assert.equal(res.status, 410);
    assert.equal((await res.json()).code, 'TEST_ORDER_FEATURE_REMOVED');
  }
  assert.equal((await fetch(base + '/api/gaeru_ceo/orders?orderScope=invalid', { headers: { Cookie: owner.cookie } })).status, 400);

  const xlsxRes = await fetch(base + '/api/gaeru_ceo/orders?format=xlsx&scope=all', { headers: { Cookie: owner.cookie } });
  assert.equal(xlsxRes.status, 200);
  assert.match(xlsxRes.headers.get('content-type') || '', /spreadsheetml/);

  // Print & carrier-label work for real orders
  const printRes = await fetch(base + '/api/gaeru_ceo/orders/print', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': owner.csrfToken, Cookie: owner.cookie },
    body: JSON.stringify({ ids: [shippedOrd.id], format: 'label' })
  });
  assert.equal(printRes.status, 200);
  assert.match(await printRes.text(), /GR-ORD06-03/);

  const carrierLabelRes = await fetch(base + `/api/gaeru_ceo/orders/${shippedOrd.id}/carrier-label`, {
    headers: { Cookie: owner.cookie },
    redirect: 'manual'
  });
  assert.equal(carrierLabelRes.status, 302);
  assert.equal(carrierLabelRes.headers.get('location'), 'https://viettelpost.vn/label/VTP-REAL-01');

  // Owner dashboard & review endpoint work cleanly
  const ownerDash = await (await fetch(base + '/api/gaeru_ceo/owner', { headers: { Cookie: owner.cookie } })).json();
  assert.equal(ownerDash.counts.openOrders, 1);
  assert.equal((await fetch(base + '/api/gaeru_ceo/orders/review', { headers: { Cookie: owner.cookie } })).status, 200);

  // Tracking lookup & logged-in customer portal + return request
  const trackRes = await fetch(base + '/api/tracking/lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderNumber: 'GR-ORD06-02', challenge: '0906667777' })
  });
  assert.equal(trackRes.status, 200);
  assert.equal((await trackRes.json()).found, true);

  let custCookie = '';
  const cCsrf1 = await fetch(base + '/api/csrf');
  custCookie = mergeCookies(custCookie, cCsrf1);
  let { csrfToken: cTok } = await cCsrf1.json();
  const cLogin = await fetch(base + '/api/customer-auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, Cookie: custCookie },
    body: JSON.stringify({ email: 'ord06-real@example.com', password: custPass })
  });
  assert.equal(cLogin.status, 200);
  custCookie = mergeCookies(custCookie, cLogin);
  const cCsrf2 = await fetch(base + '/api/csrf', { headers: { Cookie: custCookie } });
  custCookie = mergeCookies(custCookie, cCsrf2);
  ({ csrfToken: cTok } = await cCsrf2.json());

  const myOrders = await (await fetch(base + '/api/customer/orders', { headers: { Cookie: custCookie } })).json();
  assert.equal(myOrders.orders.length, 3);
  const eligRes = await fetch(base + `/api/customer/orders/${completedOrd.id}/after-sales/eligibility`, { headers: { Cookie: custCookie } });
  assert.equal(eligRes.status, 200);
  assert.equal((await eligRes.json()).eligible, true);

  const returnRes = await fetch(base + '/api/tracking/return-request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': cTok, Cookie: custCookie },
    body: JSON.stringify({
      orderNumber: 'GR-ORD06-02',
      challenge: '0906667777',
      returnType: 'exchange',
      reasonCategory: 'faulty',
      reason: 'Sản phẩm bị rè micro khi kiểm tra thực tế'
    })
  });
  assert.equal(returnRes.status, 201, await returnRes.clone().text());

  // Customer lifecycle deletion guard: shipped order blocks; clean account allowed
  assert.equal((await withTransaction(pool, (client) => hasBlockingCustomerActivity(client, cust.id))).blocked, true);
  assert.equal((await withTransaction(pool, (client) => hasBlockingCustomerActivity(client, cleanCust.id))).blocked, false);
});
