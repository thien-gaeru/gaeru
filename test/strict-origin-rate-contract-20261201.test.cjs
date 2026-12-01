'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { PGlite } = require('@electric-sql/pglite');
const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');

const digest = value => createHash('sha256').update(value).digest('hex');
const rateKey = (prefix, ip) => prefix + ':' + digest(ip);

async function fixture(t) {
  const db = await PGlite.create(), servers = [];
  t.after(async () => {
    for (const server of servers) {
      if (!server.listening) continue;
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    await db.close();
  });
  let queue = Promise.resolve();
  async function acquire() {
    const previous = queue; let release;
    queue = new Promise(resolve => { release = resolve; });
    await previous; return release;
  }
  const businessWrites = [];
  async function query(sql, values) {
    if (/^\s*(?:INSERT|UPDATE|DELETE|MERGE|WITH)\b/i.test(sql) && !/\bsecurity_rate_limits\b/i.test(sql)) businessWrites.push(sql);
    const result = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...result, rows: result?.rows || [], rowCount: result?.affectedRows ?? result?.rows?.length ?? 0 };
  }
  const pool = {
    async query(sql, values) { const release = await acquire(); try { return await query(sql, values); } finally { release(); } },
    async connect() { const release = await acquire(); return { query, release }; }
  };
  await migrateDatabase(pool); businessWrites.length = 0;
  const calls = { google: 0, mail: 0 }, stats = { httpRequests: 0 };
  const secret = randomBytes(48).toString('hex');
  const config = { NODE_ENV: 'production', SESSION_SECRET: randomBytes(48).toString('hex'),
    AUTH_ENCRYPTION_KEY: randomBytes(48).toString('hex'), ADMIN_USERNAME: 'synthetic-owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync('Synthetic-owner-password', 4), PUBLIC_BASE_URL: 'https://example.invalid',
    GOOGLE_CLIENT_ID: 'synthetic-client', CLOUDFLARE_ORIGIN_AUTH_SECRET: secret,
    REQUIRE_CLOUDFLARE_ORIGIN_AUTH: true, TRUST_CLOUDFLARE_LOOPBACK: true,
    TRUST_LOCAL_X_FORWARDED_FOR: false };
  function application(overrides = {}) {
    const app = createApp({ pool, config: { ...config, ...overrides }, sessionStore: new session.MemoryStore(),
      customerMailer: { async sendMail() { calls.mail++; throw Error('Unexpected synthetic mail delivery'); } },
      oauthClient: { async verifyIdToken() { calls.google++; throw Error('Unexpected synthetic Google verification'); } } });
    // Observe the actual normalizer after all earlier middleware, without
    // replacing it or adding a production debug route to application source.
    app.get('/__strict-ip', (req, res) => res.json({ ip: req.ip,
      forwardedFor: req.headers['x-forwarded-for'] || null,
      cfConnectingIp: req.headers['cf-connecting-ip'] || null,
      originAuthHeaderPresent: Object.hasOwn(req.headers, 'x-gaeru-origin-auth') }));
    const stack = app.router.stack, probe = stack.pop();
    const health = stack.findIndex(layer => layer.route?.path === '/health');
    assert(health > 0); stack.splice(health, 0, probe);
    return app;
  }
  async function listen(app, host = '127.0.0.1') {
    const server = app.listen(0, host); servers.push(server);
    await once(server, 'listening');
    return 'http://' + (host === '::1' ? '[::1]' : host) + ':' + server.address().port;
  }
  const apps = Array.from({ length: 4 }, () => application()), bases = [];
  for (const app of apps) bases.push(await listen(app));
  function trusted(ip) {
    return { 'CF-Connecting-IP': ip, 'CF-Ray': '0123456789abcdef-SIN',
      'X-GAERU-Origin-Auth': secret, 'X-Forwarded-Proto': 'https' };
  }
  async function request(base, path, { headers = {}, body, method = 'GET' } = {}) {
    stats.httpRequests++;
    const response = await fetch(base + path, { method, redirect: 'manual',
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined });
    const text = await response.text(); let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, headers: response.headers };
  }
  async function clients(ipHeaders) {
    const list = [];
    for (const base of bases) {
      const response = await request(base, '/api/csrf', { headers: ipHeaders });
      assert.equal(response.status, 200, JSON.stringify(response.data));
      const cookie = response.headers.getSetCookie().find(value => value.startsWith('__Host-gaeru.sid='));
      assert(cookie, 'production cookie must be set through the explicit trusted HTTPS proxy fixture');
      list.push({ base, token: response.data.csrfToken, cookie: cookie.split(';')[0] });
    }
    return list;
  }
  async function post(browser, path, body, headers) {
    return request(browser.base, path, { method: 'POST', body,
      headers: { ...headers, Cookie: browser.cookie, 'X-CSRF-Token': browser.token } });
  }
  async function row(prefix, ip) {
    return (await pool.query('SELECT hits FROM security_rate_limits WHERE key=$1', [rateKey(prefix, ip)])).rows[0];
  }
  async function assertNoBusinessSideEffects() {
    assert.equal(businessWrites.length, 0, 'only security counters may be written by these rejected requests');
    for (const table of ['customers', 'orders', 'audit_events', 'order_email_outbox']) assert.equal(
      (await pool.query('SELECT count(*)::int AS n FROM ' + table)).rows[0].n, 0, table + ' remains empty');
    assert.deepEqual(calls, { google: 0, mail: 0 });
  }
  return { apps, bases, application, listen, request, clients, post, row, pool, trusted, secret, assertNoBusinessSideEffects, stats };
}

test('Origin/rate contract: production configuration normalizes peers before shared authentication limits', { timeout: 60000 }, async t => {
  assert.notEqual(process.env.NODE_ENV, 'test', 'raised test-mode limits must not be used');
  const f = await fixture(t), base = f.bases[0];
  const cf = ip => ({ 'CF-Connecting-IP': ip, 'CF-Ray': '0123456789abcdef-SIN' });
  const cases = [
    ['direct IPv4 peer', {}, '127.0.0.1'],
    ['missing origin secret strips CF and XFF claims', { ...cf('198.51.100.11'), 'X-Forwarded-For': '203.0.113.91' }, '127.0.0.1'],
    ['wrong equal-length secret strips claims', { ...cf('198.51.100.11'), 'X-GAERU-Origin-Auth': (f.secret[0] === 'f' ? 'e' : 'f') + f.secret.slice(1) }, '127.0.0.1'],
    ['wrong short secret strips claims', { ...cf('198.51.100.11'), 'X-GAERU-Origin-Auth': 'wrong' }, '127.0.0.1'],
    ['authenticated CF IPv4 is honored', f.trusted('198.51.100.12'), '198.51.100.12'],
    ['authenticated CF overrides an injected XFF chain', { ...f.trusted('198.51.100.13'), 'X-Forwarded-For': '203.0.113.90, 203.0.113.91' }, '198.51.100.13'],
    ['correct secret cannot bless an invalid CF-Ray', { ...f.trusted('198.51.100.14'), 'CF-Ray': 'invalid-ray' }, '127.0.0.1'],
    ['correct secret cannot bless a non-IP CF value', f.trusted('invalid-client'), '127.0.0.1'],
    ['authenticated IPv6 CF client is honored', f.trusted('2001:db8:abcd:1200::1'), '2001:db8:abcd:1200::1'],
    ['XFF alone is untrusted in default production CF mode', { 'X-Forwarded-For': '203.0.113.92' }, '127.0.0.1']
  ];
  for (const [name, headers, expected] of cases) await t.test(name, async () => {
    const response = await f.request(base, '/__strict-ip', { headers });
    assert.equal(response.status, 200, JSON.stringify(response.data)); assert.equal(response.data.ip, expected);
    assert.equal(response.data.originAuthHeaderPresent, false, 'origin secret is stripped before downstream handlers');
    if (expected === '127.0.0.1') assert.equal(response.data.forwardedFor, null);
  });
  await t.test('credential checks share the TCP peer budget before forwarded IPs are used', async () => {
    const limited = await f.listen(f.application({ CLOUDFLARE_ORIGIN_AUTH_RATE_LIMIT: 2 }));
    for (const ip of ['198.51.100.21', '198.51.100.22']) {
      const accepted = await f.request(limited, '/__strict-ip', { headers: f.trusted(ip) });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.data.ip, ip);
    }
    const rejected = await f.request(limited, '/__strict-ip', { headers: f.trusted('198.51.100.23') });
    assert.equal(rejected.status, 429);
    assert.equal(rejected.data.code, 'ORIGIN_AUTH_RATE_LIMITED');
    const direct = await f.request(limited, '/__strict-ip');
    assert.equal(direct.status, 200);
    assert.equal(direct.data.ip, '127.0.0.1');
  });
  await t.test('explicit local-XFF trust uses only the rightmost valid hop and ignores CF claims', async () => {
    const xffBase = await f.listen(f.application({ TRUST_LOCAL_X_FORWARDED_FOR: true, TRUST_CLOUDFLARE_LOOPBACK: false }));
    const accepted = await f.request(xffBase, '/__strict-ip', { headers: { ...f.trusted('198.51.100.15'), 'X-Forwarded-For': '198.51.100.90, 203.0.113.93' } });
    assert.equal(accepted.status, 200); assert.equal(accepted.data.ip, '203.0.113.93');
    assert.equal(accepted.data.cfConnectingIp, null); assert.equal(accepted.data.originAuthHeaderPresent, false);
    const invalid = await f.request(xffBase, '/__strict-ip', { headers: { 'X-Forwarded-For': '198.51.100.90, invalid-last-hop' } });
    assert.equal(invalid.status, 200); assert.equal(invalid.data.ip, '127.0.0.1'); assert.equal(invalid.data.forwardedFor, null);
  });
  await t.test('actual IPv6 loopback socket preserves the same origin-auth boundary', async current => {
    let ipv6;
    try { ipv6 = await f.listen(f.apps[0], '::1'); }
    catch (error) {
      if (['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'].includes(error.code)) return current.skip('Host does not provide IPv6 loopback: ' + error.code);
      throw error;
    }
    const denied = await f.request(ipv6, '/__strict-ip', { headers: cf('2001:db8:abcd:1200::2') });
    assert.equal(denied.status, 200); assert.equal(denied.data.ip, '::1'); assert.equal(denied.data.originAuthHeaderPresent, false);
    const accepted = await f.request(ipv6, '/__strict-ip', { headers: f.trusted('2001:db8:abcd:1200::2') });
    assert.equal(accepted.status, 200); assert.equal(accepted.data.ip, '2001:db8:abcd:1200::2'); assert.equal(accepted.data.originAuthHeaderPresent, false);
  });
  await t.test('four independent app instances share the ten-attempt admin budget, including concurrent arrivals', async () => {
    const ip = '198.51.100.41', headers = f.trusted(ip), browsers = await f.clients(headers);
    const invalid = { username: 'absent-owner-fixture', password: 'Invalid-synthetic-password' };
    for (let n = 0; n < 8; n++) assert.equal((await f.post(browsers[n % 4], '/api/auth/login', invalid, headers)).status, 401);
    const burst = await Promise.all(browsers.map(browser => f.post(browser, '/api/auth/login', invalid, headers)));
    assert.equal(burst.filter(response => response.status === 401).length, 2);
    assert.equal(burst.filter(response => response.status === 429).length, 2);
    for (const response of burst.filter(response => response.status === 429)) assert.match(response.data.error, /Quá nhiều lần đăng nhập/);
    assert.equal((await f.row('admin-login', ip)).hits, 12);
    t.diagnostic(JSON.stringify({ contract: 'shared-admin', instances: 4, initialAllowed: 8, concurrentStatuses: burst.map(response => response.status), actualCounterHits: (await f.row('admin-login', ip)).hits }));
    const otherIp = '198.51.100.42', otherHeaders = f.trusted(otherIp), other = await f.clients(otherHeaders);
    assert.equal((await f.post(other[0], '/api/auth/login', invalid, otherHeaders)).status, 401);
    assert.equal((await f.row('admin-login', otherIp)).hits, 1, 'a distinct verified IPv4 address has its own budget');
  });
  await t.test('customer login, registration and reset completion share one production budget across four instances', async () => {
    const ip = '198.51.100.43', headers = f.trusted(ip), browsers = await f.clients(headers);
    const paths = ['/api/customer-auth/login', '/api/customer-auth/register', '/api/customer-auth/password-reset/complete'];
    async function attempt(n) {
      const route = paths[n % paths.length], body = route.endsWith('/login') ? { email: 'absent@synthetic.example.invalid', password: 'Invalid-synthetic-password' } : {};
      const response = await f.post(browsers[n % 4], route, body, headers);
      if (response.status !== 429) assert.equal(response.status, route.endsWith('/login') ? 401 : 400, route + ': ' + JSON.stringify(response.data));
      return response;
    }
    const responses = [];
    for (let n = 0; n < 9; n++) responses.push(await attempt(n));
    responses.push(...await Promise.all([9, 10, 11, 12].map(attempt)));
    assert.equal(responses.filter(response => response.status !== 429).length, 10);
    assert.equal(responses.filter(response => response.status === 429).length, 3);
    for (const response of responses.filter(response => response.status === 429)) assert.match(response.data.error, /Quá nhiều yêu cầu tài khoản/);
    assert.equal((await f.row('customer-auth', ip)).hits, 13);
    t.diagnostic(JSON.stringify({ contract: 'shared-customer-aliases', instances: 4, paths, statuses: responses.map(response => response.status), actualCounterHits: (await f.row('customer-auth', ip)).hits }));
  });
  await t.test('all four non-API GIS aliases and both API OAuth paths share the thirty-attempt budget', async () => {
    const ip = '198.51.100.44', headers = f.trusted(ip);
    const paths = ['/auth/google', '/account.html', '/tai-khoan', '/account', '/api/customer-auth/oauth/google-callback', '/api/customer-auth/oauth/google'];
    for (let n = 0; n < 30; n++) {
      const response = await f.request(f.bases[n % 4], paths[n % paths.length], { method: 'POST', body: {}, headers });
      assert.equal(response.status, 403, paths[n % paths.length] + ': ' + JSON.stringify(response.data));
    }
    const burst = await Promise.all(f.bases.map((origin, n) => f.request(origin, paths[n], { method: 'POST', body: {}, headers })));
    assert(burst.every(response => response.status === 429));
    for (const response of burst) assert.match(response.data.error, /Quá nhiều yêu cầu đăng nhập/);
    assert.equal((await f.row('customer-oauth', ip)).hits, 34);
    t.diagnostic(JSON.stringify({ contract: 'shared-oauth-aliases', instances: 4, paths, initialCsrfRejections: 30, concurrentStatuses: burst.map(response => response.status), actualCounterHits: (await f.row('customer-oauth', ip)).hits }));
  });
  await t.test('rotating unverified CF client claims cannot reset the loopback admin budget', async () => {
    const headers = { 'X-Forwarded-Proto': 'https' }, browsers = await f.clients(headers);
    const body = { username: 'absent-owner-fixture', password: 'Invalid-synthetic-password' };
    for (let n = 0; n < 11; n++) {
      const response = await f.post(browsers[n % 4], '/api/auth/login', body,
        { ...headers, ...cf('203.0.113.' + (n + 20)), 'X-Forwarded-For': '198.51.100.' + (n + 100) });
      assert.equal(response.status, n < 10 ? 401 : 429);
      assert.equal(await f.row('admin-login', '203.0.113.' + (n + 20)), undefined);
    }
    assert.equal((await f.row('admin-login', '127.0.0.1')).hits, 11);
    t.diagnostic(JSON.stringify({ contract: 'unverified-cf-rotation', claimedIpv4Addresses: 11, actualLoopbackCounterHits: (await f.row('admin-login', '127.0.0.1')).hits }));
  });
  await t.test('IPv6 clients in the same default /56 share the admin budget across app instances', async () => {
    const addresses = ['2001:db8:abcd:1200::10', '2001:db8:abcd:12ff::20'];
    const browsers = await f.clients(f.trusted(addresses[0])), body = { username: 'absent-owner-fixture', password: 'Invalid-synthetic-password' };
    for (let n = 0; n < 8; n++) assert.equal((await f.post(browsers[n % 4], '/api/auth/login', body, f.trusted(addresses[n % 2]))).status, 401);
    const burst = await Promise.all(browsers.map((browser, n) => f.post(browser, '/api/auth/login', body, f.trusted(addresses[n % 2]))));
    assert.equal(burst.filter(response => response.status === 401).length, 2);
    assert.equal(burst.filter(response => response.status === 429).length, 2);
    assert.equal((await f.row('admin-login', '2001:db8:abcd:1200::/56')).hits, 12);
    t.diagnostic(JSON.stringify({ contract: 'shared-ipv6-subnet', instances: 4, subnet: '2001:db8:abcd:1200::/56', concurrentStatuses: burst.map(response => response.status), actualCounterHits: (await f.row('admin-login', '2001:db8:abcd:1200::/56')).hits }));
  });
  await t.test('rejected authentication attempts only change synthetic security counters', () => f.assertNoBusinessSideEffects());
  t.diagnostic(JSON.stringify({ productionConfiguration: true, independentRateAppInstances: 4, additionalXffConfigurationApp: 1, actualHttpRequests: f.stats.httpRequests, providerCalls: 0, businessWrites: 0 }));
  t.diagnostic('Four Express app instances share one PGlite security_rate_limits table. The HTTP requests are concurrent and PGlite query access is serialized. The origin credential budget is also exercised against real loopback sockets.');
});
