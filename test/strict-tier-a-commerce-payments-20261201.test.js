'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase } = require('../src/migrate');
const { withTransaction } = require('../src/db');
const { getCsrfToken } = require('../src/security');
const { createStoreApi, releaseCheckoutIntent, releaseExpiredCheckoutIntents } = require('../src/store-api');
const {
  createPaymentAdmin,
  reconcilePrepaidOrder
} = require('../src/payment-channels');
const { writeRecord } = require('../src/admin-configuration');
const { createCustomerAuthRouter } = require('../src/customer-auth');
const { createAccountSecurity } = require('../src/account-security');
const { createAdminAccess } = require('../src/staff-access');
const inventory = require('../src/inventory');
const finance = require('../src/finance-api');
const { appendAudit } = require('../src/audit');

function createSerializedPglitePool(t) {
  let db = null;
  let chain = Promise.resolve();
  function acquire() {
    const prev = chain;
    let release;
    chain = new Promise((r) => { release = r; });
    return prev.then(() => release);
  }
  return (async () => {
    db = await PGlite.create();
    t.after(async () => { await db.close(); });
    async function rawExec(sql, values) {
      const res = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
      return {
        ...res,
        rows: res?.rows || [],
        rowCount: res?.affectedRows ?? res?.rows?.length ?? 0
      };
    }
    const pool = {
      async query(sql, values) {
        const unlock = await acquire();
        try { return await rawExec(sql, values); } finally { unlock(); }
      },
      async connect() {
        const unlock = await acquire();
        let released = false;
        return {
          query: rawExec,
          release() {
            if (!released) {
              released = true;
              unlock();
            }
          }
        };
      }
    };
    await migrateDatabase(pool);
    return pool;
  })();
}

async function serveHttpsProxyApp(t, setupFn) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(rateLimit({ windowMs: 60_000, limit: 2000 }));
  app.use(express.json({
    verify: (req, _res, buf) => { req.rawBody = buf; }
  }));
  app.use(session({
    name: 'strict.tiera.sid',
    secret: randomBytes(48).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: true }
  }));
  app.get('/fixture/csrf', (req, res) => res.json({ csrfToken: getCsrfToken(req) }));
  await setupFn(app);
  app.use((err, _req, res, _next) => {
    const status = Number(err?.status) || 500;
    res.status(status).json({
      error: status < 500 ? String(err?.message || 'Request rejected') : 'Internal Server Error',
      ...(status < 500 && err?.code ? { code: String(err.code) } : {})
    });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function createHttpsClient(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(path, { method = 'GET', body, csrf, headers = {} } = {}) {
      const rawBody = body !== undefined ? JSON.stringify(body) : undefined;
      const res = await fetch(base + path, {
        method,
        redirect: 'manual',
        headers: {
          'X-Forwarded-Proto': 'https',
          ...(cookie ? { Cookie: cookie } : {}),
          ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(typeof csrf === 'string' ? { 'X-CSRF-Token': csrf } : {}),
          ...headers
        },
        body: rawBody
      });
      const setCookies = res.headers.getSetCookie?.() || [];
      const sid = setCookies.find((v) => v.startsWith('strict.tiera.sid='));
      if (sid) cookie = sid.split(';')[0];
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch {}
      return { status: res.status, data, headers: res.headers };
    }
  };
}

test('TA-001: releaseCheckoutIntent restores held loyalty once before expiry, never resurrects expired points, and keeps immutable ledger consistent', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0].id;
  const prod = (await pool.query(
    "INSERT INTO products(name, slug, category, active) VALUES('TA001 Mic', 'ta001-mic', 'audio', true) RETURNING id"
  )).rows[0];
  const variant = (await pool.query(
    "INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA001-SKU', 'Default', 200000, 10, true) RETURNING id",
    [prod.id]
  )).rows[0];
  await withTransaction(pool, (c) => inventory.initializeVariantStock(c, { variantId: variant.id, quantity: 10, actor: { username: 'seed' } }));

  async function seedIntentCase({ label, earnedPts, heldPts, expiresOffsetMs, extraFreshEarnPts = 0 }) {
    const cust = (await pool.query(
      "INSERT INTO customers(email, full_name, phone, active) VALUES($1, $2, '0901000111', true) RETURNING id",
      [`ta001-${label}@strict.example.invalid`, `Customer ${label}`]
    )).rows[0];
    const expIso = expiresOffsetMs === null ? null : new Date(Date.now() + expiresOffsetMs).toISOString();
    await pool.query(
      `INSERT INTO customer_loyalty(customer_id, points_balance, lifetime_earned, lifetime_spent, clawback_debt_points, tier, expires_at)
       VALUES($1, $2, $3, 0, 0, 'bronze', $4)`,
      [cust.id, earnedPts - heldPts, earnedPts, expIso]
    );
    await pool.query(
      `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key)
       VALUES($1, NULL, 'earn', $2, $2, 'Seed earn', $3)`,
      [cust.id, earnedPts, `seed-earn:${label}`]
    );
    // Reserve 2 units in checkout_stock_holds
    await pool.query('UPDATE warehouse_stock SET quantity = quantity - 2 WHERE warehouse_id = $1 AND variant_id = $2', [mainWh, variant.id]);
    await pool.query('UPDATE product_variants SET stock_quantity = stock_quantity - 2 WHERE id = $1', [variant.id]);
    const intent = (await pool.query(
      `INSERT INTO checkout_payment_intents(order_number, provider, provider_request_id, amount_vnd, status, expires_at, customer_id, held_loyalty_points, held_loyalty_expires_at)
       VALUES($1, 'momo', $1, 150000, 'pending_provider', now() + interval '15 minutes', $2, $3, $4)
       RETURNING id`,
      [`GR-TA001-${label.toUpperCase()}`, cust.id, heldPts, expIso]
    )).rows[0];
    await pool.query(
      'INSERT INTO checkout_stock_holds(intent_id, variant_id, warehouse_id, quantity) VALUES($1, $2, $3, 2)',
      [intent.id, variant.id, mainWh]
    );
    if (extraFreshEarnPts > 0) {
      // Simulate natural expiry of unheld balance followed by a fresh earn before the stale intent releases
      const unheld = earnedPts - heldPts;
      if (unheld > 0) {
        await pool.query(
          `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key)
           VALUES($1, NULL, 'expire', $2, 0, 'Prior expiry', $3)`,
          [cust.id, -unheld, `seed-prior-exp:${label}`]
        );
      }
      const futureIso = new Date(Date.now() + 365 * 86400 * 1000).toISOString();
      await pool.query(
        'UPDATE customer_loyalty SET points_balance = $2, lifetime_earned = lifetime_earned + $2, expires_at = $3 WHERE customer_id = $1',
        [cust.id, extraFreshEarnPts, futureIso]
      );
      await pool.query(
        `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key)
         VALUES($1, NULL, 'earn', $2, $2, 'Fresh earn', $3)`,
        [cust.id, extraFreshEarnPts, `seed-fresh-earn:${label}`]
      );
    }
    return { customerId: cust.id, intentId: intent.id };
  }

  async function readInvariantState(customerId, intentId) {
    const loy = (await pool.query(
      'SELECT points_balance AS "pointsBalance", expires_at AS "expiresAt" FROM customer_loyalty WHERE customer_id = $1',
      [customerId]
    )).rows[0];
    const ledgerSum = Number((await pool.query(
      'SELECT COALESCE(SUM(points), 0)::int AS s FROM customer_loyalty_ledger WHERE customer_id = $1',
      [customerId]
    )).rows[0].s);
    const intent = (await pool.query(
      'SELECT status FROM checkout_payment_intents WHERE id = $1',
      [intentId]
    )).rows[0];
    const unreleasedHolds = Number((await pool.query(
      'SELECT COUNT(*)::int AS n FROM checkout_stock_holds WHERE intent_id = $1 AND released_at IS NULL',
      [intentId]
    )).rows[0].n);
    const releaseMovements = Number((await pool.query(
      "SELECT COUNT(*)::int AS n FROM inventory_movements WHERE reference_id = $1 AND movement_type = 'sale_release'",
      [String(intentId)]
    )).rows[0].n);
    return { loy, ledgerSum, intentStatus: intent.status, unreleasedHolds, releaseMovements };
  }

  await t.test('future expiry restores held points once under concurrent and repeated release', async () => {
    const c = await seedIntentCase({ label: 'future', earnedPts: 1000, heldPts: 400, expiresOffsetMs: 7 * 86400 * 1000 });
    await Promise.all([
      releaseCheckoutIntent(pool, c.intentId, 'released'),
      releaseCheckoutIntent(pool, c.intentId, 'released')
    ]);
    await releaseCheckoutIntent(pool, c.intentId, 'released');
    const s = await readInvariantState(c.customerId, c.intentId);
    assert.equal(s.loy.pointsBalance, 1000);
    assert.equal(s.ledgerSum, 1000, 'Immutable ledger sum must equal restored points_balance');
    assert.equal(s.intentStatus, 'released');
    assert.equal(s.unreleasedHolds, 0);
    assert.equal(s.releaseMovements, 1);
  });

  await t.test('null expiry restores held points once and preserves null expires_at', async () => {
    const c = await seedIntentCase({ label: 'null', earnedPts: 800, heldPts: 350, expiresOffsetMs: null });
    await Promise.all([
      releaseCheckoutIntent(pool, c.intentId, 'ambiguous', { reason: 'gateway_timeout' }),
      releaseCheckoutIntent(pool, c.intentId, 'ambiguous', { reason: 'gateway_timeout' })
    ]);
    const s = await readInvariantState(c.customerId, c.intentId);
    assert.equal(s.loy.pointsBalance, 800);
    assert.equal(s.loy.expiresAt, null);
    assert.equal(s.ledgerSum, 800);
    assert.equal(s.intentStatus, 'ambiguous');
    assert.equal(s.unreleasedHolds, 0);
    assert.equal(s.releaseMovements, 1);
  });

  await t.test('past expiry never resurrects expired points and records exact expire ledger entries', async () => {
    const c = await seedIntentCase({ label: 'past', earnedPts: 1000, heldPts: 400, expiresOffsetMs: -3600 * 1000 });
    await Promise.all([
      releaseCheckoutIntent(pool, c.intentId, 'expired'),
      releaseCheckoutIntent(pool, c.intentId, 'expired')
    ]);
    await releaseCheckoutIntent(pool, c.intentId, 'expired');
    const s = await readInvariantState(c.customerId, c.intentId);
    assert.equal(s.loy.pointsBalance, 0, 'Expired loyalty points must never resurrect');
    assert.equal(s.loy.expiresAt, null);
    assert.equal(s.ledgerSum, 0, 'Ledger sum must agree with 0 balance after held expiry');
    assert.equal(s.intentStatus, 'expired');
    assert.equal(s.unreleasedHolds, 0);
    assert.equal(s.releaseMovements, 1);
  });

  await t.test('past held expiry preserves newly earned unexpired points while expiring only stale hold', async () => {
    const c = await seedIntentCase({ label: 'past-fresh', earnedPts: 1000, heldPts: 400, expiresOffsetMs: -3600 * 1000, extraFreshEarnPts: 250 });
    await releaseCheckoutIntent(pool, c.intentId, 'expired');
    await releaseCheckoutIntent(pool, c.intentId, 'expired');
    const s = await readInvariantState(c.customerId, c.intentId);
    assert.equal(s.loy.pointsBalance, 250);
    assert.equal(s.ledgerSum, 250, 'Ledger sum must match live unexpired balance');
  });

  // Final stock check across all 4 released holds (started at 10, 4*2 held & 4*2 released => 10)
  const stockAfter = (await pool.query(
    `SELECT v.stock_quantity AS vq,
            (SELECT SUM(quantity)::int FROM warehouse_stock WHERE variant_id = v.id) AS wq
       FROM product_variants v WHERE v.id = $1`,
    [variant.id]
  )).rows[0];
  assert.deepEqual(stockAfter, { vq: 10, wq: 10 });
});

test('TA-002: releaseCheckoutIntent savepoint falls back only on 42703 undefined_column and rolls back all changes on non-42703 SQL errors', { timeout: 60_000 }, async (t) => {
  await t.test('non-42703 SQL error rolls back savepoint and aborts transaction without partial mutations', async (sub) => {
    const pool = await createSerializedPglitePool(sub);
    const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0].id;
    const prod = (await pool.query("INSERT INTO products(name, slug, category, active) VALUES('TA002 P', 'ta002-p', 'audio', true) RETURNING id")).rows[0];
    const variant = (await pool.query("INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA002-SKU', 'V', 100000, 3, true) RETURNING id", [prod.id])).rows[0];
    await pool.query('INSERT INTO warehouse_stock(warehouse_id, variant_id, quantity) VALUES($1, $2, 3)', [mainWh, variant.id]);
    const intent = (await pool.query(
      `INSERT INTO checkout_payment_intents(order_number, provider, provider_request_id, amount_vnd, status, expires_at)
       VALUES('GR-TA002-ERR', 'momo', 'GR-TA002-ERR', 100000, 'pending_provider', now() + interval '10 minutes') RETURNING id`
    )).rows[0];
    await pool.query('INSERT INTO checkout_stock_holds(intent_id, variant_id, warehouse_id, quantity) VALUES($1, $2, $3, 1)', [intent.id, variant.id, mainWh]);

    // Wrap pool to precede releaseCheckoutIntentOnClient with an uncommitted write in the same transaction
    // and trigger a real PostgreSQL division-by-zero (22012 != 42703) on the held_loyalty_points SELECT.
    const { withTransaction: runTx } = require('../src/db');
    await assert.rejects(
      () => runTx(pool, async (client) => {
        await client.query("INSERT INTO store_settings(setting_key, setting_value) VALUES('ta002_marker', '\"dirty\"'::jsonb)");
        const proxyClient = {
          release: client.release?.bind(client),
          async query(sql, values) {
            if (String(sql).includes('held_loyalty_points') && String(sql).includes('FROM checkout_payment_intents')) {
              return client.query('SELECT 1 / 0');
            }
            return client.query(sql, values);
          }
        };
        // Invoke releaseCheckoutIntent through a single-client pool shim sharing this transaction
        await releaseCheckoutIntent({
          query: proxyClient.query,
          async connect() {
            return {
              async query(s, v) {
                if (/^\s*(?:BEGIN|COMMIT|ROLLBACK)\s*$/i.test(s)) return { rows: [], rowCount: 0 };
                return proxyClient.query(s, v);
              },
              release() {}
            };
          }
        }, intent.id, 'released');
      }),
      (err) => err.code === '22012'
    );

    const marker = await pool.query("SELECT 1 FROM store_settings WHERE setting_key = 'ta002_marker'");
    assert.equal(marker.rows.length, 0, 'Prior write in outer transaction must roll back on non-42703 failure');
    const afterIntent = (await pool.query('SELECT status FROM checkout_payment_intents WHERE id = $1', [intent.id])).rows[0];
    assert.equal(afterIntent.status, 'pending_provider');
    const afterHold = (await pool.query('SELECT released_at FROM checkout_stock_holds WHERE intent_id = $1', [intent.id])).rows[0];
    assert.equal(afterHold.released_at, null);
    const afterStock = (await pool.query('SELECT stock_quantity FROM product_variants WHERE id = $1', [variant.id])).rows[0];
    assert.equal(afterStock.stock_quantity, 3);
  });

  await t.test('42703 undefined_column on legacy schema without held_loyalty columns falls back via savepoint and releases stock cleanly', async (sub) => {
    const pool = await createSerializedPglitePool(sub);
    const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0].id;
    const prod = (await pool.query("INSERT INTO products(name, slug, category, active) VALUES('TA002 Legacy', 'ta002-leg', 'audio', true) RETURNING id")).rows[0];
    const variant = (await pool.query("INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA002-LEG', 'V', 100000, 4, true) RETURNING id", [prod.id])).rows[0];
    await pool.query('INSERT INTO warehouse_stock(warehouse_id, variant_id, quantity) VALUES($1, $2, 4)', [mainWh, variant.id]);

    // Simulate legacy schema before held_loyalty_points / held_loyalty_expires_at columns existed
    await pool.query('ALTER TABLE checkout_payment_intents DROP COLUMN held_loyalty_points, DROP COLUMN held_loyalty_expires_at');
    const intent = (await pool.query(
      `INSERT INTO checkout_payment_intents(order_number, provider, provider_request_id, amount_vnd, status, expires_at)
       VALUES('GR-TA002-LEG', 'momo', 'GR-TA002-LEG', 100000, 'pending_provider', now() - interval '1 minute') RETURNING id`
    )).rows[0];
    await pool.query('INSERT INTO checkout_stock_holds(intent_id, variant_id, warehouse_id, quantity) VALUES($1, $2, $3, 2)', [intent.id, variant.id, mainWh]);

    await releaseExpiredCheckoutIntents(pool);

    const afterIntent = (await pool.query('SELECT status FROM checkout_payment_intents WHERE id = $1', [intent.id])).rows[0];
    assert.equal(afterIntent.status, 'expired');
    const afterStock = (await pool.query('SELECT stock_quantity FROM product_variants WHERE id = $1', [variant.id])).rows[0];
    assert.equal(afterStock.stock_quantity, 6);
  });
});

test('TA-003 & TA-004: Manual owner reconciliation and authenticated bank webhook enforce strict order-state and amount invariants with zero stray DB writes', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const ownerPassword = 'Owner-Strict-Password-2026!';
  const ownerHash = bcrypt.hashSync(ownerPassword, 4);
  const webhookSecret = 'strict-bank-webhook-secret-20261201';
  const config = {
    NODE_ENV: 'test',
    SESSION_SECRET: randomBytes(48).toString('hex'),
    ADMIN_USERNAME: 'strict_owner',
    ADMIN_PASSWORD_HASH: ownerHash,
    PUBLIC_BASE_URL: 'https://gaeru.com'
  };
  const accountSecurity = createAccountSecurity(pool, config, null);
  config.accountSecurity = accountSecurity;
  await withTransaction(pool, async (c) => {
    await writeRecord(c, config, 'payment_bank_transfer', {
      bankName: 'Vietcombank',
      accountNumber: '0123456789',
      accountHolder: 'HO KINH DOANH GAERU',
      branch: 'Ha Noi',
      transferSyntax: 'GAERU {MA_DON}',
      webhookSecret,
      enabled: true
    }, 0, { username: 'strict_owner', role: 'owner', source: 'bootstrap' });
    await c.query(
      "INSERT INTO payment_channel_connections(channel_id, config_version, enabled, verified_at, updated_at) VALUES('bank_transfer', 1, true, now(), now())"
    );
  });

  const prod = (await pool.query("INSERT INTO products(name, slug, category, active) VALUES('TA003 P', 'ta003-p', 'audio', true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA003-SKU', 'V', 300000, 20, true) RETURNING id", [prod.id])).rows[0];
  await withTransaction(pool, (c) => inventory.initializeVariantStock(c, { variantId: variant.id, quantity: 20, actor: { username: 'seed' } }));

  async function seedBankOrder(orderNumber, { status = 'pending', totalVnd = 300000, returned = false } = {}) {
    return (await pool.query(
      `INSERT INTO orders(order_number, customer_name, email, phone, address, city,
         payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, return_completed_at)
       VALUES($1, 'Buyer', 'buyer@strict.example.invalid', '0912345678', '1 Street', 'Hà Nội',
         'bank_transfer', 'pending', $2, $3, 0, $3, $4)
       RETURNING *`,
      [orderNumber, status, totalVnd, returned ? new Date().toISOString() : null]
    )).rows[0];
  }

  const canceledOrder = await seedBankOrder('GR-20261201-CANC', { status: 'cancelled', totalVnd: 300000 });
  const returnedOrder = await seedBankOrder('GR-20261201-RETD', { status: 'completed', totalVnd: 300000, returned: true });
  const zeroTotalOrder = await seedBankOrder('GR-20261201-ZERO', { status: 'pending', totalVnd: 0 });
  const validManualOrder = await seedBankOrder('GR-20261201-MANOK', { status: 'pending', totalVnd: 300000 });

  const base = await serveHttpsProxyApp(t, async (app) => {
    app.post('/fixture/owner-login', async (req, res) => {
      req.session.admin = {
        source: 'bootstrap',
        username: config.ADMIN_USERNAME,
        credentialVersion: require('../src/staff-access').bootstrapCredentialVersion(config)
      };
      await accountSecurity.stamp(req, 'owner');
      res.json({ csrfToken: getCsrfToken(req) });
    });
    app.use('/api/gaeru_ceo', createAdminAccess(pool, config), createPaymentAdmin(pool, config, finance));
    app.use('/api', createStoreApi(pool, {
      ordersEnabled: true,
      inventory,
      finance,
      audit: appendAudit,
      config,
      getPaymentChannels: () => require('../src/payment-channels').getCheckoutPaymentChannels(pool, config)
    }));
  });

  async function dbSnapshot() {
    const out = {};
    for (const tbl of ['orders', 'payment_attempts', 'sales_receipts', 'order_stock_allocations', 'product_variants', 'warehouse_stock', 'order_email_outbox']) {
      out[tbl] = (await pool.query(`SELECT to_jsonb(t) AS r FROM ${tbl} t ORDER BY 1`)).rows;
    }
    return out;
  }

  const ownerClient = createHttpsClient(base);
  const { csrfToken } = (await ownerClient.request('/fixture/owner-login', { method: 'POST' })).data;

  await t.test('TA-003: owner manual reconciliation rejects canceled, returned, zero-total, and wrong-amount orders without mutating DB', async () => {
    const before = await dbSnapshot();

    const rCanc = await ownerClient.request('/api/gaeru_ceo/owner/payments/reconcile', {
      method: 'POST',
      csrf: csrfToken,
      body: { provider: 'bank_transfer', orderNumber: canceledOrder.order_number, amountVnd: 300000, password: ownerPassword }
    });
    assert.equal(rCanc.status, 409);
    assert.match(rCanc.data.error, /đã hủy hoặc đã hoàn trả/);

    const rRet = await ownerClient.request('/api/gaeru_ceo/owner/payments/reconcile', {
      method: 'POST',
      csrf: csrfToken,
      body: { provider: 'bank_transfer', orderNumber: returnedOrder.order_number, amountVnd: 300000, password: ownerPassword }
    });
    assert.equal(rRet.status, 409);
    assert.match(rRet.data.error, /đã hủy hoặc đã hoàn trả/);

    const rZero = await ownerClient.request('/api/gaeru_ceo/owner/payments/reconcile', {
      method: 'POST',
      csrf: csrfToken,
      body: { provider: 'bank_transfer', orderNumber: zeroTotalOrder.order_number, amountVnd: 1000, password: ownerPassword }
    });
    assert.equal(rZero.status, 409);
    assert.match(rZero.data.error, /Số tiền giao dịch không khớp/);

    // Direct call with zero totalVnd also returns code 04 without creating payment_attempts
    const directZero = await withTransaction(pool, (c) => reconcilePrepaidOrder(c, {
      provider: 'bank_transfer',
      orderNumber: zeroTotalOrder.order_number,
      amountVnd: 0,
      finance,
      actor: { username: 'strict_owner', role: 'owner', source: 'bootstrap' }
    }));
    assert.equal(directZero.code, '04');
    assert.equal(directZero.matched, false);

    const rWrongAmt = await ownerClient.request('/api/gaeru_ceo/owner/payments/reconcile', {
      method: 'POST',
      csrf: csrfToken,
      body: { provider: 'bank_transfer', orderNumber: validManualOrder.order_number, amountVnd: 299999, password: ownerPassword }
    });
    assert.equal(rWrongAmt.status, 409);

    assert.deepEqual(await dbSnapshot(), before, 'Rejected manual reconciliations must leave zero DB side effects');

    // Positive control: valid pending order reconciles cleanly
    const rOk = await ownerClient.request('/api/gaeru_ceo/owner/payments/reconcile', {
      method: 'POST',
      csrf: csrfToken,
      body: { provider: 'bank_transfer', orderNumber: validManualOrder.order_number, amountVnd: 300000, password: ownerPassword }
    });
    assert.equal(rOk.status, 200);
    assert.equal(rOk.data.paymentStatus, 'paid');
  });

  await t.test('TA-004: authenticated bank webhook rejects empty/invalid single txns, settles only valid items in mixed batches, and prevents duplicate writes', async () => {
    const orderInvalidAmt = await seedBankOrder('GR-20261201-WBAD', { status: 'pending', totalVnd: 450000 });
    const orderMismatchAmt = await seedBankOrder('GR-20261201-WMIS', { status: 'pending', totalVnd: 450000 });
    const orderValid = await seedBankOrder('GR-20261201-WOK1', { status: 'pending', totalVnd: 450000 });

    async function postSignedWebhook(payload) {
      const raw = JSON.stringify(payload);
      const sig = createHmac('sha256', webhookSecret).update(raw).digest('hex');
      const res = await fetch(`${base}/api/payments/bank_transfer/webhook`, {
        method: 'POST',
        headers: {
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${webhookSecret}`,
          'X-Signature': sig
        },
        body: raw
      });
      return { status: res.status, data: await res.json() };
    }

    const snapBeforeInvalid = await dbSnapshot();

    // 1. Missing transactions (empty data array) -> line 314
    const rEmpty = await postSignedWebhook({ data: [] });
    assert.equal(rEmpty.status, 400);
    assert.match(rEmpty.data.reason, /No bank transaction found/);

    // 2. Single invalid transaction amount (<= 0, NaN, > 2B) -> lines 339-341
    for (const badAmt of [0, -1000, 2_500_000_000, 'not-a-number']) {
      const rBad = await postSignedWebhook({
        data: [{ id: 'TX-BAD', description: `GAERU ${orderInvalidAmt.order_number}`, amount: badAmt }]
      });
      assert.equal(rBad.status, 400);
      assert.equal(rBad.data.reason, 'Invalid transaction amount');
    }

    // 3. Single valid integer format but wrong order total -> 0 payment_attempts created!
    const rMis = await postSignedWebhook({
      data: [{ id: 'TX-MIS-1', description: `GAERU ${orderMismatchAmt.order_number}`, amount: 100000 }]
    });
    assert.equal(rMis.status, 200);
    assert.equal(rMis.data.matchedCount, 0);
    assert.equal(rMis.data.code, '04');
    assert.deepEqual(await dbSnapshot(), snapBeforeInvalid, 'Invalid/mismatched bank webhooks must write zero rows');

    // 4. Multi-transaction mixture: invalid amount (0) + outbound transfer + mismatched amount + 1 exact valid item
    const mixedPayload = {
      data: [
        { id: 'TX-MIX-ZERO', description: `GAERU ${orderInvalidAmt.order_number}`, amount: 0 },
        { id: 'TX-MIX-OUT', description: `GAERU ${orderInvalidAmt.order_number}`, amount: 450000, transferType: 'out' },
        { id: 'TX-MIX-WRONG', description: `GAERU ${orderMismatchAmt.order_number}`, amount: 123456 },
        { id: 'TX-MIX-VALID', description: `Thanh toan GAERU ${orderValid.order_number}`, amount: 450000 }
      ]
    };
    const rMix = await postSignedWebhook(mixedPayload);
    assert.equal(rMix.status, 200);
    assert.equal(rMix.data.matchedCount, 1);
    assert.equal(rMix.data.code, '00');

    const states = (await pool.query(
      'SELECT order_number, status, payment_status FROM orders WHERE order_number = ANY($1::text[]) ORDER BY order_number',
      [[orderInvalidAmt.order_number, orderMismatchAmt.order_number, orderValid.order_number]]
    )).rows;
    assert.deepEqual(states, [
      { order_number: orderInvalidAmt.order_number, status: 'pending', payment_status: 'pending' },
      { order_number: orderMismatchAmt.order_number, status: 'pending', payment_status: 'pending' },
      { order_number: orderValid.order_number, status: 'processing', payment_status: 'paid' }
    ]);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM payment_attempts WHERE order_id = ANY($1::uuid[])', [[orderInvalidAmt.id, orderMismatchAmt.id]])).rows[0].n, 0);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM sales_receipts WHERE order_id = $1', [orderValid.id])).rows[0].n, 1);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action = 'payment.bank_transfer.callback'", [orderValid.id])).rows[0].n, 1);

    // 5. Duplicate replay of the exact same mixed batch -> zero duplicate receipts, emails, or audits
    const rDup = await postSignedWebhook(mixedPayload);
    assert.equal(rDup.status, 200);
    assert.equal(rDup.data.code, '02');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM sales_receipts WHERE order_id = $1', [orderValid.id])).rows[0].n, 1);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action = 'payment.bank_transfer.callback'", [orderValid.id])).rows[0].n, 1);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM order_email_outbox WHERE order_id = $1 AND kind = 'payment_confirmed'", [orderValid.id])).rows[0].n, 1);
  });
});

test('TA-005: customer-auth registration 23505 race, SMTP failures, non-enumerating reset, inactive lock transitions, and verification token race', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  let smtpMode = 'ok';
  const sentEmails = [];
  const mailer = {
    async sendMail(msg) {
      if (smtpMode === 'throw') throw Object.assign(new Error('Synthetic SMTP transient failure'), { code: 'ETIMEDOUT' });
      if (smtpMode === 'reject') throw Object.assign(new Error('550 5.1.1 User unknown: recipient address rejected'), { responseCode: 550 });
      sentEmails.push(msg);
      return { messageId: 'ok' };
    }
  };
  const smtpConfig = { from: 'noreply@gaeru.com', replyTo: 'business@gaeru.com', publicBaseUrl: 'https://gaeru.com' };
  const config = { SESSION_SECRET: randomBytes(48).toString('hex'), NODE_ENV: 'test' };
  const accountSecurity = createAccountSecurity(pool, config, mailer);

  const base = await serveHttpsProxyApp(t, async (app) => {
    app.use('/api/customer-auth', createCustomerAuthRouter(pool, { isTest: true, mailer, smtpConfig, accountSecurity }));
    app.use('/api/customer-auth-nosmtp', createCustomerAuthRouter(pool, { isTest: true, mailer: null, smtpConfig: null, accountSecurity }));
  });

  await t.test('concurrent duplicate registration yields one 201 and one 409 with a single customer row', async () => {
    const c1 = createHttpsClient(base);
    const c2 = createHttpsClient(base);
    const csrf1 = (await c1.request('/fixture/csrf')).data.csrfToken;
    const csrf2 = (await c2.request('/fixture/csrf')).data.csrfToken;
    const regBody = { fullName: 'Concurrent User', email: 'race@gaeru.com', phone: '0912345678', password: 'Strong-Password-123!' };
    const [r1, r2] = await Promise.all([
      c1.request('/api/customer-auth/register', { method: 'POST', csrf: csrf1, body: regBody }),
      c2.request('/api/customer-auth/register', { method: 'POST', csrf: csrf2, body: regBody })
    ]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 409]);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM customers WHERE email = 'race@gaeru.com'")).rows[0].n, 1);
  });

  await t.test('registration permanent recipient rejection records reg_email_failed_at while transient SMTP outage and no-SMTP do not', async () => {
    smtpMode = 'reject';
    const cWarn = createHttpsClient(base);
    const csrfW = (await cWarn.request('/fixture/csrf')).data.csrfToken;
    const rWarn = await cWarn.request('/api/customer-auth/register', {
      method: 'POST',
      csrf: csrfW,
      body: { fullName: 'Warn User', email: 'warn@gaeru.com', phone: '0912345679', password: 'Strong-Password-123!' }
    });
    assert.equal(rWarn.status, 200);
    assert.equal(rWarn.data.customer.regEmailWarning, true);
    const warnRow = (await pool.query("SELECT reg_email_failed_at FROM customers WHERE email = 'warn@gaeru.com'")).rows[0];
    assert.ok(warnRow.reg_email_failed_at);

    smtpMode = 'throw';
    const cTransient = createHttpsClient(base);
    const csrfT = (await cTransient.request('/fixture/csrf')).data.csrfToken;
    const rTransient = await cTransient.request('/api/customer-auth/register', {
      method: 'POST',
      csrf: csrfT,
      body: { fullName: 'Transient User', email: 'transient@gaeru.com', phone: '0912345681', password: 'Strong-Password-123!' }
    });
    smtpMode = 'ok';
    assert.equal(rTransient.status, 200);
    assert.equal(rTransient.data.customer.regEmailWarning, undefined);
    const transientRow = (await pool.query("SELECT reg_email_failed_at FROM customers WHERE email = 'transient@gaeru.com'")).rows[0];
    assert.equal(transientRow.reg_email_failed_at, null);

    const cNoSmtp = createHttpsClient(base);
    const csrfN = (await cNoSmtp.request('/fixture/csrf')).data.csrfToken;
    const rNoSmtp = await cNoSmtp.request('/api/customer-auth-nosmtp/register', {
      method: 'POST',
      csrf: csrfN,
      body: { fullName: 'NoSmtp User', email: 'nosmtp@gaeru.com', phone: '0912345680', password: 'Strong-Password-123!' }
    });
    assert.equal(rNoSmtp.status, 200);
    assert.equal(rNoSmtp.data.customer.regEmailWarning, undefined);
  });

  await t.test('inactive/locked customer login reasons deny authentication without session elevation', async () => {
    const pwHash = bcrypt.hashSync('Strong-Password-123!', 4);
    for (const [idx, lockReason] of ['invalid_phone_timeout', 'spam_email', 'reg_email_failed_timeout', null].entries()) {
      const email = `locked-${idx}@gaeru.com`;
      await pool.query(
        'INSERT INTO customers(email, full_name, phone, password_hash, active, lock_reason) VALUES($1, $2, $3, $4, false, $5)',
        [email, 'Locked', `091100011${idx}`, pwHash, lockReason]
      );
      const cli = createHttpsClient(base);
      const csrf = (await cli.request('/fixture/csrf')).data.csrfToken;
      const r = await cli.request('/api/customer-auth/login', {
        method: 'POST',
        csrf,
        body: { identifier: email, password: 'Strong-Password-123!' }
      });
      assert.equal(r.status, 403);
      const me = await cli.request('/api/customer-auth/me');
      assert.equal(me.data.authenticated, false);
    }
  });

  await t.test('password reset handles no-SMTP 503, non-enumerating mismatch, and rolls back token when sendMail throws', async () => {
    const cli = createHttpsClient(base);
    const csrf = (await cli.request('/fixture/csrf')).data.csrfToken;

    const r503 = await cli.request('/api/customer-auth-nosmtp/password-reset/request', {
      method: 'POST',
      csrf,
      body: { email: 'race@gaeru.com', phone: '0912345678' }
    });
    assert.equal(r503.status, 503);

    // Mismatched phone vs unknown email return identical non-enumerating 200 with 0 tokens
    const beforeMailCount = sentEmails.length;
    const rMismatch = await cli.request('/api/customer-auth/password-reset/request', {
      method: 'POST',
      csrf,
      body: { email: 'race@gaeru.com', phone: '0988888888' }
    });
    const rUnknown = await cli.request('/api/customer-auth/password-reset/request', {
      method: 'POST',
      csrf,
      body: { email: 'nobody@gaeru.com', phone: '0988888888' }
    });
    assert.equal(rMismatch.status, 200);
    assert.deepEqual(rMismatch.data, rUnknown.data);
    assert.equal(sentEmails.length, beforeMailCount);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM customer_password_reset_tokens')).rows[0].n, 0);

    // SMTP failure cleans up the inserted reset token
    smtpMode = 'throw';
    const rFail = await cli.request('/api/customer-auth/password-reset/request', {
      method: 'POST',
      csrf,
      body: { email: 'race@gaeru.com', phone: '0912345678' }
    });
    smtpMode = 'ok';
    assert.equal(rFail.status, 500);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM customer_password_reset_tokens')).rows[0].n, 0);
  });

  await t.test('email verification handles no-SMTP 503, inactive transition 401, concurrent token race, and already-verified idempotency', async () => {
    const cli = createHttpsClient(base);
    let csrf = (await cli.request('/fixture/csrf')).data.csrfToken;
    const reg = await cli.request('/api/customer-auth/register', {
      method: 'POST',
      csrf,
      body: { fullName: 'Verify User', email: 'verify-race@gaeru.com', phone: '0912345689', password: 'Strong-Password-123!' }
    });
    assert.equal(reg.status, 200);
    csrf = reg.data.csrfToken;
    const custId = reg.data.customer.id;

    // 1. No-SMTP returns 503
    const rNoSmtp = await cli.request('/api/customer-auth-nosmtp/email-verification/request', { method: 'POST', csrf });
    assert.equal(rNoSmtp.status, 503);

    // 2. Request verification email, extract one-time token, and race two concurrent completions
    sentEmails.length = 0;
    const rReq = await cli.request('/api/customer-auth/email-verification/request', { method: 'POST', csrf });
    assert.equal(rReq.status, 200);
    assert.equal(sentEmails.length, 1);
    const verifyToken = new URL(sentEmails[0].text.match(/https:\/\/[^\s]+/)[0]).searchParams.get('verify');
    assert.ok(verifyToken);

    const [cA, cB] = await Promise.all([
      cli.request('/api/customer-auth/email-verification/complete', { method: 'POST', csrf, body: { token: verifyToken } }),
      cli.request('/api/customer-auth/email-verification/complete', { method: 'POST', csrf, body: { token: verifyToken } })
    ]);
    assert.deepEqual([cA.status, cB.status].sort((a, b) => a - b), [200, 400]);

    // 3. Already verified -> 200 verified:true, 0 new tokens or emails
    sentEmails.length = 0;
    const rAlready = await cli.request('/api/customer-auth/email-verification/request', { method: 'POST', csrf });
    assert.equal(rAlready.status, 200);
    assert.equal(rAlready.data.verified, true);
    assert.equal(sentEmails.length, 0);

    // 4. Deactivating account mid-session causes /email-verification/request to revoke session with 401
    await pool.query('DELETE FROM security_rate_limits');
    await pool.query('UPDATE customers SET active = false WHERE id = $1', [custId]);
    const rInact = await cli.request('/api/customer-auth/email-verification/request', {
      method: 'POST',
      csrf,
      headers: { 'X-Forwarded-For': '203.0.113.77' }
    });
    assert.equal(rInact.status, 401);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM customer_email_verification_tokens WHERE customer_id = $1 AND used_at IS NULL', [custId])).rows[0].n, 0);
  });
});
