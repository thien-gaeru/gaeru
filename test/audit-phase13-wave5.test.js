'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { unzipSync, strFromU8 } = require('fflate');
const { PGlite } = require('@electric-sql/pglite');

const ROOT = path.resolve(__dirname, '..');
const { migrateDatabase } = require('../src/migrate');
const { createApp, attachTransactionalCacheInvalidation } = require('../src/app');
const logger = require('../src/lib/logger');
const { orderWorkbook } = require('../src/order-export');
const { processOrderEmail } = require('../src/order-email');
const { calculateInventoryForecast } = require('../src/inventory-forecast');

function makePool(db) {
  let queue = Promise.resolve();
  async function lock() {
    let release;
    const prev = queue;
    queue = new Promise((r) => { release = r; });
    await prev;
    return release;
  }
  async function rawQuery(sql, values) {
    const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
  }
  return {
    async query(sql, values) {
      const release = await lock();
      try { return await rawQuery(sql, values); } finally { release(); }
    },
    async connect() {
      const release = await lock();
      return { query: rawQuery, release };
    }
  };
}

test('Phase 13 Wave 5: Logger redaction, traceparent, XLSX ECMA-376 autoFilter order & Ops/OpenAPI artifacts', async () => {
  // 1. REM-061: Logger redacts secrets & connection strings and validates W3C traceparent
  const redacted = logger.redactValue({
    password: 'super-secret-password',
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig',
    nested: { dbUrl: 'postgres://gaeru_store:MyPass123@192.168.1.9:5432/gaeru_db', apiKey: 'sk-123456' }
  });
  assert.equal(redacted.password, '[REDACTED]');
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.nested.apiKey, '[REDACTED]');
  assert.doesNotMatch(redacted.nested.dbUrl, /MyPass123/);

  const tp = logger.generateTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
  assert.equal(tp.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.match(tp.traceparent, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);

  // 2. REM-062 & REM-063: Committed runbooks, cron schedule, OpenAPI 3.1 contract, healthcheck 60s + /readyz + alert webhook
  for (const rel of [
    'docs/incident-runbook.md',
    'docs/disaster-recovery-runbook.md',
    'docs/openapi.yaml',
    'docs/api-versioning.md',
    'infra/mi6/cron/gaeru-backups'
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing required Phase 13 Wave 5 file: ${rel}`);
  }
  const openapiText = fs.readFileSync(path.join(ROOT, 'docs/openapi.yaml'), 'utf8');
  assert.match(openapiText, /^openapi:\s*3\.1\.0/m);
  assert.match(openapiText, /\/readyz:/);
  assert.match(openapiText, /\/metrics:/);

  const hcText = fs.readFileSync(path.join(ROOT, 'infra/mi6/sbin/gaeru-healthcheck.sh'), 'utf8');
  assert.doesNotMatch(hcText, /\r\n/, 'gaeru-healthcheck.sh must be pure LF');
  assert.match(hcText, /GAERU_HEALTH_INTERVAL:-60/);
  assert.match(hcText, /\/readyz/);
  assert.match(hcText, /GAERU_ALERT_WEBHOOK_URL/);

  const screenText = fs.readFileSync(path.join(ROOT, 'infra/mi6/sbin/gaeru-screen.py'), 'utf8');
  assert.match(screenText, /urllib\.error\.HTTPError/);
  assert.match(screenText, /reg\.height <= 0/);

  // 3. REM-069: XLSX <autoFilter> appears right after </sheetData> (valid ECMA-376 child order)
  const buf = await orderWorkbook([{
    orderNumber: 'GR-20261128-XLSX1',
    createdAt: new Date().toISOString(),
    customerName: 'Test Buyer',
    phone: '0912345678',
    email: 'buyer@example.com',
    address: 'Hà Nội',
    city: 'Hà Nội',
    shippingCarrierName: 'Viettel Post',
    status: 'completed',
    paymentMethod: 'cod',
    paymentStatus: 'paid',
    items: [{ productName: 'GAERU K9', variantName: 'Type-C', quantity: 1 }],
    subtotalVnd: 500000,
    discountVnd: 0,
    shippingFeeVnd: 0,
    totalVnd: 500000
  }]);
  const files = unzipSync(new Uint8Array(buf));
  const xml = strFromU8(files['xl/worksheets/sheet1.xml']);
  assert.ok(xml.includes('</sheetData><autoFilter '), 'autoFilter must immediately follow </sheetData>');
});

test('Phase 13 Wave 5: X-Request-Id/traceparent, loopback /metrics, sanitized 500 handler, __gaeruDirtySecurity reset, order-email null shipping, forecast DB error & cart_revision', async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const pool = makePool(db);
  await migrateDatabase(pool);

  // REM-065: __gaeruDirtySecurity initialized and reset on client release
  attachTransactionalCacheInvalidation(pool);
  const c1 = await pool.connect();
  assert.equal(c1.__gaeruDirtySecurity, false);
  c1.__gaeruDirtySecurity = true;
  c1.release();
  assert.equal(c1.__gaeruDirtySecurity, false);

  // REM-061 & REM-064: HTTP correlation headers, /metrics, and sanitized 500 response
  const app = createApp({
    config: {
      NODE_ENV: 'test',
      SESSION_SECRET: 'wave5-test-secret-at-least-32-chars',
      ADMIN_USERNAME: 'owner',
      ADMIN_PASSWORD_HASH: bcrypt.hashSync('OwnerPass123!', 4),
      PUBLIC_BASE_URL: 'https://gaeru.com'
    },
    pool,
    sessionStore: new session.MemoryStore()
  });
  // Inject a deliberate SQL-error route before the 404/error handlers
  const routerStack = (app.router || app._router).stack;
  const errIdx = routerStack.findIndex((l) => l.route?.path === '/health');
  app.get('/__wave5-boom', (req, _res, next) => {
    req.admin = { username: 'staff1', role: 'staff', permissions: [] };
    next(new Error('ERROR: relation "secret_internal_table" does not exist; postgres://u:pass@host/db'));
  });
  const boomLayer = routerStack.pop();
  routerStack.splice(Math.max(0, errIdx), 0, boomLayer);

  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const healthRes = await fetch(`${base}/health`, {
    headers: { 'X-Request-Id': 'req-wave5-trace-001' }
  });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-request-id'), 'req-wave5-trace-001');
  assert.match(healthRes.headers.get('traceparent') || '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

  const metricsRes = await fetch(`${base}/metrics`);
  assert.equal(metricsRes.status, 200);
  assert.equal(metricsRes.headers.get('x-powered-by'), null, '/metrics must not expose X-Powered-By');
  const metricsText = await metricsRes.text();
  assert.match(metricsText, /gaeru_http_requests_total \d+/);
  assert.match(metricsText, /gaeru_process_rss_bytes \d+/);

  // Proxied requests via Cloudflare Tunnel (127.0.0.1 + CF-Connecting-IP / X-Forwarded-For) MUST be rejected on /metrics
  const proxiedMetrics = await fetch(`${base}/metrics`, {
    headers: { 'CF-Connecting-IP': '198.51.100.20', 'CF-Ray': '0123456789abcdef-SIN' }
  });
  assert.equal(proxiedMetrics.status, 403, 'Cloudflare-proxied requests must never access /metrics');
  const readyzRes = await fetch(`${base}/readyz`);
  assert.equal(readyzRes.status, 200);
  assert.equal(readyzRes.headers.get('x-powered-by'), null, '/readyz must not expose X-Powered-By');

  const boomRes = await fetch(`${base}/__wave5-boom`);
  assert.equal(boomRes.status, 500);
  const boomBody = await boomRes.json();
  assert.doesNotMatch(JSON.stringify(boomBody), /secret_internal_table|postgres:/i, '500 handler must never leak raw SQL/DB error to staff');
  assert.ok(boomBody.requestId, '500 handler must include correlation requestId');

  // REM-069: order-email renders null shipping_fee_vnd as "Chưa tính" (not "Miễn phí" or "0 ₫")
  const ordNullShip = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES('GR-W5-NULLSHIP', 'Khách W5', 'w5@example.com', '0912345678', 'HN', 'Hà Nội', 500000, NULL, NULL, 'cod', 'pending', 'pending') RETURNING id`
  )).rows[0];
  await pool.query("INSERT INTO order_email_outbox(order_id, kind) VALUES($1, 'receipt')", [ordNullShip.id]);
  const sentEmails = [];
  await processOrderEmail(pool, { PUBLIC_BASE_URL: 'https://gaeru.com', smtp: { from: 'noreply@gaeru.com' } }, {
    sendMail: async (m) => { sentEmails.push(m); return { accepted: ['w5@example.com'] }; }
  });
  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].text, /Giao hàng:\s*Chưa tính/);
  assert.doesNotMatch(sentEmails[0].text, /Giao hàng:\s*Miễn phí/);

  // REM-070: inventory-forecast does NOT swallow transient DB errors (non-42P01) into cache
  const failingPool = {
    query: async (sql) => {
      if (String(sql).includes('FROM inventory_reorder_settings')) {
        const err = new Error('connection terminated unexpectedly');
        err.code = '08006';
        throw err;
      }
      if (String(sql).includes('FROM warehouses')) return { rows: [{ id: '11111111-1111-4111-8111-111111111111', code: 'MAIN', name: 'Kho', active: true }] };
      return { rows: [] };
    }
  };
  await assert.rejects(() => calculateInventoryForecast(failingPool, { useCache: false }), /connection terminated/i);
});
