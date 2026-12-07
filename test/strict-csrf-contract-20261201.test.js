'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const session = require('express-session');
const { PGlite } = require('@electric-sql/pglite');
const { getCsrfToken, requireCsrf } = require('../src/security');
const { createCustomerOAuthRouter } = require('../src/customer-oauth');
const { createTrackingApi } = require('../src/tracking-api');
const { createRmaApi, hashRmaToken } = require('../src/rma-tickets');
const { migrateDatabase } = require('../src/migrate');

async function serve(t, setupFn, { withSession = true, urlencoded = false } = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(rateLimit({ windowMs: 60_000, limit: 2000 }));
  if (urlencoded) app.use(express.urlencoded({ extended: false, limit: '32kb' }));
  else app.use(express.json());
  if (withSession) {
    app.use(session({
      name: 'strict.fixture.sid',
      secret: randomBytes(48).toString('hex'),
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'lax', secure: true }
    }));
  }
  await setupFn(app);
  app.use((error, _req, res, _next) => {
    const status = Number(error?.status) || 500;
    res.status(status).json({ error: status < 500 ? String(error?.message || 'Request rejected') : 'Internal Server Error' });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

function client(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(path, { method = 'GET', body, csrf, headers = {} } = {}) {
      const response = await fetch(base + path, {
        method, redirect: 'manual',
        headers: { 'X-Forwarded-Proto': 'https', Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(typeof csrf === 'string' ? { 'X-CSRF-Token': csrf } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined
      });
      const assigned = response.headers.getSetCookie().find(value => value.startsWith('strict.fixture.sid='));
      if (assigned) cookie = assigned.split(';')[0];
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: response.status, data, headers: response.headers };
    }
  };
}

test('CSRF contract: real cookie sessions bind tokens and revoke old-session authority', { timeout: 30000 }, async t => {
  let writes = 0;
  const base = await serve(t, async app => {
    app.get('/fixture/token', (req, res) => res.json({ csrfToken: getCsrfToken(req) }));
    app.post('/fixture/write', requireCsrf, (_req, res) => { writes++; res.sendStatus(204); });
    app.post('/fixture/rotate', requireCsrf, (req, res, next) => {
      req.session.regenerate(error => error ? next(error) : res.json({ csrfToken: getCsrfToken(req) }));
    });
  });
  const a = client(base), b = client(base);
  const tokenA = (await a.request('/fixture/token')).data.csrfToken;
  const tokenB = (await b.request('/fixture/token')).data.csrfToken;
  assert.equal(tokenA.length, 64); assert.equal(tokenB.length, 64); assert.notEqual(tokenA, tokenB);
  const negative = [
    ['missing header', a, {}],
    ['wrong token with equal byte length', a, { csrf: '0'.repeat(64) }],
    ['token from a different session', a, { csrf: tokenB }],
    ['other cookie with the original token', b, { csrf: tokenA }],
    ['body token cannot replace the required header', a, { body: { _csrf: tokenA } }],
    ['cross-origin request without token', a, { headers: { Origin: 'https://untrusted.example.invalid', 'Sec-Fetch-Site': 'cross-site' } }],
    ['valid token without its cookie', a, { csrf: tokenA, headers: { Cookie: '' } }]
  ];
  for (const [name, browser, options] of negative) await t.test(name, async () => {
    const response = await browser.request('/fixture/write', { method: 'POST', ...options });
    assert.equal(response.status, 403); assert.equal(writes, 0);
  });
  await t.test('matching cookie and header are a positive control', async () => {
    assert.equal((await a.request('/fixture/write', { method: 'POST', csrf: tokenA })).status, 204);
    assert.equal(writes, 1);
  });
  const oldCookie = a.cookie;
  const rotated = await a.request('/fixture/rotate', { method: 'POST', csrf: tokenA });
  assert.equal(rotated.status, 200);
  const newToken = rotated.data.csrfToken;
  assert.notEqual(newToken, tokenA); assert.notEqual(a.cookie, oldCookie);
  const rotatedCookie = a.cookie;
  await t.test('old token is rejected with both the new and destroyed cookie', async () => {
    assert.equal((await a.request('/fixture/write', { method: 'POST', csrf: tokenA })).status, 403);
    assert.equal((await a.request('/fixture/write', { method: 'POST', csrf: tokenA, headers: { Cookie: oldCookie } })).status, 403);
    assert.equal(writes, 1);
  });
  await t.test('matching rotated cookie and new token remain usable', async () => {
    assert.equal((await a.request('/fixture/write', { method: 'POST', csrf: newToken, headers: { Cookie: rotatedCookie } })).status, 204);
    assert.equal(writes, 2);
  });
  await t.test('new token cannot authorize another fresh session', async () => {
    const stranger = client(base);
    assert.equal((await stranger.request('/fixture/write', { method: 'POST', csrf: newToken })).status, 403);
    assert.equal(writes, 2);
  });
});

test('GIS contract: invalid double-submit fields stop before token verification and identity writes', { timeout: 30000 }, async t => {
  let verifierCalls = 0, transactionCalls = 0, identityWrites = 0;
  const pool = {
    async query(sql) {
      if (!/^\s*SELECT\b/i.test(sql) && !/\bsecurity_rate_limits\b/i.test(sql)) identityWrites++;
      return { rows: [] };
    },
    async connect() { transactionCalls++; throw Error('Unexpected identity transaction in GIS rejection fixture'); }
  };
  const oauthClient = { async verifyIdToken() { verifierCalls++; throw Error('Synthetic verifier rejection'); } };
  const router = createCustomerOAuthRouter(pool, { config: { GOOGLE_CLIENT_ID: 'isolated-client' }, oauthClient });
  const base = await serve(t, async app => {
    // These are the actual exported callback handler and router route, without a
    // live Google client or application/production database.
    app.post('/auth/google', rateLimit({ windowMs: 60_000, limit: 1000 }), router.handleRedirectCallback);
    app.use('/api/customer-auth/oauth', router);
  }, { withSession: false, urlencoded: true });
  const token = 'gis-csrf-' + randomBytes(24).toString('hex');
  const cases = [
    ['both fields absent', '', [['credential', 'synthetic-credential']]],
    ['cookie absent', '', [['credential', 'synthetic-credential'], ['g_csrf_token', token]]],
    ['body field absent', 'g_csrf_token=' + token, [['credential', 'synthetic-credential']]],
    ['different tokens with equal length', 'g_csrf_token=' + token, [['credential', 'synthetic-credential'], ['g_csrf_token', 'x'.repeat(token.length)]]],
    ['unequal byte lengths', 'g_csrf_token=' + token, [['credential', 'synthetic-credential'], ['g_csrf_token', token + 'x']]],
    ['repeated body fields become an invalid array', 'g_csrf_token=' + token, [['credential', 'synthetic-credential'], ['g_csrf_token', token], ['g_csrf_token', token]]],
    ['empty fields', 'g_csrf_token=', [['credential', 'synthetic-credential'], ['g_csrf_token', '']]]
  ];
  for (const route of ['/auth/google', '/api/customer-auth/oauth/google-callback']) {
    for (const [name, cookie, entries] of cases) await t.test(route + ': ' + name, async () => {
      const response = await fetch(base + route, { method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie }, body: new URLSearchParams(entries) });
      assert.equal(response.status, 403); await response.text();
      assert.equal(verifierCalls, 0); assert.equal(transactionCalls, 0); assert.equal(identityWrites, 0);
    });
  }
  await t.test('matching fields reach the injected verifier as a positive control', async () => {
    const response = await fetch(base + '/auth/google', { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: 'g_csrf_token=' + token },
      body: new URLSearchParams({ credential: 'synthetic-credential', g_csrf_token: token }) });
    assert.equal(response.status, 401); await response.text();
    assert.equal(verifierCalls, 1); assert.equal(transactionCalls, 0); assert.equal(identityWrites, 0);
  });
});

async function commerceFixture(t) {
  const db = await PGlite.create();
  // Register database cleanup after HTTP teardown registered by serve(t, ...).
  const closeDb = () => db.close();
  let dbCloseArmed = true;
  t.after(async () => { if (dbCloseArmed) await closeDb(); });
  const meter = { writes: 0, transactions: 0 };
  async function query(sql, values) {
    if (/^\s*(?:INSERT|UPDATE|DELETE|MERGE|WITH)\b/i.test(sql) && !/\bsecurity_rate_limits\b/i.test(sql)) meter.writes++;
    if (/^\s*BEGIN\b/i.test(sql)) meter.transactions++;
    const result = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...result, rows: result?.rows || [], rowCount: result?.affectedRows ?? result?.rows?.length ?? 0 };
  }
  const pool = { query, async connect() { return { query, release() {} }; } };
  await migrateDatabase(pool);
  const members = {};
  for (const who of ['owner', 'other']) members[who] = (await query(
    'INSERT INTO customers(email,full_name,phone,active) VALUES($1,$2,$3,true) RETURNING id,email',
    [who + '@strict.example.invalid', 'Synthetic ' + who, who === 'owner' ? '0912345678' : '0987654321'])).rows[0];
  async function order(number) {
    return (await query(`INSERT INTO orders(order_number,customer_id,customer_name,email,phone,address,city,
      payment_method,payment_status,status,subtotal_vnd,shipping_fee_vnd,total_vnd,delivered_at)
      VALUES($1,$2,'Synthetic Owner',$3,'0912345678','Synthetic Street','Hà Nội','cod','paid','completed',100000,0,100000,now()-interval '1 hour') RETURNING *`,
    [number, members.owner.id, members.owner.email])).rows[0];
  }
  const trackingOrder = await order('STRICT-CSRF-TRACKING'), rmaOrder = await order('STRICT-CSRF-RMA');
  const capability = randomBytes(24).toString('hex'), capabilityHash = hashRmaToken(capability);
  const rma = (await query(`INSERT INTO order_after_sales(order_id,kind,status,reason,rma_number,rma_token,rma_token_hash,return_type)
    VALUES($1,'return','approved','Synthetic faulty item','RMA-261201-CSRF',$2,$3,'exchange') RETURNING *`,
  [rmaOrder.id, 'sha256:' + capabilityHash, capabilityHash])).rows[0];
  const base = await serve(t, async app => {
    app.get('/fixture/session/:who', (req, res) => {
      const member = members[req.params.who];
      if (!member) return res.sendStatus(404);
      // This fixture establishes synthetic ownership; it does not claim to test
      // the login/MFA pipeline. Business routers and their guards remain intact.
      req.session.customer = { id: member.id, email: member.email };
      res.json({ csrfToken: getCsrfToken(req) });
    });
    app.use('/api', createTrackingApi(pool));
    app.use('/api', createRmaApi(pool).publicApi);
  });
  dbCloseArmed = false;
  t.after(closeDb);
  const owner = client(base), other = client(base), guest = client(base);
  const ownerToken = (await owner.request('/fixture/session/owner')).data.csrfToken;
  const otherToken = (await other.request('/fixture/session/other')).data.csrfToken;
  async function snapshot() {
    const state = {};
    for (const table of ['orders', 'order_after_sales', 'audit_events']) state[table] = (await query('SELECT row_to_json(t) AS row FROM ' + table + ' t ORDER BY id')).rows;
    return state;
  }
  return { query, meter, members, owner, other, guest, ownerToken, otherToken, trackingOrder, rma, capability, snapshot };
}

test('Tracking/RMA contract: member CSRF and capability authority are independent and fail closed', { timeout: 60000 }, async t => {
  const f = await commerceFixture(t);
  async function denied(name, browser, path, options, expected = 403, beforeTransaction = false) {
    await t.test(name, async () => {
      const before = await f.snapshot(); f.meter.writes = 0; f.meter.transactions = 0;
      const response = await browser.request(path, { method: 'POST', ...options });
      assert.equal(response.status, expected, JSON.stringify(response.data));
      assert.equal(f.meter.writes, 0, 'rejected request must not execute business SQL writes');
      if (beforeTransaction) assert.equal(f.meter.transactions, 0, 'CSRF rejection precedes the business transaction');
      assert.deepEqual(await f.snapshot(), before, 'orders, RMA cases and audit events are unchanged');
    });
  }
  const path = '/api/tracking/return-request';
  const body = { orderNumber: f.trackingOrder.order_number, challenge: '0912345678', reason: 'Synthetic faulty item' };
  await denied('tracking: guest cannot mutate a member order with its phone challenge', f.guest, path, { body });
  await denied('tracking: another member cannot mutate the owner order with its own valid CSRF', f.other, path, { body, csrf: f.otherToken });
  await denied('tracking: owner without header is rejected before transaction', f.owner, path, { body }, 403, true);
  await denied('tracking: owner wrong header is rejected before transaction', f.owner, path, { body, csrf: 'invalid-csrf' }, 403, true);
  await denied('tracking: token from another real session is rejected before transaction', f.owner, path, { body, csrf: f.otherToken }, 403, true);
  await denied('tracking: cross-origin without header cannot create a case', f.owner, path, { body, headers: { Origin: 'https://untrusted.example.invalid', 'Sec-Fetch-Site': 'cross-site' } }, 403, true);
  await denied('tracking: body-only token cannot replace header', f.owner, path, { body: { ...body, _csrf: f.ownerToken } }, 403, true);
  await denied('tracking: valid owner/header do not bypass the order challenge', f.owner, path, { body: { ...body, challenge: 'wrong@example.invalid' }, csrf: f.ownerToken }, 404, true);
  await t.test('tracking: matching owner, challenge and token really create one audited return case', async () => {
    const response = await f.owner.request(path, { method: 'POST', body, csrf: f.ownerToken });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    assert.equal((await f.query('SELECT count(*)::int AS n FROM order_after_sales WHERE order_id=$1', [f.trackingOrder.id])).rows[0].n, 1);
    assert.equal((await f.query("SELECT count(*)::int AS n FROM audit_events WHERE entity_id=$1 AND action='order.after_sales.create'", [f.trackingOrder.id])).rows[0].n, 1);
  });
  const rmaPath = '/api/rma/' + f.rma.rma_number + '/inbound';
  const lookupPath = '/api/rma/' + f.rma.rma_number + '/lookup';
  await denied('RMA lookup: session-authorized POST requires a matching CSRF token', f.owner, lookupPath, { body: {} });
  await denied('RMA lookup: session token does not grant access to another member', f.other, lookupPath, { csrf: f.otherToken, body: {} });
  await t.test('RMA lookup allows owner CSRF for POST, owner GET, and separate guest capability', async () => {
    const ownerPost = await f.owner.request(lookupPath, { method: 'POST', csrf: f.ownerToken, body: {} });
    const ownerGet = await f.owner.request('/api/rma/' + f.rma.rma_number);
    const guestPost = await f.guest.request(lookupPath, { method: 'POST', body: { token: f.capability } });
    for (const response of [ownerPost, ownerGet, guestPost]) {
      assert.equal(response.status, 200);
      assert.equal(response.data.rma.rmaNumber, f.rma.rma_number);
    }
  });
  const inbound = { inboundCarrier: 'Synthetic Courier', inboundTrackingNumber: 'SYNTHETIC123' };
  await denied('RMA: owner without capability must provide CSRF before transaction', f.owner, rmaPath, { body: inbound }, 403, true);
  await denied('RMA: owner cannot use the other session token', f.owner, rmaPath, { body: inbound, csrf: f.otherToken }, 403, true);
  await denied('RMA: other member with valid own CSRF cannot use owner fallback', f.other, rmaPath, { body: inbound, csrf: f.otherToken });
  await denied('RMA: guest phone does not authorize a member order', f.guest, rmaPath, { body: { ...inbound, phone: '0912345678' } });
  await denied('RMA: invalid body capability cannot fall back to owner cookie even with valid CSRF', f.owner, rmaPath, { body: { ...inbound, token: 'invalid-capability' }, csrf: f.ownerToken });
  await denied('RMA: invalid header capability cannot fall back to owner cookie', f.owner, rmaPath, { body: inbound, csrf: f.ownerToken, headers: { 'X-RMA-Token': 'invalid-capability' } });
  await denied('RMA: query capability is rejected with 400 before transaction and cannot fall back to owner cookie', f.owner, rmaPath + '?token=invalid-capability', { body: inbound, csrf: f.ownerToken }, 400, true);
  await denied('RMA: invalid body token takes priority over a valid capability header', f.owner, rmaPath, { body: { ...inbound, token: 'invalid-capability' }, headers: { 'X-RMA-Token': f.capability } });
  await t.test('RMA: owner with matching CSRF and no capability updates the audited row', async () => {
    const before = (await f.query('SELECT version FROM order_after_sales WHERE id=$1', [f.rma.id])).rows[0];
    const response = await f.owner.request(rmaPath, { method: 'POST', body: inbound, csrf: f.ownerToken });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const after = (await f.query('SELECT version,inbound_tracking_number FROM order_after_sales WHERE id=$1', [f.rma.id])).rows[0];
    assert.equal(after.version, before.version + 1); assert.equal(after.inbound_tracking_number, inbound.inboundTrackingNumber);
    assert.equal((await f.query("SELECT actor_source FROM audit_events WHERE entity_id=$1 AND action='rma.inbound.update' ORDER BY created_at DESC LIMIT 1", [f.rma.id])).rows[0].actor_source, 'customer');
  });
  await t.test('RMA: valid hashed capability is independent authority for a guest without session CSRF', async () => {
    const response = await f.guest.request(rmaPath, { method: 'POST', body: { ...inbound, inboundTrackingNumber: 'CAPABILITY456' }, headers: { 'X-RMA-Token': f.capability } });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal((await f.query('SELECT inbound_tracking_number FROM order_after_sales WHERE id=$1', [f.rma.id])).rows[0].inbound_tracking_number, 'CAPABILITY456');
    assert.equal((await f.query("SELECT actor_source FROM audit_events WHERE entity_id=$1 AND action='rma.inbound.update' ORDER BY created_at DESC LIMIT 1", [f.rma.id])).rows[0].actor_source, 'rma_token');
  });
  await denied('RMA: invalid token still cannot use owner fallback after successful writes', f.owner, rmaPath, { body: { ...inbound, token: 'invalid-capability' }, csrf: f.ownerToken });
});
