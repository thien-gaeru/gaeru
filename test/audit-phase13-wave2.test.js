'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { PGlite } = require('@electric-sql/pglite');

const ROOT = path.resolve(__dirname, '..');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { migrateDatabase } = require('../src/migrate');
const { generateSbom } = require('../scripts/generate-sbom');
const { resetReadinessForTesting } = require('../src/lib/readiness-gate');

test('Phase 13 Wave 2: all GitHub workflows pin 40-char SHAs, use pure LF, and pass static check', () => {
  const wfDir = path.join(ROOT, '.github', 'workflows');
  const files = fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/i.test(f));
  assert.ok(files.length >= 5);
  for (const file of files) {
    const body = fs.readFileSync(path.join(wfDir, file), 'utf8');
    assert.equal(body.includes('\r\n'), false, `${file} must use pure LF`);
    for (const match of body.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      assert.match(match[1], /@[0-9a-f]{40}$/, `${file} has unpinned action ${match[1]}`);
    }
  }
  const releaseWf = fs.readFileSync(path.join(wfDir, 'release-check.yml'), 'utf8');
  assert.match(releaseWf, /npm ci --ignore-scripts/);
  assert.match(releaseWf, /actions\/attest-build-provenance@[0-9a-f]{40}/);
  assert.match(releaseWf, /generate-sbom\.js/);

  const mobileWf = fs.readFileSync(path.join(wfDir, 'notify-mobile-sync.yml'), 'utf8');
  assert.match(mobileWf, /actions\/create-github-app-token@[0-9a-f]{40}/);
  assert.doesNotMatch(mobileWf, /curl[^\n]*--location/);
  assert.match(mobileWf, /--proto '=https'/);

  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'ci-static-check.js'), '--typecheck'], { encoding: 'utf8' });
  assert.match(out, /PASSED/);
});

test('Phase 13 Wave 2: CycloneDX 1.5 SBOM generator includes root and infra/mi6/admin packages', () => {
  const sbom = generateSbom();
  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.equal(sbom.specVersion, '1.5');
  assert.ok(Array.isArray(sbom.components) && sbom.components.length >= 20);
  assert.ok(sbom.components.some((c) => c.properties?.some((p) => p.value === 'package-lock.json')));
  assert.ok(sbom.components.some((c) => c.properties?.some((p) => p.value === 'infra/mi6/admin/package-lock.json')));
});

test('Phase 13 Wave 2: /readyz and /api/health return HTTP 503 during DB outage and recover cleanly', async (t) => {
  resetReadinessForTesting();
  let dbHealthy = true;
  const pool = {
    query: async () => {
      if (!dbHealthy) throw new Error('ECONNREFUSED simulated DB outage');
      return { rows: [{ '?column?': 1 }] };
    }
  };
  const app = createApp({
    config: {
      NODE_ENV: 'test',
      SESSION_SECRET: 'wave2-readiness-test-secret-at-least-32-chars',
      ADMIN_USERNAME: 'manager',
      ADMIN_PASSWORD_HASH: bcrypt.hashSync('fixture-pass', 4),
      PUBLIC_BASE_URL: 'https://gaeru.com'
    },
    pool,
    sessionStore: new session.MemoryStore()
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    resetReadinessForTesting();
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const rOk = await fetch(`${base}/readyz`);
  assert.equal(rOk.status, 200);
  const hOk = await fetch(`${base}/api/health`);
  assert.equal(hOk.status, 200);

  dbHealthy = false;
  const rDown = await fetch(`${base}/readyz`);
  assert.equal(rDown.status, 503);
  const rDownBody = await rDown.json();
  assert.equal(rDownBody.error, 'DB_UNAVAILABLE');
  assert.equal(rDownBody.isReady, false);

  const rHeadDown = await fetch(`${base}/readyz`, { method: 'HEAD' });
  assert.equal(rHeadDown.status, 503);

  const hDown = await fetch(`${base}/api/health`);
  assert.equal(hDown.status, 503);
  const hDownBody = await hDown.json();
  assert.equal(hDownBody.error, 'DB_UNAVAILABLE');

  dbHealthy = true;
  const rBack = await fetch(`${base}/readyz`);
  assert.equal(rBack.status, 200);
});

test('Phase 13 Wave 2: loopback CF-Connecting-IP requires X-GAERU-Origin-Auth when secret is set', async (t) => {
  const pool = { query: async () => ({ rows: [] }) };
  const secret = 'wave2-cloudflare-origin-auth-secret-32chars';
  const app = createApp({
    config: {
      NODE_ENV: 'test',
      SESSION_SECRET: 'wave2-proxy-test-secret-at-least-32-chars',
      ADMIN_USERNAME: 'manager',
      ADMIN_PASSWORD_HASH: bcrypt.hashSync('fixture-pass', 4),
      PUBLIC_BASE_URL: 'https://gaeru.com',
      CLOUDFLARE_ORIGIN_AUTH_SECRET: secret
    },
    pool,
    sessionStore: new session.MemoryStore()
  });
  app.get('/__test-ip', (req, res) => {
    res.json({ ip: req.ip, hasOriginHeader: Boolean(req.headers['x-gaeru-origin-auth']) });
  });
  const stack = (app.router || app._router).stack;
  const healthIdx = stack.findIndex((l) => l.route && l.route.path === '/health');
  assert.ok(healthIdx > 0, 'expected /health route layer');
  stack.splice(healthIdx, 0, stack.pop());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const spoofed = await fetch(`${base}/__test-ip`, {
    headers: { 'CF-Connecting-IP': '203.0.113.77', 'CF-Ray': '0123456789abcdef-SIN' }
  }).then((r) => r.json());
  assert.notEqual(spoofed.ip, '203.0.113.77');

  const wrongSecret = await fetch(`${base}/__test-ip`, {
    headers: { 'CF-Connecting-IP': '203.0.113.77', 'CF-Ray': '0123456789abcdef-SIN', 'X-GAERU-Origin-Auth': 'wrong-secret' }
  }).then((r) => r.json());
  assert.notEqual(wrongSecret.ip, '203.0.113.77');

  const verified = await fetch(`${base}/__test-ip`, {
    headers: { 'CF-Connecting-IP': '203.0.113.77', 'CF-Ray': '0123456789abcdef-SIN', 'X-GAERU-Origin-Auth': secret }
  }).then((r) => r.json());
  assert.equal(verified.ip, '203.0.113.77');
  assert.equal(verified.hasOriginHeader, false, 'origin auth secret header must be stripped after verification');
});

test('Phase 13 Wave 2: strict production config fail-fast & render.yaml PG 19 alignment', () => {
  const base = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://localhost/gaeru',
    SESSION_SECRET: 'session-secret-with-at-least-32-chars',
    AUTH_ENCRYPTION_KEY: 'auth-encryption-key-with-32-chars-min',
    ADMIN_USERNAME: 'manager',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync('fixture-pass', 4),
    STRICT_PRODUCTION_CONFIG: 'true'
  };
  assert.throws(() => loadConfig(base), /PUBLIC_BASE_URL/);
  assert.throws(() => loadConfig({ ...base, PUBLIC_BASE_URL: 'https://gaeru.com' }), /MEDIA_ROOT/);
  assert.throws(() => loadConfig({
    ...base,
    PUBLIC_BASE_URL: 'https://gaeru.com',
    MEDIA_ROOT: '/storage/media/gaeru',
    ALLOW_LEGACY_SESSION_ENCRYPTION: 'true'
  }), /ALLOW_LEGACY_SESSION_ENCRYPTION/);

  const ok = loadConfig({
    ...base,
    PUBLIC_BASE_URL: 'https://gaeru.com',
    MEDIA_ROOT: '/storage/media/gaeru',
    CLOUDFLARE_ORIGIN_AUTH_SECRET: 'origin-auth-secret-16chars'
  });
  assert.equal(ok.MEDIA_ROOT, '/storage/media/gaeru');

  const renderYaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  assert.match(renderYaml, /postgresMajorVersion:\s*["']?19["']?/);
  assert.doesNotMatch(renderYaml, /db:seed/);
  assert.match(renderYaml, /--ignore-scripts/);
});

test('Phase 13 Wave 2: migrateDatabase enforces checksum_sha256 drift detection and supports non-transactional SQL', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = {
    connect: async () => ({
      query: (sql, params) => (params && params.length ? db.query(sql, params) : db.exec(sql).then((res) => res[res.length - 1] || { rows: [] })),
      release: () => {}
    })
  };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-mig-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(tmpDir, '01-init.sql'), 'CREATE TABLE mig_demo (id int PRIMARY KEY);\n');
  fs.writeFileSync(path.join(tmpDir, '02-nontx.sql'), '/* GAERU_NON_TRANSACTIONAL */\nCREATE INDEX IF NOT EXISTS idx_mig_demo_id ON mig_demo(id);\n');

  const first = await migrateDatabase(pool, {
    migrationsDir: tmpDir,
    migrationFiles: ['01-init.sql', '02-nontx.sql'],
    lockTimeoutMs: 5000
  });
  assert.equal(first.appliedCount, 2);
  assert.equal(first.timings[1].nonTransactional, true);

  // Re-run cleanly (idempotent)
  const second = await migrateDatabase(pool, {
    migrationsDir: tmpDir,
    migrationFiles: ['01-init.sql', '02-nontx.sql'],
    lockTimeoutMs: 5000
  });
  assert.equal(second.appliedCount, 0);

  // Mutate already-applied migration -> must abort with MIGRATION_CHECKSUM_MISMATCH
  fs.writeFileSync(path.join(tmpDir, '01-init.sql'), 'CREATE TABLE mig_demo (id int PRIMARY KEY, extra text);\n');
  await assert.rejects(
    () => migrateDatabase(pool, { migrationsDir: tmpDir, migrationFiles: ['01-init.sql', '02-nontx.sql'], lockTimeoutMs: 5000 }),
    (err) => err && err.code === 'MIGRATION_CHECKSUM_MISMATCH' && err.migrationFile === '01-init.sql'
  );
});

test('Phase 13 Wave 2: cluster-master shutdown window, server flush, and Mi 6 host scripts hardening', () => {
  const masterSrc = fs.readFileSync(path.join(ROOT, 'src', 'cluster-master.js'), 'utf8');
  assert.match(masterSrc, /20000\);/);
  assert.match(masterSrc, /isSymbolicLink/);

  const serverSrc = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(serverSrc, /flushPendingVisits/);
  assert.match(serverSrc, /unhandledRejectionTimestamps/);

  const watchdogSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'network_watchdog.sh'), 'utf8');
  assert.equal(watchdogSrc.includes('\r\n'), false);
  assert.match(watchdogSrc, /\/etc\/default\/network-watchdog/);
  assert.doesNotMatch(watchdogSrc, /192\.168\.1\.1/);

  const adminHtml = fs.readFileSync(path.join(ROOT, 'infra', 'mi6', 'admin', 'public', 'index.html'), 'utf8');
  assert.match(adminHtml, /\$\{esc\(i\.name\)\}/);
  assert.match(adminHtml, /\$\{esc\(p\.etime\)\}/);

  assert.equal(fs.existsSync(path.join(ROOT, 'infra', 'mi6', 'logrotate', 'gaeru-custom')), true);
});
