const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { PGlite } = require('@electric-sql/pglite');
const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');
const { signTestGoogleIdToken, createTestGoogleOAuthClient } = require('./helpers/google-id-token');

const HOST_COOKIE = '__Host-gaeru.sid';
const PASSWORD = 'Strict-cookie-fixture-password';
const baseConfig = {
  SESSION_SECRET: 'synthetic-cookie-migration-secret-at-least-32-characters',
  AUTH_ENCRYPTION_KEY: 'synthetic-auth-key-separate-from-cookie-secret-32-characters',
  ADMIN_USERNAME: 'cookie-owner',
  ADMIN_PASSWORD_HASH: bcrypt.hashSync(PASSWORD, 4),
  PUBLIC_BASE_URL: 'https://session.example.invalid',
  GOOGLE_CLIENT_ID: 'strict-cookie-fixture.apps.googleusercontent.com'
};

function values(response) { return response.headers.getSetCookie(); }
function namedCookie(response, name) {
  return values(response).find(value => value.startsWith(name + '='));
}
function pair(value) { assert.ok(value, 'expected Set-Cookie value'); return value.split(';')[0]; }
function assertHostAttributes(value) {
  assert.match(value, /^__Host-gaeru\.sid=/);
  assert.match(value, /; Path=\/(?:;|$)/);
  assert.match(value, /; HttpOnly(?:;|$)/i);
  assert.match(value, /; Secure(?:;|$)/i);
  assert.match(value, /; SameSite=Lax(?:;|$)/i);
  assert.doesNotMatch(value, /; Domain=/i);
}

test('production host-only cookie migration preserves login, CSRF, OAuth and logout boundaries', { timeout: 60000 }, async t => {
  const db = await PGlite.create();
  let queue = Promise.resolve();
  async function lock() {
    const previous = queue;
    let release;
    queue = new Promise(resolve => { release = resolve; });
    await previous;
    return release;
  }
  async function query(sql, args) {
    const result = !args && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, args);
    return { ...result, rows: result?.rows || [], rowCount: result?.affectedRows ?? result?.rows?.length ?? 0 };
  }
  const pool = {
    async query(sql, args) { const release = await lock(); try { return await query(sql, args); } finally { release(); } },
    async connect() { const release = await lock(); return { query, release }; }
  };
  await migrateDatabase(pool);
  const stores = [];
  const sessionBacking = Object.create(null);
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    for (const store of stores) store.clear(() => {});
    await db.close();
  });

  async function start(mode, untrustedPeer = false) {
    // Each middleware owns store.generate; share persisted rows, not middleware hooks.
    const store = new session.MemoryStore();
    store.sessions = sessionBacking;
    stores.push(store);
    const app = createApp({ config: { ...baseConfig, NODE_ENV: mode }, pool, sessionStore: store, oauthClient: createTestGoogleOAuthClient() });
    // Transport remains loopback. This fixture exercises Express's actual trust-proxy
    // predicate with an untrusted peer rather than claiming a remote network test.
    const server = http.createServer((req, res) => {
      if (untrustedPeer) Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.20', configurable: true });
      app(req, res);
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  const production = await start('production');
  const local = await start('test');
  const untrusted = await start('production', true);
  const https = { 'X-Forwarded-Proto': 'https' };
  async function csrf(base, cookie = '', headers = https) {
    const response = await fetch(base + '/api/csrf', { headers: { ...headers, Cookie: cookie } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.csrfToken.length, 64);
    return { response, token: body.csrfToken };
  }
  async function login(base, name, headers = https) {
    const initialized = await csrf(base, '', headers);
    const initialCookie = pair(namedCookie(initialized.response, name));
    const response = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { ...headers, Cookie: initialCookie, 'Content-Type': 'application/json', 'X-CSRF-Token': initialized.token },
      body: JSON.stringify({ username: baseConfig.ADMIN_USERNAME, password: PASSWORD })
    });
    assert.equal(response.status, 200, await response.clone().text());
    const data = await response.json();
    return { response, data, cookie: pair(namedCookie(response, name)), initialCookie, initialToken: initialized.token };
  }

  await t.test('trusted HTTPS proxy receives only the prefixed host cookie with required attributes', async () => {
    const initialized = await csrf(production);
    assertHostAttributes(namedCookie(initialized.response, HOST_COOKIE));
    assert.equal(namedCookie(initialized.response, 'gaeru.sid'), undefined);
    const continued = await csrf(production, pair(namedCookie(initialized.response, HOST_COOKIE)));
    assert.equal(continued.token, initialized.token, 'existing prefixed session must continue');
    assert.equal(values(continued.response).length, 0, 'no legacy cleanup cookie on ordinary requests');
  });

  await t.test('plain HTTP and an untrusted peer spoofing HTTPS cannot mint a production session cookie', async () => {
    const direct = await csrf(production, '', {});
    assert.equal(namedCookie(direct.response, HOST_COOKIE), undefined);
    const spoofed = await csrf(untrusted, '', https);
    assert.equal(namedCookie(spoofed.response, HOST_COOKIE), undefined);
    assert.equal(values(spoofed.response).length, 0);
  });

  await t.test('local HTTP retains an operational gaeru.sid session and CSRF login', async () => {
    const result = await login(local, 'gaeru.sid', {});
    assert.doesNotMatch(namedCookie(result.response, 'gaeru.sid'), /; Secure(?:;|$)/i);
    assert.notEqual(result.cookie, result.initialCookie, 'login rotates the session ID');
    const me = await fetch(local + '/api/auth/me', { headers: { Cookie: result.cookie } });
    assert.equal((await me.json()).authenticated, true);
  });

  await t.test('legacy authenticated cookie is ignored, expired, and cannot authorize a production CSRF write', async () => {
    const legacy = await login(local, 'gaeru.sid', {});
    const me = await fetch(production + '/api/auth/me', { headers: { ...https, Cookie: legacy.cookie } });
    assert.equal((await me.json()).authenticated, false);
    const deleted = namedCookie(me, 'gaeru.sid');
    assert.match(deleted, /Expires=Thu, 01 Jan 1970/);
    assert.match(deleted, /; Secure(?:;|$)/i);
    const denied = await fetch(production + '/api/auth/logout', {
      method: 'POST', headers: { ...https, Cookie: legacy.cookie, 'X-CSRF-Token': legacy.data.csrfToken }
    });
    assert.equal(denied.status, 403);
    const fresh = await csrf(production, legacy.cookie);
    assertHostAttributes(namedCookie(fresh.response, HOST_COOKIE));
    assert.notEqual(fresh.token, legacy.data.csrfToken);
    assert.ok(namedCookie(fresh.response, 'gaeru.sid'));
  });

  await t.test('a valid prefixed session remains authenticated when stale legacy cookies accompany it', async () => {
    const current = await login(production, HOST_COOKIE);
    const me = await fetch(production + '/api/auth/me', {
      headers: { ...https, Cookie: 'gaeru.sid=stale-cookie; connect.sid=stale-default; ' + current.cookie }
    });
    assert.equal((await me.json()).authenticated, true);
    assert.ok(namedCookie(me, 'gaeru.sid'));
    assert.ok(namedCookie(me, 'connect.sid'));
    const renewed = namedCookie(me, HOST_COOKIE);
    if (renewed) assert.equal(pair(renewed), current.cookie, 'legacy cleanup must not replace the valid session ID');
  });

  await t.test('production login rotates ID/token and admin logout clears the selected cookie and revokes the session', async () => {
    const current = await login(production, HOST_COOKIE);
    assertHostAttributes(namedCookie(current.response, HOST_COOKIE));
    assert.notEqual(current.cookie, current.initialCookie);
    assert.notEqual(current.data.csrfToken, current.initialToken);
    const old = await fetch(production + '/api/auth/me', { headers: { ...https, Cookie: current.initialCookie } });
    assert.equal((await old.json()).authenticated, false);
    const denied = await fetch(production + '/api/auth/logout', { method: 'POST', headers: { ...https, Cookie: current.cookie } });
    assert.equal(denied.status, 403);
    const response = await fetch(production + '/api/auth/logout', {
      method: 'POST', headers: { ...https, Cookie: current.cookie, 'X-CSRF-Token': current.data.csrfToken }
    });
    assert.equal(response.status, 204);
    assertHostAttributes(namedCookie(response, HOST_COOKIE));
    assert.match(namedCookie(response, HOST_COOKIE), /Expires=Thu, 01 Jan 1970/);
    const replay = await fetch(production + '/api/auth/me', { headers: { ...https, Cookie: current.cookie } });
    assert.equal((await replay.json()).authenticated, false);
  });

  await t.test('Google redirect uses the prefixed cookie and customer logout rotates the authenticated session', async () => {
    const googleCsrf = 'strict-cookie-google-double-submit';
    const credential = signTestGoogleIdToken({ iss: 'https://accounts.google.com', aud: baseConfig.GOOGLE_CLIENT_ID, sub: 'strict-cookie-google-sub', email: 'strict-cookie@example.invalid', email_verified: true, name: 'Synthetic Cookie Customer' });
    const response = await fetch(production + '/auth/google', {
      method: 'POST', redirect: 'manual', headers: { ...https, Cookie: 'g_csrf_token=' + googleCsrf, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential, g_csrf_token: googleCsrf }).toString()
    });
    assert.equal(response.status, 302, await response.clone().text());
    assertHostAttributes(namedCookie(response, HOST_COOKIE));
    const cookie = pair(namedCookie(response, HOST_COOKIE));
    const initialized = await csrf(production, cookie);
    const before = await fetch(production + '/api/customer-auth/me', { headers: { ...https, Cookie: cookie } });
    assert.equal((await before.json()).authenticated, true);
    const logout = await fetch(production + '/api/customer-auth/logout', {
      method: 'POST', headers: { ...https, Cookie: cookie, 'X-CSRF-Token': initialized.token }
    });
    assert.equal(logout.status, 200);
    const anonymousCookie = pair(namedCookie(logout, HOST_COOKIE));
    assertHostAttributes(namedCookie(logout, HOST_COOKIE));
    assert.notEqual(anonymousCookie, cookie);
    assert.notEqual((await logout.json()).csrfToken, initialized.token);
    const replay = await fetch(production + '/api/customer-auth/me', { headers: { ...https, Cookie: cookie } });
    assert.equal((await replay.json()).authenticated, false);
  });

  await t.test('same-origin GIS logout clears the prefixed cookie and terminates the authenticated session', async () => {
    const current = await login(production, HOST_COOKIE);
    const logout = await fetch(production + '/auth/logout', {
      method: 'POST', headers: { ...https, Cookie: current.cookie, Origin: baseConfig.PUBLIC_BASE_URL }
    });
    assert.equal(logout.status, 204);
    assertHostAttributes(namedCookie(logout, HOST_COOKIE));
    assert.match(namedCookie(logout, HOST_COOKIE), /Expires=Thu, 01 Jan 1970/);
    const replay = await fetch(production + '/api/auth/me', { headers: { ...https, Cookie: current.cookie } });
    assert.equal((await replay.json()).authenticated, false);
  });
});
