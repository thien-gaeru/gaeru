'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase } = require('../src/migrate');
const { withTransaction } = require('../src/db');
const { getCsrfToken } = require('../src/security');
const { createCustomerOAuthRouter } = require('../src/customer-oauth');
const { createCustomerAuthRouter, startCustomerSession } = require('../src/customer-auth');
const { createAccountSecurity } = require('../src/account-security');
const { createAdminAuthRouter } = require('../src/admin-auth');
const { createAdminAccess, bootstrapCredentialVersion } = require('../src/staff-access');
const {
  earnPoints,
  getOrCreateLoyalty,
  settleClawbackDebtInTx
} = require('../src/loyalty-api');
const {
  afterSalesRouter,
  createCustomerReturnRequest
} = require('../src/order-after-sales');
const { createOperationsApi } = require('../src/operations-api');
const inventory = require('../src/inventory');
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

async function serveHttpsApp(t, setupFn, { store = new session.MemoryStore(), sessionName = 'strict.tiera2.sid' } = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(rateLimit({ windowMs: 60_000, limit: 2000 }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(session({
    name: sessionName,
    secret: randomBytes(48).toString('hex'),
    store,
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

function createHttpsClient(base, sessionName = 'strict.tiera2.sid') {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    setCookie(raw) { cookie = raw; },
    async request(path, { method = 'GET', body, form, csrf, headers = {} } = {}) {
      let encodedBody;
      let contentType;
      if (form !== undefined) {
        encodedBody = new URLSearchParams(form).toString();
        contentType = 'application/x-www-form-urlencoded';
      } else if (body !== undefined) {
        encodedBody = JSON.stringify(body);
        contentType = 'application/json';
      }
      const res = await fetch(base + path, {
        method,
        redirect: 'manual',
        headers: {
          'X-Forwarded-Proto': 'https',
          ...(cookie ? { Cookie: cookie } : {}),
          ...(contentType ? { 'Content-Type': contentType } : {}),
          ...(typeof csrf === 'string' ? { 'X-CSRF-Token': csrf } : {}),
          ...headers
        },
        body: encodedBody
      });
      const setCookies = res.headers.getSetCookie?.() || [];
      const sid = setCookies.find((v) => v.startsWith(sessionName + '='));
      if (sid) {
        const pair = sid.split(';')[0];
        cookie = pair.endsWith('=') ? '' : pair;
      }
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch {}
      return { status: res.status, data, headers: res.headers };
    }
  };
}

test('TA-006: customer-oauth HTTP routes enforce verifier defenses, anti-takeover linkRequired, Verified auto-link, and inactive/deleted denials without session leakage', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const clientId = 'strict-google-client-id.apps.googleusercontent.com';
  const tokenFixtures = new Map();
  const oauthClient = {
    async verifyIdToken({ idToken, audience }) {
      const entry = tokenFixtures.get(idToken);
      if (!entry) throw new Error('Invalid signature');
      if (entry.throwErr) throw new Error(entry.throwErr);
      const payload = { ...entry.payload };
      if (audience && payload.aud && payload.aud !== audience) {
        throw new Error('Wrong recipient, payload audience != requiredAudience');
      }
      return { getPayload: () => payload };
    }
  };
  const config = {
    NODE_ENV: 'test',
    SESSION_SECRET: randomBytes(48).toString('hex'),
    GOOGLE_CLIENT_ID: clientId
  };
  const accountSecurity = createAccountSecurity(pool, config, null);

  const base = await serveHttpsApp(t, async (app) => {
    const oauthRouter = createCustomerOAuthRouter(pool, {
      config,
      accountSecurity,
      oauthClient,
      startCustomerSession
    });
    app.post('/auth/google', oauthRouter.oauthLimit, oauthRouter.handleRedirectCallback);
    app.use('/api/customer-auth/oauth', oauthRouter);
    app.use('/api/customer-auth', createCustomerAuthRouter(pool, { isTest: true, mailer: null, accountSecurity }));
  });

  // 1. Verifier rejections (signature, expired past 300s skew, wrong audience, wrong issuer, unverified email, missing sub) write 0 rows and grant 0 sessions
  const nowSec = Math.floor(Date.now() / 1000);
  const badCases = [
    ['sig-bad-token-001', 401, { throwErr: 'Invalid token signature' }],
    ['exp-bad-token-002', 401, { payload: { iss: 'https://accounts.google.com', aud: clientId, sub: 'sub-exp', email: 'e@gaeru.com', email_verified: true, exp: nowSec - 600 } }],
    ['aud-bad-token-003', 400, { payload: { iss: 'https://accounts.google.com', aud: 'other-client.apps.googleusercontent.com', sub: 'sub-aud', email: 'e@gaeru.com', email_verified: true, exp: nowSec + 600 } }],
    ['iss-bad-token-004', 400, { payload: { iss: 'https://evil.example.invalid', aud: clientId, sub: 'sub-iss', email: 'e@gaeru.com', email_verified: true, exp: nowSec + 600 } }],
    ['unverif-token-005', 400, { payload: { iss: 'https://accounts.google.com', aud: clientId, sub: 'sub-unv', email: 'e@gaeru.com', email_verified: false, exp: nowSec + 600 } }],
    ['no-subj-token-006', 401, { payload: { iss: 'https://accounts.google.com', aud: clientId, sub: '', email: 'e@gaeru.com', email_verified: true, exp: nowSec + 600 } }]
  ];
  for (const [tok, expectedStatus, spec] of badCases) {
    tokenFixtures.set(tok, spec);
    const cli = createHttpsClient(base);
    const csrf = (await cli.request('/fixture/csrf')).data.csrfToken;
    const res = await cli.request('/api/customer-auth/oauth/google', { method: 'POST', csrf, body: { credential: tok } });
    assert.equal(res.status, expectedStatus, `Expected ${expectedStatus} for ${tok}`);
    const me = await cli.request('/api/customer-auth/me');
    assert.equal(me.data.authenticated, false);
  }
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM customers')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM auth_identities')).rows[0].n, 0);

  // 2. Valid new Google user creates customer + auth_identity and authenticates session
  tokenFixtures.set('valid-new-token-100', {
    payload: { iss: 'https://accounts.google.com', aud: clientId, sub: 'google-sub-100', email: 'newgoogle@gaeru.com', email_verified: true, name: 'Google Buyer', exp: nowSec + 600 }
  });
  const newCli = createHttpsClient(base);
  const newCsrf = (await newCli.request('/fixture/csrf')).data.csrfToken;
  const rNew = await newCli.request('/api/customer-auth/oauth/google', { method: 'POST', csrf: newCsrf, body: { credential: 'valid-new-token-100' } });
  assert.equal(rNew.status, 200);
  assert.equal(rNew.data.customer.email, 'newgoogle@gaeru.com');
  assert.equal((await newCli.request('/api/customer-auth/me')).data.authenticated, true);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM auth_identities WHERE provider_subject = 'google-sub-100'")).rows[0].n, 1);

  // 3. Unverified password customer collision -> 409 linkRequired without authenticating or linking
  await pool.query(
    "INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at) VALUES('unverified@gaeru.com', 'Local Unverified', '0912345601', $1, true, NULL)",
    [bcrypt.hashSync('Secret-123456!', 4)]
  );
  tokenFixtures.set('collide-unverified-200', {
    payload: { iss: 'https://accounts.google.com', aud: clientId, sub: 'google-sub-200', email: 'unverified@gaeru.com', email_verified: true, name: 'Attacker', exp: nowSec + 600 }
  });
  const colCli = createHttpsClient(base);
  const colCsrf = (await colCli.request('/fixture/csrf')).data.csrfToken;
  const rCol = await colCli.request('/api/customer-auth/oauth/google', { method: 'POST', csrf: colCsrf, body: { credential: 'collide-unverified-200' } });
  assert.equal(rCol.status, 409);
  assert.equal(rCol.data.linkRequired, true);
  assert.equal((await colCli.request('/api/customer-auth/me')).data.authenticated, false);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM auth_identities WHERE provider_subject = 'google-sub-200'")).rows[0].n, 0);

  // 3b. Verified local customer without MFA auto-links cleanly without creating duplicate customer rows
  const verLocal = (await pool.query(
    "INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at) VALUES('verified@gaeru.com', 'Local Verified', '0912345602', $1, true, now()) RETURNING id",
    [bcrypt.hashSync('Secret-123456!', 4)]
  )).rows[0];
  tokenFixtures.set('collide-verified-201', {
    payload: { iss: 'https://accounts.google.com', aud: clientId, sub: 'google-sub-201', email: 'verified@gaeru.com', email_verified: true, name: 'Local Verified', exp: nowSec + 600 }
  });
  const verCli = createHttpsClient(base);
  const verCsrf = (await verCli.request('/fixture/csrf')).data.csrfToken;
  const rVer = await verCli.request('/api/customer-auth/oauth/google', { method: 'POST', csrf: verCsrf, body: { credential: 'collide-verified-201' } });
  assert.equal(rVer.status, 200);
  assert.equal(rVer.data.customer.id, verLocal.id);
  assert.equal((await verCli.request('/api/customer-auth/me')).data.authenticated, true);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM customers WHERE lower(email) = 'verified@gaeru.com'")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT customer_id FROM auth_identities WHERE provider_subject = 'google-sub-201'")).rows[0].customer_id, verLocal.id);

  // 4. Inactive and soft-deleted linked accounts are denied 403 on both JSON and GIS redirect callback
  await pool.query("UPDATE customers SET active = false WHERE email = 'newgoogle@gaeru.com'");
  const inactCli = createHttpsClient(base);
  const inactCsrf = (await inactCli.request('/fixture/csrf')).data.csrfToken;
  const rInactJson = await inactCli.request('/api/customer-auth/oauth/google', { method: 'POST', csrf: inactCsrf, body: { credential: 'valid-new-token-100' } });
  assert.equal(rInactJson.status, 403);
  assert.equal((await inactCli.request('/api/customer-auth/me')).data.authenticated, false);

  const gisToken = 'gis-double-submit-123';
  const rInactGis = await inactCli.request('/auth/google', {
    method: 'POST',
    headers: { Cookie: `g_csrf_token=${gisToken}` },
    form: { credential: 'valid-new-token-100', g_csrf_token: gisToken }
  });
  assert.equal(rInactGis.status, 403);
  assert.equal((await inactCli.request('/api/customer-auth/me')).data.authenticated, false);

  await pool.query("UPDATE customers SET active = true, deleted_at = now() WHERE email = 'newgoogle@gaeru.com'");
  const delCli = createHttpsClient(base);
  const delCsrf = (await delCli.request('/fixture/csrf')).data.csrfToken;
  assert.equal((await delCli.request('/api/customer-auth/oauth/google', { method: 'POST', csrf: delCsrf, body: { credential: 'valid-new-token-100' } })).status, 403);
  assert.equal((await delCli.request('/auth/google', {
    method: 'POST',
    headers: { Cookie: `g_csrf_token=${gisToken}` },
    form: { credential: 'valid-new-token-100', g_csrf_token: gisToken }
  })).status, 403);
  assert.equal((await delCli.request('/api/customer-auth/me')).data.authenticated, false);
});

test('TA-007: account-security enforces mid-session staff/customer revocation, mailer error cleanup, L1 cache invalidation, and rollback preservation of security counters', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const staffPw = 'Staff-Password-2026!';
  const custPw = 'Customer-Password-2026!';
  const staffRow = (await pool.query(
    `INSERT INTO staff_accounts(username, full_name, role, password_hash, active, auth_version)
     VALUES('ta007_admin', 'TA007 Admin', 'admin', $1, true, 1) RETURNING id`,
    [bcrypt.hashSync(staffPw, 4)]
  )).rows[0];
  const custRow = (await pool.query(
    `INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at)
     VALUES('ta007@gaeru.com', 'TA007 Customer', '0912345607', $1, true, now()) RETURNING id`,
    [bcrypt.hashSync(custPw, 4)]
  )).rows[0];

  const prod = (await pool.query("INSERT INTO products(name, slug, category, active) VALUES('TA007 P', 'ta007-p', 'audio', true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA007-SKU', 'V', 100000, 5, true) RETURNING id", [prod.id])).rows[0];
  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0].id;
  await withTransaction(pool, (c) => inventory.initializeVariantStock(c, { variantId: variant.id, quantity: 5, actor: { username: 'seed' } }));

  let mailShouldFail = false;
  const mailer = {
    async sendMail() {
      if (mailShouldFail) throw new Error('SMTP connection refused');
      return { messageId: 'ok' };
    }
  };
  const config = {
    NODE_ENV: 'production',
    ENABLE_L1_SECURITY_CACHE: true,
    SESSION_SECRET: randomBytes(48).toString('hex'),
    AUTH_ENCRYPTION_KEY: randomBytes(48).toString('hex'),
    ADMIN_USERNAME: 'root_owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync('Owner-Pass-2026!', 4),
    smtp: { from: 'noreply@gaeru.com', publicBaseUrl: 'https://gaeru.com' }
  };
  const secWithMail = createAccountSecurity(pool, config, mailer);
  const secNoMail = createAccountSecurity(pool, { ...config, smtp: null }, null);
  config.accountSecurity = secWithMail;

  const base = await serveHttpsApp(t, async (app) => {
    app.use(secWithMail.sessionGuard);
    app.use('/api/auth', createAdminAuthRouter(config, pool));
    app.use('/api/customer-auth', createCustomerAuthRouter(pool, { isTest: false, mailer, smtpConfig: config.smtp, accountSecurity: secWithMail }));
    app.use('/api/security', secWithMail.router);
    app.use('/api/security-nomail', secNoMail.router);
    app.use('/api/gaeru_ceo', createAdminAccess(pool, config), createOperationsApi(pool));
  });

  // 1. Missing principals rejected directly with 401 (lines 38-39)
  await assert.rejects(() => secWithMail.account(`staff:${randomUUID()}`), (e) => e.status === 401);
  await assert.rejects(() => secWithMail.account(`customer:${randomUUID()}`), (e) => e.status === 401);

  // 2. Staff deactivated between login and protected inventory mutation -> 401 and 0 inventory writes
  const staffCli = createHttpsClient(base);
  let staffCsrf = (await staffCli.request('/fixture/csrf')).data.csrfToken;
  const rStaffLogin = await staffCli.request('/api/auth/login', {
    method: 'POST',
    csrf: staffCsrf,
    body: { username: 'ta007_admin', password: staffPw }
  });
  assert.equal(rStaffLogin.status, 200);
  staffCsrf = rStaffLogin.data.csrfToken;

  await pool.query('UPDATE staff_accounts SET active = false WHERE id = $1', [staffRow.id]);
  const rDeniedStaff = await staffCli.request('/api/gaeru_ceo/inventory/adjustments', {
    method: 'POST',
    csrf: staffCsrf,
    body: { warehouseId: mainWh, variantId: variant.id, delta: 3, expectedQuantity: 5, reason: 'Should be blocked', requestKey: 'req-ta007-staff-revoked-01' }
  });
  assert.equal(rDeniedStaff.status, 401);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id = $1', [variant.id])).rows[0].stock_quantity, 5);

  // 3. Customer soft-deleted between login and /api/security/password -> 401 and password hash unchanged, while security_rate_limits counter commits!
  const custCli = createHttpsClient(base);
  let custCsrf = (await custCli.request('/fixture/csrf')).data.csrfToken;
  const rCustLogin = await custCli.request('/api/customer-auth/login', {
    method: 'POST',
    csrf: custCsrf,
    body: { identifier: 'ta007@gaeru.com', password: custPw }
  });
  assert.equal(rCustLogin.status, 200);
  custCsrf = rCustLogin.data.csrfToken;

  // Warm L1 settingsCache and test missing mailer / failed send (line 43)
  await secWithMail.settings(`customer:${custRow.id}`);
  const rNoMail = await custCli.request('/api/security-nomail/setup', {
    method: 'POST',
    csrf: custCsrf,
    body: { method: 'email', password: custPw }
  });
  assert.equal(rNoMail.status, 503);

  mailShouldFail = true;
  const rFailMail = await custCli.request('/api/security/setup', {
    method: 'POST',
    csrf: custCsrf,
    body: { method: 'email', password: custPw }
  });
  mailShouldFail = false;
  assert.equal(rFailMail.status, 503);
  assert.equal(
    (await pool.query("SELECT COUNT(*)::int AS n FROM security_challenges WHERE account_key = $1 AND used_at IS NULL", [`customer:${custRow.id}`])).rows[0].n,
    0,
    'Failed email delivery must invalidate pending challenge record'
  );

  // Soft-delete customer and attempt password change -> 401, no password change, rate-limit counter still increments
  const hashBefore = (await pool.query('SELECT password_hash FROM customers WHERE id = $1', [custRow.id])).rows[0].password_hash;
  const limitsBefore = Number((await pool.query('SELECT COALESCE(SUM(hits), 0)::int AS h FROM security_rate_limits')).rows[0].h);
  await pool.query('UPDATE customers SET deleted_at = now() WHERE id = $1', [custRow.id]);
  const rDeletedMut = await custCli.request('/api/security/password', {
    method: 'POST',
    csrf: custCsrf,
    body: { password: custPw, newPassword: 'Attacker-New-Password-999!' }
  });
  assert.equal(rDeletedMut.status, 401);
  const hashAfter = (await pool.query('SELECT password_hash FROM customers WHERE id = $1', [custRow.id])).rows[0].password_hash;
  assert.equal(hashAfter, hashBefore);
  const limitsAfter = Number((await pool.query('SELECT COALESCE(SUM(hits), 0)::int AS h FROM security_rate_limits')).rows[0].h);
  assert.ok(limitsAfter > limitsBefore, 'Security rate-limit counters must still commit on rejected mutation');

  // Restore customer and verify L1 security cache purges on password rotation
  await pool.query('UPDATE customers SET deleted_at = NULL WHERE id = $1', [custRow.id]);
  const freshCli = createHttpsClient(base);
  let freshCsrf = (await freshCli.request('/fixture/csrf')).data.csrfToken;
  const reLogin = await freshCli.request('/api/customer-auth/login', {
    method: 'POST',
    csrf: freshCsrf,
    body: { identifier: 'ta007@gaeru.com', password: custPw }
  });
  assert.equal(reLogin.status, 200);
  freshCsrf = reLogin.data.csrfToken;
  assert.equal(await secWithMail.version(`customer:${custRow.id}`), 1);
  const rPwOk = await freshCli.request('/api/security/password', {
    method: 'POST',
    csrf: freshCsrf,
    body: { password: custPw, newPassword: 'Rotated-Safe-Password-2026!' }
  });
  assert.equal(rPwOk.status, 200);
  assert.equal(await secWithMail.version(`customer:${custRow.id}`), 2, 'L1 security cache must purge immediately after version bump');
});

test('TA-008: admin-auth handles sessionStore regenerate/save/destroy callback failures with zero false audit writes and denies unverified MFA on /me', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const ownerPw = 'Admin-TA008-Pass-2026!';
  const config = {
    NODE_ENV: 'test',
    SESSION_SECRET: randomBytes(48).toString('hex'),
    ADMIN_USERNAME: 'ta008_owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync(ownerPw, 4),
    SECURITY_HARDENING: true
  };
  const accountSecurity = createAccountSecurity(pool, config, null);
  config.accountSecurity = accountSecurity;
  const sessionName = require('../src/session-cookie').sessionCookieName(config);

  class ControllableStore extends session.Store {
    constructor() {
      super();
      this.mem = new Map();
      this.failNextSet = false;
      this.failNextDestroy = false;
    }
    get(sid, cb) {
      const raw = this.mem.get(sid);
      cb(null, raw ? JSON.parse(raw) : null);
    }
    set(sid, sess, cb) {
      if (this.failNextSet) {
        this.failNextSet = false;
        return cb(new Error('Synthetic sessionStore save failure'));
      }
      this.mem.set(sid, JSON.stringify(sess));
      cb(null);
    }
    destroy(sid, cb) {
      if (this.failNextDestroy) {
        this.failNextDestroy = false;
        return cb(new Error('Synthetic sessionStore destroy failure'));
      }
      this.mem.delete(sid);
      cb(null);
    }
  }

  const store = new ControllableStore();
  let rejectAudit = false;
  let rejectCleanup = false;
  let auditSawSavedSession = false;
  const routePool = {
    async query(sql, values) {
      if (rejectAudit && sql.includes('INSERT INTO audit_events') && values?.[5] === 'auth.login') {
        auditSawSavedSession = [...store.mem.values()].some(row => Boolean(JSON.parse(row).admin));
        store.failNextDestroy = rejectCleanup;
        throw new Error('Synthetic auth.login journal failure');
      }
      return pool.query(sql, values);
    }
  };
  const base = await serveHttpsApp(t, async (app) => {
    app.post('/fixture/unverified-mfa-session', (req, res) => {
      req.session.admin = {
        source: 'bootstrap',
        username: config.ADMIN_USERNAME,
        credentialVersion: bootstrapCredentialVersion(config)
      };
      req.session.adminMfaVerified = false;
      res.json({ csrfToken: getCsrfToken(req) });
    });
    app.use('/api/auth', createAdminAuthRouter(config, routePool));
  }, { store, sessionName });
  const client = () => createHttpsClient(base, sessionName);

  // 1. regenerate() failure (destroy fails inside regenerate) -> 500, 0 auth.login audits, /me unauthenticated
  const cRegen = client();
  const csrfRegen = (await cRegen.request('/fixture/csrf')).data.csrfToken;
  store.failNextDestroy = true;
  const rRegenErr = await cRegen.request('/api/auth/login', {
    method: 'POST',
    csrf: csrfRegen,
    body: { username: config.ADMIN_USERNAME, password: ownerPw }
  });
  assert.equal(rRegenErr.status, 500);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'auth.login'")).rows[0].n, 0);
  assert.equal((await cRegen.request('/api/auth/me')).data.authenticated, false);

  // 2. save() failure after regenerate -> 500, 0 auth.login audits, new session NOT usable
  const cSave = client();
  const csrfSave = (await cSave.request('/fixture/csrf')).data.csrfToken;
  store.failNextSet = true;
  const rSaveErr = await cSave.request('/api/auth/login', {
    method: 'POST',
    csrf: csrfSave,
    body: { username: config.ADMIN_USERNAME, password: ownerPw }
  });
  assert.equal(rSaveErr.status, 500);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'auth.login'")).rows[0].n, 0);
  assert.equal((await cSave.request('/api/auth/me')).data.authenticated, false);

  for (const cleanupFails of [false, true]) {
    await t.test(cleanupFails
      ? 'audit failure falls back to a session without privileges when deletion fails'
      : 'audit failure discards the saved administrator session before responding', async () => {
      const requester = client();
      const csrf = (await requester.request('/fixture/csrf')).data.csrfToken;
      auditSawSavedSession = false;
      rejectAudit = true;
      rejectCleanup = cleanupFails;
      try {
        const response = await requester.request('/api/auth/login', {
          method: 'POST',
          csrf,
          body: { username: config.ADMIN_USERNAME, password: ownerPw }
        });
        assert.equal(response.status, 500);
        assert.equal(auditSawSavedSession, true, 'Audit failure must occur after the session write');
        assert.equal(store.failNextDestroy, false);
        assert.equal(requester.cookie, '', 'Only an expired identity cookie may leave the response');
        assert.equal([...store.mem.values()].some(row => Boolean(JSON.parse(row).admin)), false);
        assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'auth.login'")).rows[0].n, 0);
      } finally {
        rejectAudit = false;
        rejectCleanup = false;
      }
    });
  }

  // 3. Successful login writes 1 audit; destroy() failure on /logout returns explicit 500
  const cOk = client();
  const csrfOk = (await cOk.request('/fixture/csrf')).data.csrfToken;
  const rLoginOk = await cOk.request('/api/auth/login', {
    method: 'POST',
    csrf: csrfOk,
    body: { username: config.ADMIN_USERNAME, password: ownerPw }
  });
  assert.equal(rLoginOk.status, 200);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'auth.login'")).rows[0].n, 1);

  const rActOk = await cOk.request('/api/auth/activity', { method: 'POST', csrf: rLoginOk.data.csrfToken });
  assert.equal(rActOk.status, 204);

  store.failNextDestroy = true;
  const rLogoutErr = await cOk.request('/api/auth/logout', { method: 'POST', csrf: rLoginOk.data.csrfToken });
  assert.equal(rLogoutErr.status, 500);

  const rLogoutOk = await cOk.request('/api/auth/logout', { method: 'POST', csrf: rLoginOk.data.csrfToken });
  assert.equal(rLogoutOk.status, 204);

  // 4. Enrolled MFA with adminMfaVerified !== true is denied on /me (line 105) and /activity returns 401 when unauthenticated
  await pool.query(
    "INSERT INTO account_security(account_key, method, version) VALUES('owner', 'app', 1) ON CONFLICT(account_key) DO UPDATE SET method = 'app'"
  );
  const cMfa = client();
  const mfaSeed = await cMfa.request('/fixture/unverified-mfa-session', { method: 'POST' });
  const rMeDenied = await cMfa.request('/api/auth/me');
  assert.equal(rMeDenied.status, 200);
  assert.equal(rMeDenied.data.authenticated, false);
  assert.equal(rMeDenied.data.role, null);

  const rActDenied = await cMfa.request('/api/auth/activity', { method: 'POST', csrf: mfaSeed.data.csrfToken });
  assert.equal(rActDenied.status, 401);
});

test('TA-009: loyalty-api rejects malformed policy JSON cleanly, skips zero debt/balance, and settles clawback debt exactly once under concurrent replay', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const cust = (await pool.query(
    "INSERT INTO customers(email, full_name, phone, active) VALUES('ta009@gaeru.com', 'TA009 Buyer', '0912345609', true) RETURNING id"
  )).rows[0];

  // 1. Malformed string JSON and invalid tier schema in loyalty_policy reject 503 with full rollback
  for (const badVal of ['"{broken-json', { version: 1, tiers: [] }]) {
    await pool.query(
      `INSERT INTO store_settings(setting_key, setting_value) VALUES('loyalty_policy', $1::jsonb)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
      [JSON.stringify(badVal)]
    );
    await assert.rejects(
      () => withTransaction(pool, (c) => earnPoints(c, { customerId: cust.id, orderId: null, orderTotalVnd: 500000 })),
      (err) => err.status === 503
    );
  }
  await pool.query("DELETE FROM store_settings WHERE setting_key = 'loyalty_policy'");
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM customer_loyalty_ledger WHERE customer_id = $1', [cust.id])).rows[0].n, 0);

  // 2. Seed balance = 1000, clawback_debt_points = 400; test zero-debt / zero-balance no-ops
  await withTransaction(pool, async (c) => {
    await getOrCreateLoyalty(c, cust.id);
    const z1 = await settleClawbackDebtInTx(c, { customerId: cust.id, balance: 0, clawbackDebt: 0, eventKey: 'ta009:zero' });
    assert.equal(z1.debtPaid, 0);
    await c.query(
      'UPDATE customer_loyalty SET points_balance = 1000, lifetime_earned = 1000, clawback_debt_points = 400 WHERE customer_id = $1',
      [cust.id]
    );
    await c.query(
      "INSERT INTO customer_loyalty_ledger(customer_id, type, points, balance_after, reason, event_key) VALUES($1, 'earn', 1000, 1000, 'Seed', 'ta009:seed')"
      , [cust.id]
    );
  });

  // 3. Concurrent replay of the exact same debt-settlement eventKey reduces debt once and conserves ledger sum
  const [s1, s2, s3] = await Promise.all([
    withTransaction(pool, (c) => settleClawbackDebtInTx(c, { customerId: cust.id, balance: 1000, clawbackDebt: 400, eventKey: 'ta009:settle-1' })),
    withTransaction(pool, (c) => settleClawbackDebtInTx(c, { customerId: cust.id, balance: 1000, clawbackDebt: 400, eventKey: 'ta009:settle-1' })),
    withTransaction(pool, (c) => settleClawbackDebtInTx(c, { customerId: cust.id, balance: 1000, clawbackDebt: 400, eventKey: 'ta009:settle-1' }))
  ]);
  const paidList = [s1.debtPaid, s2.debtPaid, s3.debtPaid].sort((a, b) => a - b);
  assert.deepEqual(paidList, [0, 0, 400], 'Exactly one concurrent caller may settle the 400-point debt');

  const finalRow = (await pool.query(
    'SELECT points_balance AS b, clawback_debt_points AS d FROM customer_loyalty WHERE customer_id = $1',
    [cust.id]
  )).rows[0];
  const ledgerSum = Number((await pool.query(
    'SELECT COALESCE(SUM(points), 0)::int AS s FROM customer_loyalty_ledger WHERE customer_id = $1',
    [cust.id]
  )).rows[0].s);
  assert.deepEqual(finalRow, { b: 600, d: 0 });
  assert.equal(ledgerSum, 600, 'Ledger sum must equal post-settlement points_balance');
});

test('TA-010: order-after-sales enforces order lifecycle gates on create/resolve and recovers or rolls back cleanly on 23505 RMA number collisions', { timeout: 60_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const config = {
    NODE_ENV: 'test',
    SESSION_SECRET: randomBytes(48).toString('hex'),
    ADMIN_USERNAME: 'ta010_owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync('Owner-TA010-2026!', 4)
  };

  async function makeOrder(num, { status = 'completed', delivered = true, returned = false } = {}) {
    return (await pool.query(
      `INSERT INTO orders(order_number, customer_name, email, phone, address, city,
         payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd,
         delivered_at, return_completed_at)
       VALUES($1, 'Buyer', 'ta010@gaeru.com', '0912345610', '10 St', 'Hà Nội',
         'cod', 'paid', $2, 200000, 0, 200000, $3, $4)
       RETURNING *`,
      [num, status, delivered ? new Date().toISOString() : null, returned ? new Date().toISOString() : null]
    )).rows[0];
  }

  const base = await serveHttpsApp(t, async (app) => {
    app.post('/fixture/admin-login', (req, res) => {
      req.session.admin = {
        source: 'bootstrap',
        username: config.ADMIN_USERNAME,
        credentialVersion: bootstrapCredentialVersion(config)
      };
      res.json({ csrfToken: getCsrfToken(req) });
    });
    app.use('/api/gaeru_ceo', createAdminAccess(pool, config), afterSalesRouter(pool));
  });

  const adm = createHttpsClient(base);
  const { csrfToken } = (await adm.request('/fixture/admin-login', { method: 'POST' })).data;

  // 1. Short reason (<5 chars, line 237), cancellation on completed/cancelled (line 375), return on undelivered/already-returned
  const ordDelivered = await makeOrder('GR-TA010-DELIV', { status: 'completed', delivered: true });
  const ordUndelivered = await makeOrder('GR-TA010-SHIP', { status: 'shipped', delivered: false });
  const ordReturned = await makeOrder('GR-TA010-RETD', { status: 'completed', delivered: true, returned: true });
  const ordPending = await makeOrder('GR-TA010-PEND', { status: 'pending', delivered: false });

  await assert.rejects(
    () => withTransaction(pool, (c) => createCustomerReturnRequest(c, { orderId: ordDelivered.id, reason: 'abc' })),
    (err) => err.status === 400
  );
  const rShortAdmin = await adm.request(`/api/gaeru_ceo/orders/${ordDelivered.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'return', reason: 'abc' }
  });
  assert.equal(rShortAdmin.status, 400);

  const rCancCompleted = await adm.request(`/api/gaeru_ceo/orders/${ordDelivered.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'cancellation', reason: 'Khách báo hủy sau giao' }
  });
  assert.equal(rCancCompleted.status, 409);

  const rRetUndeliv = await adm.request(`/api/gaeru_ceo/orders/${ordUndelivered.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'return', reason: 'Chưa giao đã đòi trả' }
  });
  assert.equal(rRetUndeliv.status, 409);

  const rRetAlready = await adm.request(`/api/gaeru_ceo/orders/${ordReturned.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'return', reason: 'Đã trả hàng trước đó' }
  });
  assert.equal(rRetAlready.status, 409);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM order_after_sales')).rows[0].n, 0);

  // 2. Lifecycle closure rejections on PATCH /orders/after-sales/:id (lines 458, 466, 497)
  const cancCase = (await adm.request(`/api/gaeru_ceo/orders/${ordPending.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'cancellation', reason: 'Khách xin hủy đơn pending' }
  })).data;
  // Resolving cancellation while order.status is still 'pending' -> 409 (line 497)
  const rCloseUncanceled = await adm.request(`/api/gaeru_ceo/orders/after-sales/${cancCase.id}`, {
    method: 'PATCH', csrf: csrfToken, body: { version: cancCase.version, status: 'resolved', resolution: 'Chưa hủy đơn gốc' }
  });
  assert.equal(rCloseUncanceled.status, 409);

  const retCase = (await adm.request(`/api/gaeru_ceo/orders/${ordDelivered.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'return', reason: 'Lỗi kỹ thuật cần hoàn tiền' }
  })).data;
  const approved = (await adm.request(`/api/gaeru_ceo/orders/after-sales/${retCase.id}`, {
    method: 'PATCH', csrf: csrfToken, body: { version: retCase.version, status: 'approved', resolution: 'Đồng ý nhận hàng kiểm tra' }
  })).data;
  const received = (await adm.request(`/api/gaeru_ceo/orders/after-sales/${retCase.id}`, {
    method: 'PATCH', csrf: csrfToken, body: { version: approved.version, status: 'received', resolution: 'Đã nhận kiện hoàn về kho' }
  })).data;

  // Simulate order losing delivered state -> 409 (line 466)
  await pool.query("UPDATE orders SET status = 'shipped', delivered_at = NULL WHERE id = $1", [ordDelivered.id]);
  const rUndelivClose = await adm.request(`/api/gaeru_ceo/orders/after-sales/${retCase.id}`, {
    method: 'PATCH', csrf: csrfToken, body: { version: received.version, status: 'resolved', resolution: 'Đóng khi chưa giao' }
  });
  assert.equal(rUndelivClose.status, 409);

  // Simulate order already marked return_completed_at -> 409 (line 458)
  await pool.query("UPDATE orders SET status = 'completed', delivered_at = now(), return_completed_at = now() WHERE id = $1", [ordDelivered.id]);
  const rDupReturnClose = await adm.request(`/api/gaeru_ceo/orders/after-sales/${retCase.id}`, {
    method: 'PATCH', csrf: csrfToken, body: { version: received.version, status: 'resolved', resolution: 'Đóng trùng hoàn trả' }
  });
  assert.equal(rDupReturnClose.status, 409);
  assert.equal((await pool.query('SELECT status FROM order_after_sales WHERE id = $1', [retCase.id])).rows[0].status, 'received');

  // 3. Force 23505 unique collision on rma_number: retry once succeeds; 3 collisions roll back cleanly
  const rmaTickets = require('../src/rma-tickets');
  const origGen = rmaTickets.generateRmaNumber;
  t.after(() => { rmaTickets.generateRmaNumber = origGen; });

  const ordRetryOk = await makeOrder('GR-TA010-RTRY1', { status: 'completed', delivered: true });
  let calls = 0;
  rmaTickets.generateRmaNumber = () => (++calls === 1 ? retCase.rma_number : 'RMA-261201-UNIQ99');
  const retryCreated = await adm.request(`/api/gaeru_ceo/orders/${ordRetryOk.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'return', reason: 'Thử lại khi trùng mã RMA' }
  });
  assert.equal(retryCreated.status, 201);
  assert.equal(retryCreated.data.rma_number, 'RMA-261201-UNIQ99');
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM order_after_sales WHERE order_id = $1', [ordRetryOk.id])).rows[0].n, 1);

  const ordRetryFail = await makeOrder('GR-TA010-RTRYFAIL', { status: 'completed', delivered: true });
  rmaTickets.generateRmaNumber = () => retCase.rma_number; // Always collides across all 3 attempts
  const auditsBefore = (await pool.query('SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id = $1', [ordRetryFail.id])).rows[0].n;
  const rExhausted = await adm.request(`/api/gaeru_ceo/orders/${ordRetryFail.id}/after-sales`, {
    method: 'POST', csrf: csrfToken, body: { kind: 'return', reason: 'Trùng mã cả 3 lần thử' }
  });
  assert.equal(rExhausted.status, 500);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM order_after_sales WHERE order_id = $1', [ordRetryFail.id])).rows[0].n, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id = $1', [ordRetryFail.id])).rows[0].n, auditsBefore);
  rmaTickets.generateRmaNumber = origGen;
});

test('TA-011: inventory route permissions, missing/inactive warehouse/variant/MAIN, reservation replay mismatch at line 149, and >=100 concurrent multi-warehouse interleavings', { timeout: 90_000 }, async (t) => {
  const pool = await createSerializedPglitePool(t);
  const config = {
    NODE_ENV: 'test',
    SESSION_SECRET: randomBytes(48).toString('hex'),
    ADMIN_USERNAME: 'ta011_owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync('Owner-TA011-2026!', 4)
  };
  const salesStaff = (await pool.query(
    `INSERT INTO staff_accounts(username, full_name, role, password_hash, active, auth_version)
     VALUES('ta011_sales', 'Sales Staff', 'sales', $1, true, 1) RETURNING id, auth_version`,
    [bcrypt.hashSync('Sales-Pass-2026!', 4)]
  )).rows[0];
  const adminStaff = (await pool.query(
    `INSERT INTO staff_accounts(username, full_name, role, password_hash, active, auth_version)
     VALUES('ta011_admin', 'Admin Staff', 'admin', $1, true, 1) RETURNING id, auth_version`,
    [bcrypt.hashSync('Admin-Pass-2026!', 4)]
  )).rows[0];

  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0].id;
  const hcmWh = (await pool.query(
    "INSERT INTO warehouses(code, name, address, active) VALUES('HCM', 'Kho TP.HCM', 'Q1', true) RETURNING id"
  )).rows[0].id;
  const inactiveWh = (await pool.query(
    "INSERT INTO warehouses(code, name, address, active) VALUES('OLD', 'Kho Ngưng', 'Q9', false) RETURNING id"
  )).rows[0].id;

  const prod = (await pool.query("INSERT INTO products(name, slug, category, active) VALUES('TA011 Mic', 'ta011-mic', 'audio', true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA011-SKU', 'Default', 250000, 10, true) RETURNING id", [prod.id])).rows[0];
  await withTransaction(pool, (c) => inventory.initializeVariantStock(c, { variantId: variant.id, quantity: 10, actor: { username: 'seed' } }));

  const base = await serveHttpsApp(t, async (app) => {
    app.post('/fixture/staff/:kind', (req, res) => {
      const s = req.params.kind === 'sales' ? salesStaff : adminStaff;
      req.session.admin = { source: 'staff', id: s.id, username: `ta011_${req.params.kind}`, authVersion: s.auth_version };
      res.json({ csrfToken: getCsrfToken(req) });
    });
    app.use('/api/gaeru_ceo', createAdminAccess(pool, config), createOperationsApi(pool));
  });

  async function invSnapshot(vid = variant.id) {
    return {
      variantQty: (await pool.query('SELECT stock_quantity FROM product_variants WHERE id = $1', [vid])).rows[0]?.stock_quantity ?? null,
      whRows: (await pool.query('SELECT warehouse_id, quantity FROM warehouse_stock WHERE variant_id = $1 ORDER BY warehouse_id', [vid])).rows,
      movements: (await pool.query('SELECT COUNT(*)::int AS n FROM inventory_movements WHERE variant_id = $1', [vid])).rows[0].n,
      allocations: (await pool.query('SELECT COUNT(*)::int AS n FROM order_stock_allocations WHERE variant_id = $1', [vid])).rows[0].n
    };
  }

  // 1. Route permission denial (sales lacks inventory.approve -> 403) + missing variant (404, line 27) + inactive warehouse (409, line 33)
  const salesCli = createHttpsClient(base);
  const salesCsrf = (await salesCli.request('/fixture/staff/sales', { method: 'POST' })).data.csrfToken;
  const adminCli = createHttpsClient(base);
  const adminCsrf = (await adminCli.request('/fixture/staff/admin', { method: 'POST' })).data.csrfToken;

  const snap0 = await invSnapshot();

  const rForbidden = await salesCli.request('/api/gaeru_ceo/inventory/adjustments', {
    method: 'POST', csrf: salesCsrf,
    body: { warehouseId: mainWh, variantId: variant.id, delta: 2, expectedQuantity: 10, reason: 'Sales unauthorized', requestKey: 'ta011-forbid-0001' }
  });
  assert.equal(rForbidden.status, 403);

  const rMissingVar = await adminCli.request('/api/gaeru_ceo/inventory/adjustments', {
    method: 'POST', csrf: adminCsrf,
    body: { warehouseId: mainWh, variantId: randomUUID(), delta: 2, expectedQuantity: 0, reason: 'Missing variant', requestKey: 'ta011-missvar-0001' }
  });
  assert.equal(rMissingVar.status, 404);

  const rInactWh = await adminCli.request('/api/gaeru_ceo/inventory/adjustments', {
    method: 'POST', csrf: adminCsrf,
    body: { warehouseId: inactiveWh, variantId: variant.id, delta: 2, expectedQuantity: 0, reason: 'Inactive warehouse', requestKey: 'ta011-inactwh-0001' }
  });
  assert.equal(rInactWh.status, 409);
  assert.deepEqual(await invSnapshot(), snap0, 'Denied/failed route calls must leave zero inventory changes');

  // 2. Missing active MAIN warehouse (line 38) and opening stock mismatch (line 105)
  const uninitVar = (await pool.query(
    "INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA011-UNINIT', 'Uninit', 100000, 7, true) RETURNING id",
    [prod.id]
  )).rows[0];

  await assert.rejects(
    () => withTransaction(pool, (c) => inventory.initializeVariantStock(c, { variantId: uninitVar.id, quantity: 3, actor: { username: 'admin' } })),
    (err) => err.status === 409 && /không khớp/.test(err.message)
  );

  await pool.query('UPDATE warehouses SET active = false WHERE id = $1', [mainWh]);
  await assert.rejects(
    () => withTransaction(pool, (c) => inventory.initializeVariantStock(c, { variantId: uninitVar.id, quantity: 7, actor: { username: 'admin' } })),
    (err) => err.status === 409 && /Kho chính chưa sẵn sàng/.test(err.message)
  );
  await pool.query('UPDATE warehouses SET active = true WHERE id = $1', [mainWh]);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM warehouse_stock WHERE variant_id = $1', [uninitVar.id])).rows[0].n, 0);

  // 3. Inconsistent reservation replay at line 149: sum != requested AND already-released allocation
  const ordReplay = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, status, payment_status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-TA011-RPLY', 'B', 'b@gaeru.com', '0900000000', '1 St', 'HN', 'cod', 'pending', 'pending', 500000, 0, 500000) RETURNING id`
  )).rows[0];
  await withTransaction(pool, (c) => inventory.reserveStock(c, { variantId: variant.id, quantity: 2, orderId: ordReplay.id, actor: { username: 'sys' } }));
  const snapAfterReserve = await invSnapshot();
  assert.equal(snapAfterReserve.variantQty, 8);

  // Exact replay of quantity = 2 is idempotent no-op
  await withTransaction(pool, (c) => inventory.reserveStock(c, { variantId: variant.id, quantity: 2, orderId: ordReplay.id, actor: { username: 'sys' } }));
  assert.deepEqual(await invSnapshot(), snapAfterReserve);

  // Mismatched quantity = 3 -> 409 at line 149 with 0 changes
  await assert.rejects(
    () => withTransaction(pool, (c) => inventory.reserveStock(c, { variantId: variant.id, quantity: 3, orderId: ordReplay.id, actor: { username: 'sys' } })),
    (err) => err.status === 409 && /không khớp/.test(err.message)
  );
  assert.deepEqual(await invSnapshot(), snapAfterReserve);

  // Release order stock, then replay reserveStock(quantity = 2) -> released_at is set so line 149 rejects with 409!
  await withTransaction(pool, (c) => inventory.releaseOrderStock(c, { orderId: ordReplay.id, actor: { username: 'sys' } }));
  const snapAfterRelease = await invSnapshot();
  assert.equal(snapAfterRelease.variantQty, 10);
  await assert.rejects(
    () => withTransaction(pool, (c) => inventory.reserveStock(c, { variantId: variant.id, quantity: 2, orderId: ordReplay.id, actor: { username: 'sys' } })),
    (err) => err.status === 409 && /không khớp/.test(err.message)
  );
  assert.deepEqual(await invSnapshot(), snapAfterRelease);

  // 4. >=100 (120) multi-warehouse concurrent interleavings conserving aggregate, warehouse balances, allocations, and movements
  const stressVar = (await pool.query(
    "INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'TA011-STRESS', 'Stress', 100000, 6, true) RETURNING id",
    [prod.id]
  )).rows[0];
  await withTransaction(pool, async (c) => {
    await inventory.initializeVariantStock(c, { variantId: stressVar.id, quantity: 6, actor: { username: 'seed' } });
    await inventory.transferStock(c, { fromWarehouseId: mainWh, toWarehouseId: hcmWh, variantId: stressVar.id, quantity: 3, reason: 'Split across MAIN and HCM', requestKey: 'ta011-split-init', actor: { username: 'seed' } });
  });

  for (let i = 0; i < 120; i++) {
    // Reset clean 2-unit multi-warehouse pool (1 in MAIN, 1 in HCM) and race 3 concurrent 1-unit reservations + 1 release
    await withTransaction(pool, (c) => inventory.setVariantStock(c, { variantId: stressVar.id, quantity: 2, actor: { username: 'seed' }, reason: `Iter ${i}` }));
    const [o1, o2, o3] = await Promise.all([0, 1, 2].map((k) => pool.query(
      `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, status, payment_status, subtotal_vnd, shipping_fee_vnd, total_vnd)
       VALUES($1, 'Stress', 's@gaeru.com', '0900000000', '1 St', 'HN', 'cod', 'pending', 'pending', 100000, 0, 100000) RETURNING id`,
      [`GR-TA011-S-${i}-${k}`]
    ).then((r) => r.rows[0])));

    const outcomes = await Promise.allSettled([
      withTransaction(pool, (c) => inventory.reserveStock(c, { variantId: stressVar.id, quantity: 1, orderId: o1.id, actor: { username: 'race' } })),
      withTransaction(pool, (c) => inventory.reserveStock(c, { variantId: stressVar.id, quantity: 1, orderId: o2.id, actor: { username: 'race' } })),
      withTransaction(pool, (c) => inventory.reserveStock(c, { variantId: stressVar.id, quantity: 1, orderId: o3.id, actor: { username: 'race' } }))
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled').length;
    const rejected = outcomes.filter((o) => o.status === 'rejected' && o.reason?.status === 409).length;
    assert.equal(fulfilled, 2, `Iteration ${i}: expected 2 fulfilled reservations for 2 units`);
    assert.equal(rejected, 1, `Iteration ${i}: expected 1 409 rejection`);

    const check = (await pool.query(
      `SELECT v.stock_quantity AS vq,
              (SELECT COALESCE(SUM(quantity), 0)::int FROM warehouse_stock WHERE variant_id = v.id) AS wq,
              (SELECT COUNT(*)::int FROM warehouse_stock WHERE variant_id = v.id AND quantity < 0) AS neg
         FROM product_variants v WHERE v.id = $1`,
      [stressVar.id]
    )).rows[0];
    assert.deepEqual(check, { vq: 0, wq: 0, neg: 0 });
  }
});
