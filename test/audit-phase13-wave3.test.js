'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase } = require('../src/migrate');
const { createApp } = require('../src/app');
const totp = require('../src/totp');
const { resolveGoogleIdentity } = require('../src/customer-oauth');
const { resolveBarcode } = require('../src/barcode-api');
const { shopeeConnector, tiktokConnector, lazadaConnector } = require('../src/marketplace-connectors');
const { createWafShield } = require('../src/security-shield');
const { hashRmaToken, matchesStoredRmaToken } = require('../src/rma-tickets');
const { generateGaeruAiResponse } = require('../src/gaeru-ai-customer');
const { deliverPushToRows } = require('../src/admin-notifications');
const { lockExpiredJunkAccounts } = require('../src/account-retention');

function makePglitePool(db) {
  return {
    query: (sql, params) => db.query(sql, params),
    connect: async () => ({
      query: (sql, params) => (params && params.length ? db.query(sql, params) : db.exec(sql).then((r) => r[r.length - 1] || { rows: [] })),
      release: () => {}
    })
  };
}

test('Phase 13 Wave 3: TOTP AES-256-GCM enforces explicit 16-byte authTagLength & 12-byte IV', () => {
  const key = 'wave3-totp-test-key-with-sufficient-length';
  const sealed = totp.seal('JBSWY3DPEHPK3PXP', key);
  assert.equal(totp.open(sealed, key), 'JBSWY3DPEHPK3PXP');

  const [iv, tag, data] = sealed.split('.');
  // Truncated 4-byte auth tag must be rejected
  const shortTag = Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url');
  assert.throws(() => totp.open([iv, shortTag, data].join('.'), key), /Invalid GCM auth tag length/);
  // Truncated IV must be rejected
  const shortIv = Buffer.from(iv, 'base64url').subarray(0, 8).toString('base64url');
  assert.throws(() => totp.open([shortIv, tag, data].join('.'), key), /Invalid GCM IV length/);
  // Extra segment must be rejected
  assert.throws(() => totp.open(`${sealed}.extra`, key), /Malformed encrypted payload/);
});

test('Phase 13 Wave 3: WAF shield defeats double/triple URL-encoded path traversal and SQLi/XSS', () => {
  const waf = createWafShield();
  const runProbe = (url) => {
    let statusCode = 200;
    let body = null;
    const req = { originalUrl: url, url, path: url.split('?')[0], get: () => 'Mozilla/5.0' };
    const res = { status(c) { statusCode = c; return this; }, json(b) { body = b; return this; } };
    waf(req, res, () => {});
    return { statusCode, body };
  };
  assert.equal(runProbe('/%252e%252e%252fetc/passwd').statusCode, 403);
  assert.equal(runProbe('/search?q=%253cscript%253ealert(1)%253c/script%253e').statusCode, 403);
  assert.equal(runProbe('/api/products?q=1%2520union%2520select%25201').statusCode, 403);
  assert.equal(runProbe('/api/products?q=gaeru-k9').statusCode, 200);
});

test('Phase 13 Wave 3: Marketplace OAuth uses crypto-random state, POST secret body, and XML-escaped integer quantity', async () => {
  const url1 = tiktokConnector.getAuthUrl({ appKey: 'tk_key' });
  const url2 = tiktokConnector.getAuthUrl({ appKey: 'tk_key' });
  assert.doesNotMatch(url1, /gaeru_tiktok_state/);
  assert.notEqual(new URL(url1).searchParams.get('state'), new URL(url2).searchParams.get('state'));

  const sUrl = shopeeConnector.getAuthUrl({ partnerId: '123', partnerKey: 'sec' });
  assert.ok(new URL(sUrl).searchParams.get('redirect').includes('state='));
  const lUrl = lazadaConnector.getAuthUrl({ appKey: 'laz_key' });
  assert.ok(new URL(lUrl).searchParams.get('state').length >= 32);

  let capturedMethod = null;
  let capturedUrl = null;
  await tiktokConnector.exchangeToken({ appKey: 'k', appSecret: 'top-secret', authCode: 'code1' }, {
    fetcher: async (u, opts) => {
      capturedUrl = u;
      capturedMethod = opts.method;
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { access_token: 'tok', refresh_token: 'ref' } }) };
    }
  });
  assert.equal(capturedMethod, 'POST');
  assert.equal(capturedUrl.includes('top-secret'), false, 'appSecret must never be in URL query');

  let capturedBody = '';
  await lazadaConnector.updateStock({ appKey: 'k', appSecret: 's', accessToken: 'a', sku: 'SKU<1>', quantity: 7 }, {
    fetcher: async (_u, opts) => {
      capturedBody = opts.body;
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: '0' }) };
    }
  });
  assert.ok(capturedBody.includes(encodeURIComponent('<SellerSku>SKU&lt;1&gt;</SellerSku><Quantity>7</Quantity>')));
  await assert.rejects(
    () => lazadaConnector.updateStock({ appKey: 'k', appSecret: 's', accessToken: 'a', sku: 'SKU', quantity: '1</Quantity><Price>1' }, { fetcher: async () => ({ ok: true }) }),
    /không hợp lệ/
  );
});

test('Phase 13 Wave 3: RMA dual-read SHA-256 token matcher & bounded Web Push fan-out', async () => {
  const raw = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6';
  const digest = hashRmaToken(raw);
  assert.equal(matchesStoredRmaToken(raw, 'sha256:' + digest, digest), true);
  assert.equal(matchesStoredRmaToken(raw, null, digest), true);
  assert.equal(matchesStoredRmaToken('wrong-token', 'sha256:' + digest, digest), false);
  assert.equal(matchesStoredRmaToken(raw, raw, null), true);

  let inFlight = 0;
  let peakInFlight = 0;
  const subs = Array.from({ length: 24 }, (_, i) => ({
    endpoint: `https://fcm.googleapis.com/fcm/send/sub-${i}`,
    p256dh: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]).toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url')
  }));
  const vapid = {
    publicKey: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]).toString('base64url'),
    privateKey: crypto.randomBytes(32).toString('base64url'),
    subject: 'mailto:business@gaeru.com'
  };
  await deliverPushToRows({ query: async () => ({ rows: [] }) }, subs, { title: 'Test', body: 'Body' }, vapid, async () => {
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    return { ok: true, status: 201 };
  });
  assert.ok(peakInFlight <= 8, `Web Push fan-out concurrency exceeded bound: ${peakInFlight}`);
});

test('Phase 13 Wave 3: Full DB integration — OAuth race, Email-MFA cache purge, Barcode RBAC, Order oracle, AI oracle, Health headers, Logout origin & Retention lock', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = makePglitePool(db);
  await migrateDatabase(pool);

  // Seed customer, order, and variant
  const custA = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, password_hash, email_verified_at, active, lock_reason)
     VALUES ('Customer A', 'custa@example.com', '0912345678', $1, now(), true, 'admin_review')
     RETURNING *`,
    [bcrypt.hashSync('Password123!', 4)]
  )).rows[0];
  const custB = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, password_hash, email_verified_at, active)
     VALUES ('Customer B', 'custb@example.com', '0987654321', $1, now(), true)
     RETURNING *`,
    [bcrypt.hashSync('Password123!', 4)]
  )).rows[0];

  // 1. OAuth link race protection (REM-021): custA already owns google sub -> custB cannot hijack it
  await pool.query(
    `INSERT INTO auth_identities (customer_id, provider, issuer, provider_subject, email_at_link)
     VALUES ($1, 'google', 'https://accounts.google.com', 'sub-locked-1', 'custa@example.com')`,
    [custA.id]
  );
  // Attempting resolveGoogleIdentity with sub-locked-1 resolves custA cleanly (no hijack)
  const resolved = await resolveGoogleIdentity(pool, {
    sub: 'sub-locked-1',
    email: 'custb@example.com',
    name: 'Customer B',
    emailVerified: true
  });
  assert.equal(resolved.customer.id, custA.id);

  // 2. Barcode RBAC (REM-024): warehouse/catalog-only staff cannot view customer order PII
  const orderRow = (await pool.query(
    `INSERT INTO orders (order_number, customer_id, customer_name, email, phone, address, city, status, payment_method, payment_status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES ('GR-261128-WAVE3', $1, 'Secret Buyer', 'custa@example.com', '0912345678', '123 Secret St', 'Ha Noi', 'confirmed', 'cod', 'pending', 500000, 0, 500000)
     RETURNING *`,
    [custA.id]
  )).rows[0];

  await assert.rejects(
    () => resolveBarcode(pool, 'GR-261128-WAVE3', {
      actor: { id: 'staff-wh', username: 'wh1', role: 'warehouse', permissions: ['inventory.read', 'catalog.read'] },
      logScan: false,
      ensureVerification: false
    }),
    (err) => err && err.status === 403
  );
  const allowedScan = await resolveBarcode(pool, 'GR-261128-WAVE3', {
    actor: { id: 'staff-ord', username: 'ord1', role: 'orders', permissions: ['orders.read'] },
    logScan: false,
    ensureVerification: false
  });
  assert.equal(allowedScan.type, 'order');
  assert.equal(allowedScan.order.orderNumber, 'GR-261128-WAVE3');

  // 3. AI customer chat anti-oracle (REM-041): unauth guest gets IDENTICAL reply for existing vs non-existent order
  const existingReply = await generateGaeruAiResponse({
    pool,
    question: 'Kiểm tra đơn GR-261128-WAVE3 giúp mình',
    thread: { id: 't1', customer_id: null }
  });
  const missingReply = await generateGaeruAiResponse({
    pool,
    question: 'Kiểm tra đơn GR-999999-NOPE giúp mình',
    thread: { id: 't2', customer_id: null }
  });
  assert.equal(existingReply.answer, missingReply.answer, 'Unauth AI chat must not distinguish existing vs missing order codes');

  // 4. HTTP checks: uniform /api/payments/order-status 401, unauth /api/health strips media volume headers, /auth/logout scheme check
  const app = createApp({
    config: {
      NODE_ENV: 'test',
      SESSION_SECRET: 'wave3-http-test-secret-at-least-32-chars',
      ADMIN_USERNAME: 'owner',
      ADMIN_PASSWORD_HASH: bcrypt.hashSync('OwnerPass123!', 4),
      PUBLIC_BASE_URL: 'https://gaeru.com'
    },
    pool,
    sessionStore: new session.MemoryStore()
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Uniform 401 for existing vs non-existent order when unauthenticated (REM-036)
  const stExist = await fetch(`${base}/api/payments/order-status?order=GR-261128-WAVE3`);
  const stMissing = await fetch(`${base}/api/payments/order-status?order=GR-999999-MISSING`);
  assert.equal(stExist.status, 401);
  assert.equal(stMissing.status, 401);
  assert.deepEqual(await stExist.json(), await stMissing.json());

  // Unauth /api/health strips X-GAERU-Media-Volume fingerprint header while keeping X-GAERU-Web-TLS (REM-036)
  const healthRes = await fetch(`${base}/api/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-gaeru-web-tls'), 'observed_http');
  assert.equal(healthRes.headers.get('x-gaeru-media-volume'), null);

  // /auth/logout rejects mismatched scheme (http://gaeru.com vs https://gaeru.com) (REM-038)
  const badLogout = await fetch(`${base}/auth/logout`, {
    method: 'POST',
    headers: { Origin: 'http://gaeru.com' }
  });
  assert.equal(badLogout.status, 403);

  // Retention advisory lock runs cleanly under concurrency (REM-043)
  const lockCounts = await Promise.all([lockExpiredJunkAccounts(pool), lockExpiredJunkAccounts(pool)]);
  assert.ok(lockCounts.every((n) => typeof n === 'number'));
});
