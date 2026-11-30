'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { parseHTML } = require('linkedom');

const ROOT = path.resolve(__dirname, '..');
const { resolveSafeAssetPath } = require('../src/persistent-assets');
const { createSeoPages } = require('../src/seo-pages');
const { createProductWorkspace } = require('../src/product-workspace');

test('persistent-assets resolveSafeAssetPath enforces strict assets root containment', () => {
  const assetsRoot = path.resolve(ROOT, 'assets');
  const validPath = resolveSafeAssetPath('products/k9.webp');
  assert.equal(validPath, path.resolve(assetsRoot, 'products/k9.webp'));
  assert.ok(validPath.startsWith(assetsRoot + path.sep));

  for (const bad of [
    '',
    null,
    undefined,
    '../package.json',
    'products/../../package.json',
    'products/../../../etc/passwd',
    '/etc/passwd',
    '\\windows\\win.ini',
    'products/k9.webp\0.png'
  ]) {
    assert.equal(resolveSafeAssetPath(bad), null, `Expected null for unsafe asset path: ${String(bad)}`);
  }
});

test('seo-pages /index.html redirect reconstructs query safely without open redirect', async (t) => {
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  app.use(createSeoPages({ query: async () => ({ rows: [] }) }, 'https://gaeru.com'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const rPlain = await fetch(`${base}/index.html`, { redirect: 'manual' });
  assert.equal(rPlain.status, 301);
  assert.equal(rPlain.headers.get('location'), '/');

  const rQuery = await fetch(`${base}/index.html?utm_source=fb&id=k9`, { redirect: 'manual' });
  assert.equal(rQuery.status, 301);
  assert.equal(rQuery.headers.get('location'), '/?utm_source=fb&id=k9');

  const rTrick = await fetch(`${base}/index.html?//evil.example/phish`, { redirect: 'manual' });
  assert.equal(rTrick.status, 301);
  const loc = rTrick.headers.get('location') || '';
  assert.ok(loc.startsWith('/?'), `Expected root query redirect, got ${loc}`);
  assert.equal(loc.startsWith('//'), false);
});

test('product-workspace batch upload enforces explicit array type and the same 10-file handler cap', async () => {
  const { admin } = createProductWorkspace({ query: async () => ({ rows: [] }) });
  const uploadLayer = admin.stack.find(
    (layer) => layer.route && Array.isArray(layer.route.path) && layer.route.path.includes('/catalog-images') && layer.route.methods.post
  );
  assert.ok(uploadLayer, 'POST /catalog-images batch upload route must exist');
  const handler = uploadLayer.route.stack.at(-1).handle;

  const invoke = async (reqFiles) => {
    let statusCode = 200;
    let payload = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(body) { payload = body; return this; }
    };
    await handler({ files: reqFiles, query: {}, body: {} }, res, (err) => { throw err; });
    return { statusCode, payload };
  };

  // Spoofed object with huge .length must not iterate or bypass Array check
  const spoofed = await invoke({ images: { length: 1_000_000 } });
  assert.equal(spoofed.statusCode, 400);
  assert.match(spoofed.payload.error, /chọn ít nhất một file ảnh/);

  // The handler must match the multipart parser's 10-file cap before image decoding.
  const tooMany = await invoke({ images: Array.from({ length: 11 }, () => ({ mimetype: 'image/png', buffer: Buffer.alloc(16) })) });
  assert.equal(tooMany.statusCode, 400);
  assert.match(tooMany.payload.error, /Tối đa 10/);
});

test('commerce.js quick-choose image updates always pass through allowlist sanitization', () => {
  const src = fs.readFileSync(path.join(ROOT, 'commerce.js'), 'utf8');
  assert.match(src, /const qcSafeImg = \(value\) => \{[\s\S]*?safeProductImage\(value\)[\s\S]*?\/assets\/products\/k9\.webp/);
  assert.match(src, /stageImg\.src = qcSafeImg\(url\);/);
});

test('mi6 admin dashboard injects CSP nonce via placeholder, escapes JSON meta-chars, and avoids dynamic tab method dispatch', async (t) => {
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'infra/mi6/admin/public/index.html'), 'utf8');
  assert.equal(htmlSrc.includes('<script nonce="__CSP_NONCE__">'), true);
  assert.equal(htmlSrc.includes('switch (t) {'), true);
  assert.equal(htmlSrc.includes('})[t]()'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-mi6-hardening-'));
  const prevAdminDir = process.env.ADMIN_DATA_DIR;
  process.env.ADMIN_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../infra/mi6/admin/server')];
  const admin = require('../infra/mi6/admin/server');
  const server = admin.server;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    if (prevAdminDir === undefined) delete process.env.ADMIN_DATA_DIR;
    else process.env.ADMIN_DATA_DIR = prevAdminDir;
    delete require.cache[require.resolve('../infra/mi6/admin/server')];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // 1. Root page injects matching CSP nonce into every inline script and leaves no raw placeholder
  const rootRes = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(rootRes.status, 200);
  const csp = rootRes.headers.get('content-security-policy') || '';
  const nonceMatch = csp.match(/'nonce-([^']+)'/);
  assert.ok(nonceMatch, 'CSP header must include script nonce');
  const nonce = nonceMatch[1];
  const bodyHtml = await rootRes.text();
  assert.equal(bodyHtml.includes('__CSP_NONCE__'), false, 'No unreplaced nonce placeholder may remain');
  const { document } = parseHTML(bodyHtml);
  const inlineScripts = [...document.querySelectorAll('script:not([src])')];
  assert.ok(inlineScripts.length >= 2, 'Dashboard must render both inline scripts');
  for (const scriptEl of inlineScripts) {
    assert.equal(scriptEl.getAttribute('nonce'), nonce);
  }

  // 2. JSON responses escape <, >, & on the wire while decoding cleanly via JSON.parse
  const sid = 'a'.repeat(64);
  admin._test.sessions.set(sid, { exp: Date.now() + 60_000, idleExp: Date.now() + 60_000 });
  const rawErr = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/pg/admin',
      headers: {
        Cookie: `mi6sid=${sid}`,
        'Content-Type': 'application/json',
        'x-mi6': '1'
      }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: data }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ action: 'dropdb', name: '<script>&bad>', confirm: '<script>&bad>' }));
  });
  assert.equal(rawErr.status, 400);
  assert.match(rawErr.headers['content-type'] || '', /^application\/json/i);
  assert.equal(rawErr.headers['x-content-type-options'], 'nosniff');
  assert.equal(rawErr.raw.includes('<'), false, 'Raw JSON body must escape < as \\u003c');
  assert.equal(rawErr.raw.includes('>'), false, 'Raw JSON body must escape > as \\u003e');
  assert.equal(rawErr.raw.includes('&'), false, 'Raw JSON body must escape & as \\u0026');
  const parsedErr = JSON.parse(rawErr.raw);
  assert.match(parsedErr.error, /Tên không hợp lệ/);
});
