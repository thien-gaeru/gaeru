const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const bcrypt = require('bcryptjs');

const { createPglitePool } = require('./helpers/pglite-pool');
const { setupRouter } = require('../src/checkout-account');
const { createCustomerAuthRouter } = require('../src/customer-auth');
const { createAccountSecurity } = require('../src/account-security');
const { afterSalesRouter, checkReturnEligibility } = require('../src/order-after-sales');
const { spxAdapter, parseCarrierEventTime } = require('../src/shipping-adapters');
const {
  createShippingManagement,
  syncShipmentTracking,
  handleCarrierWebhook,
  signGuestTrackingToken
} = require('../src/shipping-management');
const { createTrackingApi } = require('../src/tracking-api');
const { seal } = require('../src/totp');
const { cacheEvents } = require('../src/cache');

const ROOT = path.resolve(__dirname, '..');

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function assertCanonicalLockOrder(trace, label, { expectCustomerLock = true, tokenTablePattern = null } = {}) {
  const secLockIdx = trace.findIndex((s) => /SELECT account_key FROM account_security WHERE account_key\s*=\s*\$1\s+FOR UPDATE/i.test(s));
  assert.ok(secLockIdx >= 0, `${label}: expected account_security FOR UPDATE in SQL trace`);
  if (expectCustomerLock) {
    const custLockIdx = trace.findIndex((s) => /FROM customers WHERE id\s*=\s*\$1\s+FOR UPDATE/i.test(s));
    assert.ok(custLockIdx > secLockIdx, `${label}: expected customers FOR UPDATE (${custLockIdx}) AFTER account_security FOR UPDATE (${secLockIdx})`);
    if (tokenTablePattern) {
      const tokenLockIdx = trace.findIndex((s) => tokenTablePattern.test(s) && /FOR UPDATE/i.test(s));
      assert.ok(tokenLockIdx > custLockIdx, `${label}: expected token/challenge FOR UPDATE (${tokenLockIdx}) AFTER customers FOR UPDATE (${custLockIdx})`);
    }
  } else if (tokenTablePattern) {
    const tokenLockIdx = trace.findIndex((s) => tokenTablePattern.test(s) && /FOR UPDATE/i.test(s));
    assert.ok(tokenLockIdx > secLockIdx, `${label}: expected token/challenge FOR UPDATE (${tokenLockIdx}) AFTER account_security FOR UPDATE (${secLockIdx})`);
  }
}

function makeTracedPool(pool, trace) {
  return {
    query: (sql, params) => {
      trace.push(String(sql));
      return pool.query(sql, params);
    },
    connect: async () => {
      const c = await pool.connect();
      return {
        query: (sql, params) => {
          trace.push(String(sql));
          return c.query(sql, params);
        },
        release: () => c.release()
      };
    }
  };
}

test('ACC-02: account-setup, password-reset/complete, email-verification/complete, and login/complete enforce canonical account_security -> customers -> token/challenge lock order', async (t) => {
  const pool = await createPglitePool({ t });
  const trace = [];
  const tracedPool = makeTracedPool(pool, trace);
  const csrfToken = 'acc02-csrf-token-value-123456';
  const sessionStore = { current: { csrfToken } };

  const config = {
    NODE_ENV: 'test',
    ADMIN_USERNAME: 'owner',
    ADMIN_PASSWORD_HASH: await bcrypt.hash('OwnerPass123!', 4),
    SESSION_SECRET: 'acc02-session-secret-0123456789abcdef0123456789'
  };
  const accountSecurity = createAccountSecurity(tracedPool, config, null);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = sessionStore.current;
    req.session.regenerate = (cb) => cb();
    req.session.save = (cb) => cb();
    next();
  });
  app.use('/api/customer-auth', setupRouter(tracedPool, config));
  app.use('/api/customer-auth', createCustomerAuthRouter(tracedPool, { accountSecurity, isTest: true, config }));
  app.use('/api/account-security', accountSecurity.router);

  const server = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken };

  const invalidatedTags = [];
  const onInv = (payload) => invalidatedTags.push(...(payload?.tags || []));
  cacheEvents.on('invalidated', onInv);
  t.after(() => cacheEvents.off('invalidated', onInv));

  // 1. POST /account-setup: canonical lock order + cache invalidation + consumes both setup & reset tokens
  const pendingHash = await bcrypt.hash('TempPass!123', 4);
  const custSetup = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, password_hash, checkout_pending, active)
     VALUES ('Setup User', 'setup-acc02@example.invalid', '0901234001', $1, true, true)
     RETURNING id`,
    [pendingHash]
  )).rows[0];
  const setupRawToken = crypto.randomBytes(32).toString('hex');
  const resetRawTokenSame = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO customer_account_setup_tokens (customer_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`,
    [custSetup.id, sha256Hex(setupRawToken)]
  );
  await pool.query(
    `INSERT INTO customer_password_reset_tokens (customer_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`,
    [custSetup.id, sha256Hex(resetRawTokenSame)]
  );

  // Unknown token must fail cleanly without creating orphan account_security row
  trace.length = 0;
  const missingSetupRes = await fetch(`${baseUrl}/api/customer-auth/account-setup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: 'f'.repeat(64), password: 'NewPassword123!' })
  });
  assert.equal(missingSetupRes.status, 400);
  const secCountBefore = Number((await pool.query('SELECT count(*)::int AS c FROM account_security')).rows[0].c);
  assert.equal(secCountBefore, 0, 'Invalid setup token must never create orphan account_security row');

  trace.length = 0;
  invalidatedTags.length = 0;
  const setupRes = await fetch(`${baseUrl}/api/customer-auth/account-setup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: setupRawToken, password: 'SetupPassword123!' })
  });
  assert.equal(setupRes.status, 200);
  assertCanonicalLockOrder(trace, 'POST /account-setup', {
    expectCustomerLock: true,
    tokenTablePattern: /customer_account_setup_tokens/i
  });
  assert.ok(invalidatedTags.includes('account-security'), 'POST /account-setup must invalidate account-security cache');

  // Replay of same setup token AND previously issued reset token must both fail (already consumed)
  const setupReplay = await fetch(`${baseUrl}/api/customer-auth/account-setup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: setupRawToken, password: 'AnotherPassword123!' })
  });
  assert.equal(setupReplay.status, 400);
  const resetAfterSetup = await fetch(`${baseUrl}/api/customer-auth/password-reset/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: resetRawTokenSame, password: 'AnotherPassword123!' })
  });
  assert.equal(resetAfterSetup.status, 400);

  // 2. POST /password-reset/complete: canonical lock order + revokes setup tokens & bumps security version
  const custReset = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, password_hash, checkout_pending, active)
     VALUES ('Reset User', 'reset-acc02@example.invalid', '0901234002', $1, true, true)
     RETURNING id`,
    [pendingHash]
  )).rows[0];
  const resetToken2 = crypto.randomBytes(32).toString('hex');
  const setupToken2 = crypto.randomBytes(32).toString('hex');
  const { buildCustomerResetFingerprint } = require('../src/customer-auth');
  const resetFp2 = buildCustomerResetFingerprint({ email: 'reset-acc02@example.invalid', phone: '0901234002', password_hash: pendingHash });
  await pool.query(
    `INSERT INTO customer_password_reset_tokens (customer_id, token_hash, expires_at, issued_email, security_version, credential_fingerprint)
     VALUES ($1, $2, now() + interval '1 hour', $3, 1, $4)`,
    [custReset.id, sha256Hex(resetToken2), 'reset-acc02@example.invalid', resetFp2]
  );
  await pool.query(
    `INSERT INTO customer_account_setup_tokens (customer_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`,
    [custReset.id, sha256Hex(setupToken2)]
  );

  trace.length = 0;
  invalidatedTags.length = 0;
  const resetRes = await fetch(`${baseUrl}/api/customer-auth/password-reset/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: resetToken2, password: 'ResetPassword123!' })
  });
  assert.equal(resetRes.status, 200);
  assertCanonicalLockOrder(trace, 'POST /password-reset/complete', {
    expectCustomerLock: true,
    tokenTablePattern: /customer_password_reset_tokens/i
  });
  assert.ok(invalidatedTags.includes('account-security'));
  const secReset = (await pool.query('SELECT version FROM account_security WHERE account_key = $1', ['customer:' + custReset.id])).rows[0];
  assert.equal(Number(secReset.version), 2);
  const setup2Used = (await pool.query('SELECT used_at FROM customer_account_setup_tokens WHERE customer_id = $1', [custReset.id])).rows[0];
  assert.ok(setup2Used.used_at, 'password-reset/complete must revoke pending setup tokens');

  // Locked account cannot complete password reset and must not record success audit
  const custLocked = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, password_hash, active, lock_reason)
     VALUES ('Locked User', 'locked-acc02@example.invalid', '0901234003', $1, false, 'admin_locked')
     RETURNING id`,
    [pendingHash]
  )).rows[0];
  const lockedResetToken = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO customer_password_reset_tokens (customer_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`,
    [custLocked.id, sha256Hex(lockedResetToken)]
  );
  const lockedResetRes = await fetch(`${baseUrl}/api/customer-auth/password-reset/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: lockedResetToken, password: 'LockedPassword123!' })
  });
  assert.equal(lockedResetRes.status, 400);
  const lockedAudit = (await pool.query(
    `SELECT count(*)::int AS c FROM audit_events WHERE entity_id = $1 AND action = 'customer.password.reset_completed'`,
    ['customer:' + custLocked.id]
  )).rows[0].c;
  assert.equal(lockedAudit, 0, 'Rejected reset must not write success audit');

  // 3. POST /email-verification/complete: canonical lock order via lockCustomer
  const verifyToken = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO customer_email_verification_tokens (customer_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '30 minutes')`,
    [custReset.id, sha256Hex(verifyToken)]
  );
  trace.length = 0;
  const verifyRes = await fetch(`${baseUrl}/api/customer-auth/email-verification/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: verifyToken })
  });
  assert.equal(verifyRes.status, 200);
  assertCanonicalLockOrder(trace, 'POST /email-verification/complete', {
    expectCustomerLock: true,
    tokenTablePattern: /customer_email_verification_tokens/i
  });

  // 4. POST /account-security/login/complete: canonical lock order account_security -> customers -> security_challenges
  const backupCode = 'aabbccdd11223344';
  const backupHash = sha256Hex(backupCode);
  const acctKey = 'customer:' + custReset.id;
  await pool.query(
    `UPDATE account_security SET method = 'email', recovery_hashes = $2 WHERE account_key = $1`,
    [acctKey, JSON.stringify([backupHash])]
  );
  const acctInfo = await accountSecurity.account(acctKey, pool, true);
  const gateRow = (await pool.query(
    `INSERT INTO security_challenges (account_key, purpose, proof_hash, fingerprint, expires_at)
     VALUES ($1, 'login-mfa', $2, $3, now() + interval '5 minutes')
     RETURNING id`,
    [acctKey, sha256Hex('pending-gate-proof'), acctInfo.fingerprint]
  )).rows[0];
  sessionStore.current = {
    csrfToken,
    securityPending: {
      id: 'pending-gate-proof',
      gateChallengeId: gateRow.id,
      key: acctKey,
      fingerprint: acctInfo.fingerprint,
      method: 'email',
      challengeId: null,
      expires: Date.now() + 300000,
      attempts: 0,
      pendingOAuthLink: null
    }
  };
  trace.length = 0;
  const mfaRes = await fetch(`${baseUrl}/api/account-security/login/complete`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: backupCode })
  });
  assert.equal(mfaRes.status, 200);
  assertCanonicalLockOrder(trace, 'POST /account-security/login/complete', {
    expectCustomerLock: true,
    tokenTablePattern: /security_challenges/i
  });
});

test('RMA-07: keyset pagination preserves PostgreSQL microsecond precision across newest/oldest and rejects legacy/invalid cursors', async (t) => {
  const pool = await createPglitePool({ t });

  // Seed microsecond-differentiated timestamps + exact timestamp ties + both status groups
  const timestamps = [
    { status: 'requested', ts: '2026-12-07T10:30:00.123001Z' },
    { status: 'requested', ts: '2026-12-07T10:30:00.123456Z' },
    { status: 'requested', ts: '2026-12-07T10:30:00.123456Z' }, // exact microsecond tie
    { status: 'requested', ts: '2026-12-07T10:30:00.123789Z' },
    { status: 'requested', ts: '2026-12-07T10:30:00.123999Z' },
    { status: 'approved', ts: '2026-12-07T10:30:00.124000Z' },
    { status: 'resolved', ts: '2026-12-07T10:30:00.123001Z' },
    { status: 'resolved', ts: '2026-12-07T10:30:00.123456Z' },
    { status: 'rejected', ts: '2026-12-07T10:30:00.123999Z' }
  ];

  for (let i = 0; i < timestamps.length; i++) {
    const item = timestamps[i];
    const ord = (await pool.query(
      `INSERT INTO orders (order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, delivered_at, delivered_at_source)
       VALUES ($1, $2, 'rma07@example.invalid', '0902000001', '1 Le Loi', 'Hà Nội', 'cod', 'paid', 'completed', 200000, 0, 200000, now() - interval '1 day', 'carrier_event')
       RETURNING id`,
      [`GR-RMA07-${String(i + 1).padStart(2, '0')}`, `Khách ${i + 1}`]
    )).rows[0];
    await pool.query(
      `INSERT INTO order_after_sales (order_id, kind, status, return_type, reason, rma_number, created_at)
       VALUES ($1, 'return', $2, 'refund', $3, $4, $5::timestamptz)`,
      [ord.id, item.status, `Lý do micro giây #${i + 1}`, `RMA-261207-9${String(i + 1).padStart(3, '0')}`, item.ts]
    );
  }

  const app = express();
  app.use((req, _res, next) => {
    req.admin = { username: 'ops_rma07', role: 'owner', isOwner: true, permissions: ['orders.read'] };
    next();
  });
  app.use('/api/gaeru_ceo', afterSalesRouter(pool, {}));
  const server = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const sort of ['newest', 'oldest']) {
    const dir = sort === 'oldest' ? 'ASC' : 'DESC';
    const expectedIds = (await pool.query(
      `SELECT id FROM order_after_sales
       ORDER BY CASE WHEN status IN ('resolved', 'rejected') THEN 1 ELSE 0 END ASC, created_at ${dir}, id ${dir}`
    )).rows.map((r) => r.id);

    for (const limit of [1, 2, 5, 30]) {
      const collected = [];
      const seenCursors = new Set();
      let cursor = '';
      let guardPages = 0;

      while (true) {
        guardPages++;
        assert.ok(guardPages <= timestamps.length + 2, `Pagination loop detected for sort=${sort}, limit=${limit}`);
        const url = `${baseUrl}/api/gaeru_ceo/orders/after-sales?sort=${sort}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const res = await fetch(url);
        assert.equal(res.status, 200);
        const body = await res.json();

        for (const c of body.cases) {
          assert.equal(Object.prototype.hasOwnProperty.call(c, 'cursor_created_at'), false, 'Internal cursor_created_at must not leak into API items');
          collected.push(c.id);
        }
        if (!body.hasMore) {
          assert.equal(body.nextCursor, null);
          break;
        }
        assert.ok(body.nextCursor, 'Expected nextCursor when hasMore=true');
        assert.equal(seenCursors.has(body.nextCursor), false, 'Cursor must strictly advance');
        seenCursors.add(body.nextCursor);

        const decoded = JSON.parse(Buffer.from(body.nextCursor, 'base64url').toString('utf8'));
        assert.equal(decoded.v, 2);
        assert.match(decoded.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
        cursor = body.nextCursor;
      }

      assert.deepEqual(collected, expectedIds, `Exact ID sequence mismatch for sort=${sort}, limit=${limit}`);
    }
  }

  // Legacy v1 cursor (ms truncated) must be rejected with 400
  const legacyV1 = Buffer.from(JSON.stringify({
    g: 0,
    ts: '2026-12-07T10:30:00.123Z',
    id: crypto.randomUUID(),
    s: 'newest'
  }), 'utf8').toString('base64url');
  const legacyRes = await fetch(`${baseUrl}/api/gaeru_ceo/orders/after-sales?sort=newest&cursor=${encodeURIComponent(legacyV1)}`);
  assert.equal(legacyRes.status, 400);

  // Invalid calendar timestamp in v2 cursor must be rejected with 400
  const badCalCursor = Buffer.from(JSON.stringify({
    v: 2,
    g: 0,
    ts: '2026-02-30T10:30:00.123456Z',
    id: crypto.randomUUID(),
    s: 'newest'
  }), 'utf8').toString('base64url');
  const badCalRes = await fetch(`${baseUrl}/api/gaeru_ceo/orders/after-sales?sort=newest&cursor=${encodeURIComponent(badCalCursor)}`);
  assert.equal(badCalRes.status, 400);

  // Admin UI source must recover cleanly to page 1 on stale cursor 400
  const adminAfterSalesSrc = fs.readFileSync(path.join(ROOT, 'admin', 'after-sales.js'), 'utf8');
  assert.match(adminAfterSalesSrc, /_cursorRecovered/);
});

test('VT-02: SPX queryTracking & webhook fail closed on unverified update_time/event_time and allow one-time upgrade when verified delivered_time arrives', async (t) => {
  const pool = await createPglitePool({ t });
  const webhookSecret = 'vt02-spx-webhook-secret-32-chars-ok';
  const config = {
    NODE_ENV: 'test',
    SESSION_SECRET: 'vt02-encryption-key-must-be-32-chars-long'
  };
  const spxSettings = {
    enabled: true,
    accountId: 'SHOP-SPX-1',
    secret: 'spx-api-token',
    webhookSecret
  };
  await pool.query(
    `INSERT INTO store_settings (setting_key, setting_value) VALUES ('private_admin:shipping_spx', $1)`,
    [JSON.stringify({ version: 1, cipher: seal(JSON.stringify(spxSettings), config.SESSION_SECRET) })]
  );

  // 1. Unit assertions on parseCarrierEventTime bounds & SPX adapter contracts
  assert.equal(parseCarrierEventTime(0), null);
  assert.equal(parseCarrierEventTime(-100), null);
  assert.equal(parseCarrierEventTime('1970-01-01T00:00:00Z'), null);
  assert.equal(parseCarrierEventTime('3000-01-01T00:00:00Z'), null);
  assert.ok(parseCarrierEventTime('1733560000') instanceof Date);

  const mockJsonResponse = (payload) => async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload)
  });

  // 1a. SPX delivered with ONLY update_time -> fail-closed (verifiedDeliveryAt=null, deliveryTimeVerified=false)
  const spxOnlyUpdate = await spxAdapter.queryTracking(spxSettings, { trackingNumber: 'SPX-VT02-01' }, {
    fetcher: mockJsonResponse({
      code: 0,
      data: {
        status: 'Delivered',
        status_description: 'Giao hàng thành công',
        update_time: '2026-12-06T12:00:00+07:00'
      }
    })
  });
  assert.equal(spxOnlyUpdate.status, 'delivered');
  assert.equal(spxOnlyUpdate.verifiedDeliveryAt, null);
  assert.equal(spxOnlyUpdate.deliveryTimeVerified, false);
  assert.equal(spxOnlyUpdate.providerEventAt, null);
  assert.equal(spxOnlyUpdate.eventTime, null);
  assert.ok(spxOnlyUpdate.unverifiedUpdatedAt);

  // 1b. SPX delivered with event_time of a non-delivered history entry -> must NOT borrow non-delivered timestamp
  const spxNonDeliveredHistory = await spxAdapter.queryTracking(spxSettings, { trackingNumber: 'SPX-VT02-02' }, {
    fetcher: mockJsonResponse({
      code: 0,
      data: {
        status: 'Delivered',
        event_time: '2026-12-06T12:00:00+07:00',
        tracking_list: [
          { status: 'Delivering', event_time: '2026-12-06T08:00:00+07:00', message: 'Đang giao' }
        ]
      }
    })
  });
  assert.equal(spxNonDeliveredHistory.verifiedDeliveryAt, null);
  assert.equal(spxNonDeliveredHistory.deliveryTimeVerified, false);

  // 1c. SPX delivered with explicit delivered_time -> verifiedDeliveryAt populated
  const deliveredReal = new Date(Date.now() - 2 * 86400_000);
  const spxExplicit = await spxAdapter.queryTracking(spxSettings, { trackingNumber: 'SPX-VT02-03' }, {
    fetcher: mockJsonResponse({
      code: 0,
      data: {
        status: 'Delivered',
        delivered_time: deliveredReal.toISOString(),
        update_time: new Date().toISOString()
      }
    })
  });
  assert.equal(spxExplicit.deliveryTimeVerified, true);
  assert.equal(spxExplicit.verifiedDeliveryAt, deliveredReal.toISOString());

  // 2. End-to-end DB flow: SPX sync with only update_time -> sync_fallback, then webhook/sync with delivered_time upgrades ONCE with zero duplicate Xu earn
  const created5dAgo = new Date(Date.now() - 5 * 86400_000);
  const cust = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, active)
     VALUES ('SPX Buyer', 'spx-vt02@example.invalid', '0903000001', true)
     RETURNING id`
  )).rows[0];
  const ord = (await pool.query(
    `INSERT INTO orders (order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, created_at)
     VALUES ('GR-VT02-SPX-1', $1, 'SPX Buyer', 'spx-vt02@example.invalid', '0903000001', '10 Nguyen Hue', 'TP.HCM', 'cod', 'pending', 'shipped', 500000, 0, 500000, $2)
     RETURNING id`,
    [cust.id, created5dAgo.toISOString()]
  )).rows[0];
  await pool.query(
    `INSERT INTO carrier_shipments (order_id, carrier_id, tracking_number, carrier_order_id, status, cod_amount_vnd, created_at)
     VALUES ($1, 'spx', 'SPX-LIVE-001', 'GR-VT02-SPX-1', 'delivering', 500000, $2)`,
    [ord.id, created5dAgo.toISOString()]
  );

  // Sync 1: SPX only has update_time -> completes operationally as sync_fallback (NOT carrier_event)
  const sync1 = await syncShipmentTracking(pool, config, {
    orderId: ord.id,
    actor: { username: 'vt02_test', source: 'shipping_worker' },
    fetcher: mockJsonResponse({
      code: 0,
      data: {
        status: 'Delivered',
        status_description: 'Giao thành công',
        update_time: new Date(Date.now() - 60_000).toISOString()
      }
    })
  });
  assert.equal(sync1.success, true);
  const ordAfterSync1 = (await pool.query('SELECT status, payment_status, delivered_at, delivered_at_source FROM orders WHERE id = $1', [ord.id])).rows[0];
  const shipAfterSync1 = (await pool.query('SELECT status, delivered_at, delivered_at_source FROM carrier_shipments WHERE order_id = $1', [ord.id])).rows[0];
  assert.equal(ordAfterSync1.status, 'completed');
  assert.equal(ordAfterSync1.delivered_at_source, 'sync_fallback');
  assert.equal(shipAfterSync1.delivered_at_source, 'sync_fallback');
  assert.equal(checkReturnEligibility(ordAfterSync1, null, null, shipAfterSync1).code, 'DELIVERY_DATE_UNVERIFIED');

  const earnCountAfterSync1 = Number((await pool.query(
    `SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'`,
    [ord.id]
  )).rows[0].c);
  assert.equal(earnCountAfterSync1, 1);

  // Webhook with ONLY generic event_time/update_time must NOT upgrade sync_fallback -> carrier_event
  const whUnverified = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: 'SPX-LIVE-001',
    status: 'Delivered',
    event_id: 'spx-evt-unverified-1',
    event_time: deliveredReal.toISOString(),
    update_time: deliveredReal.toISOString()
  }, { headers: { 'x-webhook-secret': webhookSecret } });
  assert.equal(whUnverified.evidenceUpgraded || false, false);
  const ordAfterWhUnv = (await pool.query('SELECT delivered_at_source FROM orders WHERE id = $1', [ord.id])).rows[0];
  assert.equal(ordAfterWhUnv.delivered_at_source, 'sync_fallback');

  // Webhook with explicit delivered_time upgrades ONCE -> carrier_event with ZERO duplicate Xu earn
  const whVerified = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: 'SPX-LIVE-001',
    status: 'Delivered',
    event_id: 'spx-evt-verified-2',
    delivered_time: deliveredReal.toISOString()
  }, { headers: { 'x-webhook-secret': webhookSecret } });
  assert.equal(whVerified.evidenceUpgraded, true);
  assert.equal(whVerified.deliveredAtSource, 'carrier_event');

  const ordAfterUpgrade = (await pool.query('SELECT delivered_at, delivered_at_source FROM orders WHERE id = $1', [ord.id])).rows[0];
  assert.equal(ordAfterUpgrade.delivered_at_source, 'carrier_event');
  assert.ok(Math.abs(Date.parse(ordAfterUpgrade.delivered_at) - deliveredReal.getTime()) < 2000);
  const earnCountAfterUpgrade = Number((await pool.query(
    `SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'earn'`,
    [ord.id]
  )).rows[0].c);
  assert.equal(earnCountAfterUpgrade, 1, 'Delivery evidence upgrade must never double-earn GAERU Xu');

  // Subsequent webhook with another delivered_time must NOT overwrite locked carrier_event
  const differentDelivery = new Date(Date.now() - 86400_000);
  const whSecond = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: 'SPX-LIVE-001',
    status: 'Delivered',
    event_id: 'spx-evt-verified-3',
    delivered_time: differentDelivery.toISOString()
  }, { headers: { 'x-webhook-secret': webhookSecret } });
  assert.equal(whSecond.processed, false);
  const ordFinal = (await pool.query('SELECT delivered_at, delivered_at_source FROM orders WHERE id = $1', [ord.id])).rows[0];
  assert.equal(new Date(ordFinal.delivered_at).toISOString(), new Date(ordAfterUpgrade.delivered_at).toISOString());
});

test('SEC-01: GET /tracking/lookup returns 405, GET /shipping/tracking/:order rejects ?token= query, and tracking.js strips without reading URL PII', async (t) => {
  const pool = await createPglitePool({ t });
  const config = { SESSION_SECRET: 'sec01-test-secret-0123456789abcdef' };

  const ord = (await pool.query(
    `INSERT INTO orders (order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, total_vnd)
     VALUES ('GR-SEC01-01', 'Khách Bảo Mật', 'sec01@example.invalid', '0912345678', '1 Tran Hung Dao', 'Hà Nội', 'cod', 'pending', 'shipped', 299000, 299000)
     RETURNING id`
  )).rows[0];
  await pool.query(
    `INSERT INTO carrier_shipments (order_id, carrier_id, tracking_number, status, carrier_status_desc)
     VALUES ($1, 'viettel', 'VTP-SEC01-01', 'delivering', 'Đang giao hàng')`,
    [ord.id]
  );

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = {}; next(); });
  app.use('/api', createTrackingApi(pool, config));
  app.use('/api', createShippingManagement(pool, config).publicApi);

  const server = await new Promise((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. GET /api/tracking/lookup -> 405 Allow: POST, no-store, never reflects query PII
  const getLookup = await fetch(`${baseUrl}/api/tracking/lookup?orderNumber=GR-SEC01-01&challenge=0912345678`);
  assert.equal(getLookup.status, 405);
  assert.equal(getLookup.headers.get('allow'), 'POST');
  assert.equal(getLookup.headers.get('cache-control'), 'no-store');
  assert.equal(getLookup.headers.get('referrer-policy'), 'no-referrer');
  const getLookupText = await getLookup.text();
  assert.ok(!getLookupText.includes('0912345678'));
  assert.ok(!getLookupText.includes('GR-SEC01-01'));

  // 2. POST /api/tracking/lookup still works with no-store & no-referrer
  const postLookup = await fetch(`${baseUrl}/api/tracking/lookup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderNumber: 'GR-SEC01-01', challenge: '0912345678' })
  });
  assert.equal(postLookup.status, 200);
  assert.equal(postLookup.headers.get('cache-control'), 'no-store');
  assert.equal(postLookup.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await postLookup.json()).found, true);

  // 3. GET /api/shipping/tracking/:orderNumber?token=... rejected with 400 (no token reflection)
  const guestToken = signGuestTrackingToken(config, 'GR-SEC01-01');
  const getWithQueryToken = await fetch(`${baseUrl}/api/shipping/tracking/GR-SEC01-01?token=${encodeURIComponent(guestToken)}`);
  assert.equal(getWithQueryToken.status, 400);
  assert.equal(getWithQueryToken.headers.get('cache-control'), 'no-store');
  const queryTokenText = await getWithQueryToken.text();
  assert.ok(!queryTokenText.includes(guestToken));

  // Header & POST body token delivery continue to work cleanly
  const getWithHeaderToken = await fetch(`${baseUrl}/api/shipping/tracking/GR-SEC01-01`, {
    headers: { 'X-Tracking-Token': guestToken }
  });
  assert.equal(getWithHeaderToken.status, 200);
  assert.equal((await getWithHeaderToken.json()).trackingNumber, 'VTP-SEC01-01');

  const postWithBodyToken = await fetch(`${baseUrl}/api/shipping/tracking/GR-SEC01-01`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: guestToken })
  });
  assert.equal(postWithBodyToken.status, 200);
  assert.equal((await postWithBodyToken.json()).trackingNumber, 'VTP-SEC01-01');

  // 4. Frontend tracking.js strips phone/email/challenge from URL, does NOT populate #challenge, and does NOT auto-submit
  const trackingSrc = fs.readFileSync(path.join(ROOT, 'tracking.js'), 'utf8');
  const replacedUrls = [];
  const fetchCalls = [];
  const orderEl = { value: '', addEventListener() {} };
  const challengeEl = { value: '', addEventListener() {} };
  const formEl = { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null };
  const sandbox = {
    window: {
      location: {
        pathname: '/tra-cuu-don-hang',
        search: '?order=GR-SEC01-01&phone=0912345678&email=sec01@example.invalid&challenge=0912345678',
        hash: ''
      },
      addEventListener() {}
    },
    history: {
      replaceState(_state, _title, nextUrl) { replacedUrls.push(String(nextUrl)); }
    },
    document: {
      readyState: 'complete',
      getElementById(id) {
        if (id === 'tracking-form') return formEl;
        if (id === 'orderNumber') return orderEl;
        if (id === 'challenge') return challengeEl;
        return null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {}
    },
    fetch: async (...args) => { fetchCalls.push(args); return { ok: false, json: async () => ({}) }; },
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout
  };
  sandbox.window.history = sandbox.history;
  sandbox.window.document = sandbox.document;
  vm.runInNewContext(trackingSrc, sandbox);

  assert.equal(replacedUrls.length, 1);
  assert.equal(replacedUrls[0], '/tra-cuu-don-hang?order=GR-SEC01-01');
  assert.equal(orderEl.value, 'GR-SEC01-01');
  assert.equal(challengeEl.value, '', 'tracking.js must NOT prefill #challenge from URL query PII');
  assert.equal(fetchCalls.length, 0, 'tracking.js must NOT auto-lookup using URL query PII');
});
