'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const session = require('express-session');
const bcrypt = require('bcryptjs');

const { createApp } = require('../src/app');
const { createPglitePool } = require('./helpers/pglite-pool');
const { terminateProcessGracefully } = require('../scripts/watchdog-supervisor');
const { articleBody } = require('../src/seo-pages');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

async function startTestApp(t) {
  const pool = await createPglitePool({ migrate: true, t });
  const config = {
    NODE_ENV: 'test',
    PORT: 0,
    SESSION_SECRET: 'wave7-test-session-secret-with-at-least-32-chars',
    ADMIN_USERNAME: 'owner_test',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync('Wave7Pass@2026!', 4),
    PUBLIC_BASE_URL: 'https://gaeru.com'
  };
  const app = createApp({ config, pool, sessionStore: new session.MemoryStore() });
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return { base: `http://127.0.0.1:${server.address().port}`, pool };
}

test('REM-079: .vtt captions served HTTP 200 text/vtt and zero unseeded /api/catalog-images UUIDs in discover HTML/JS', async (t) => {
  const { base } = await startTestApp(t);
  const res = await fetch(`${base}/assets/videos/k9-captions.vtt`);
  assert.equal(res.status, 200, 'k9-captions.vtt must be served HTTP 200');
  assert.match(res.headers.get('content-type') || '', /text\/vtt/i);
  const body = await res.text();
  assert.ok(body.includes('WEBVTT'), 'caption payload must be valid WebVTT');

  for (const rel of ['discover-g1-ultra.html', 'discover-p01.html', 'discover-p185.html', 'product-stories.js']) {
    const content = read(rel);
    assert.equal(
      /\/api\/catalog-images\/[0-9a-f-]{36}/i.test(content),
      false,
      `${rel} must not hardcode unseeded /api/catalog-images/<uuid> paths`
    );
  }
});

test('REM-080: WCAG 2.2 AA focus-visible, unique homepage IDs, admin skip links & contrast tokens, Mi 6 console labels', async () => {
  const stylesCss = read('styles.css');
  assert.equal(/\.search-form input:focus-visible\s*\{\s*outline:\s*0;?\s*\}/.test(stylesCss), false);
  assert.match(stylesCss, /\.search-form input:focus-visible\s*\{[^}]*outline:\s*2px\s+solid/);

  const indexHtml = read('index.html');
  assert.equal(indexHtml.includes('id="gaeru-m3"'), false, 'index.html section must not collide with SSR product card id="gaeru-m3"');
  assert.ok(indexHtml.includes('id="home-gaeru-m3"'));

  const adminHtml = read('admin/index.html');
  assert.ok(adminHtml.includes('class="skip-link"'));
  assert.equal(adminHtml.includes('color:#0284c7'), false);

  const editorHtml = read('admin/product-editor.html');
  assert.ok(editorHtml.includes('class="skip-link"'));

  const adminCss = read('admin/admin.css');
  assert.ok(adminCss.includes('--muted:#52525b'));
  assert.ok(adminCss.includes('color: #046c4e'));
  const ordersCss = read('admin/orders-workspace.css');
  assert.ok(ordersCss.includes('.order-tabs span{color:#006870'));

  const mi6Html = read('infra/mi6/admin/public/index.html');
  assert.equal(mi6Html.includes('\r'), false, 'Mi 6 console HTML must remain pure LF');
  assert.ok(mi6Html.includes('class="skip-link"'));
  assert.match(mi6Html, /id="pw"[^>]*aria-label=/);
  assert.match(mi6Html, /id="briRange"[^>]*aria-label=/);
  assert.match(mi6Html, /id="briRangeSys"[^>]*aria-label=/);
  assert.match(mi6Html, /id="toast"[^>]*aria-live="polite"/);
});

test('REM-081: Private storefront routes emit X-Robots-Tag: noindex, nofollow; 404 versions GA script; Web Audio gated on user gesture', async (t) => {
  const { base } = await startTestApp(t);
  for (const route of ['/tai-khoan', '/gio-hang', '/thanh-toan', '/ket-qua-thanh-toan', '/dang-ky-bao-hanh']) {
    const res = await fetch(`${base}${route}`);
    assert.equal(res.status, 200, `${route} should render 200`);
    assert.match(res.headers.get('x-robots-tag') || '', /noindex,\s*nofollow/i, `${route} must emit X-Robots-Tag: noindex, nofollow`);
  }

  const notFoundRes = await fetch(`${base}/khong-ton-tai-wave7-test`, { headers: { Accept: 'text/html' } });
  assert.equal(notFoundRes.status, 404);
  const notFoundHtml = await notFoundRes.text();
  assert.match(notFoundHtml, /\/google-analytics\.js\?v=[a-f0-9]{12}/, '404 template must serve versioned /google-analytics.js?v=...');

  const notifJs = read('admin/notifications.js');
  assert.ok(notifJs.includes('unlockAudioFromGesture'));
  assert.ok(notifJs.includes("audio.state!=='running'"));

  const barcodeJs = read('admin/barcode.js');
  assert.ok(barcodeJs.includes('barcodeAudioUnlocked'));
  assert.ok(barcodeJs.includes('audioCtx.state !== "running"'));

  const footerJs = read('src/site-footer.js');
  assert.equal(footerJs.includes('loading="lazy"'), false, 'footer logo must not lazy-load above the fold on short pages');
});

test('REM-082: ?oauthError= maps strictly via allowlist and never renders attacker text', () => {
  const oauthSrc = read('src/customer-oauth.js');
  assert.ok(oauthSrc.includes('?oauthError=google_auth_failed'));

  const accountJs = read('account.js');
  assert.ok(accountJs.includes('OAUTH_ERROR_MESSAGES'));
  assert.ok(accountJs.includes('resolveSafeOAuthErrorMessage(initialOauthError)'));
  assert.equal(accountJs.includes('setAccountFeedback(initialOauthError, true)'), false);
});

test('REM-083: Admin labelUrl enforces https: scheme, retry preserves AbortSignal, barcode print nulls opener, warranty fails closed', () => {
  const adminJs = read('admin/admin.js');
  assert.ok(adminJs.includes('parsed.protocol !== "https:"'));
  assert.ok(adminJs.includes('retrySignal'));
  assert.ok(adminJs.includes("'noopener,noreferrer'"));

  const barcodeJs = read('admin/barcode.js');
  assert.ok(barcodeJs.includes('w.opener = null;'));
  assert.equal(/showGlobal\([^)]*escape\(res\.orderNumber\)/.test(barcodeJs), false);
  assert.ok(barcodeJs.includes('showGlobal(`Đã xuất kho đơn hàng #${res.orderNumber'));

  const warrantyJs = read('admin/warranty.js');
  assert.ok(warrantyJs.includes('CSS.escape'));
  assert.ok(warrantyJs.includes("encodeURIComponent(w.id)"));
  assert.equal(warrantyJs.includes("confirmText: 'Xác nhận kích hoạt' })\n        : true;"), false);
});

test('REM-084 & REM-086: Watchdog sends SIGTERM drain before force-kill, modal type allowlisted, DCB dict clean, live catalog prices hydrated', async () => {
  const signals = [];
  let forceKilled = false;
  const fakeProc = {
    pid: 999999,
    exitCode: null,
    kill(sig) {
      signals.push(sig);
      setTimeout(() => { this.exitCode = 0; }, 30);
    }
  };
  await terminateProcessGracefully(fakeProc, 'test-child', {
    timeoutMs: 1000,
    checkAlive: () => fakeProc.exitCode === null,
    forceKill: () => { forceKilled = true; }
  });
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(forceKilled, false, 'gracefully exiting child must not be force-killed');

  const afJs = read('action-feedback.js');
  assert.ok(afJs.includes("['info', 'success', 'warning', 'error'].includes(rawType)"));

  const verifyUi = read('scripts/verify-order-complete-ui.js');
  assert.equal(verifyUi.includes('postgres:postgres@127.0.0.1'), false);

  const dict = read('assets/dict/shared-template.dict');
  assert.equal(dict.includes('Điện Biên'), false, 'shared-template.dict must not retain stale Điện Biên address');
  assert.ok(dict.includes('Tỉnh Ninh Bình'));

  for (const rel of ['discover-g1-ultra.html', 'discover-p01.html']) {
    const html = read(rel);
    assert.equal(/\d+\.\d{3}\.\d{3}\s*₫/.test(html), false, `${rel} must not hardcode static VND catalog prices`);
    assert.ok(html.includes('data-live-price='));
  }

  const htmlWithLivePrice = articleBody(
    { slug: 'huong-dan-gaeru-m3', title: 'Test GAERU M3', excerpt: 'Ex', body: 'Para 1\n\nPara 2\n\nPara 3', coverId: '00000000-0000-4000-8000-000000000001', imageAlt: 'Alt', publishedAt: new Date().toISOString() },
    [],
    [{ slug: 'gaeru-m3', name: 'GAERU M3', variants: [{ active: true, priceVnd: 1350000 }] }]
  );
  assert.ok(htmlWithLivePrice.includes('1.350.000 ₫'), 'SSR article CTA must render live DB catalog price');
});

test('REM-085, REM-087 & REM-020: Reconciled docs, un-nested config tests, guarded live cluster probes & Node 26 runtime alignment', async () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.engines.node, />=26/);

  assert.ok(read('docs/omnichannel-and-loyalty-guide.md').includes('HTTP 501'));
  assert.ok(read('docs/admin-configuration.md').includes('src/web-push.js'));
  assert.ok(read('docs/warranty-activation.md').includes('warranty_email_outbox'));
  assert.ok(read('docs/audit-acceptance-20261107.md').includes('HISTORICAL PRE-MI6 SNAPSHOT'));

  const cfgTest = read('test/config.test.js');
  assert.equal(/\n  test\("loads complete SMTP settings/.test(cfgTest), false, 'SMTP test must not be nested inside VNPAY test');

  const { checkSync } = require('./cluster-connection-check');
  const { verifyAll } = require('./final-acceptance-audit');
  await assert.rejects(() => checkSync(), /ALLOW_LIVE_CLUSTER_PROBE/);
  await assert.rejects(() => verifyAll(), /ALLOW_LIVE_CLUSTER_PROBE/);
});
