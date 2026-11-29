'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const cp = require('node:child_process');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { parseHTML } = require('linkedom');

const ROOT = path.resolve(__dirname, '..');

function findBashBin() {
  if (process.platform !== 'win32') return '/bin/bash';
  for (const candidate of [
    'C:/Program Files/Git/bin/bash.exe',
    'C:/Program Files/Git/usr/bin/bash.exe',
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

test('SC-01: generate-sbom emits CycloneDX 1.5 expression for compound SPDX licenses and license.id for single SPDX IDs', () => {
  const { generateSbom, formatCycloneDxLicense } = require('../scripts/generate-sbom');

  assert.deepEqual(formatCycloneDxLicense('MIT'), { license: { id: 'MIT' } });
  assert.deepEqual(formatCycloneDxLicense('Apache-2.0'), { license: { id: 'Apache-2.0' } });
  assert.deepEqual(formatCycloneDxLicense('Apache-2.0 AND LGPL-3.0-or-later'), { expression: 'Apache-2.0 AND LGPL-3.0-or-later' });
  assert.deepEqual(formatCycloneDxLicense('(Unlicense OR Apache-2.0)'), { expression: '(Unlicense OR Apache-2.0)' });
  assert.deepEqual(formatCycloneDxLicense('UNLICENSED'), { license: { name: 'UNLICENSED' } });
  assert.deepEqual(formatCycloneDxLicense('SEE LICENSE IN LICENSE.txt'), { license: { name: 'SEE LICENSE IN LICENSE.txt' } });

  const sbom = generateSbom();
  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.equal(sbom.specVersion, '1.5');
  assert.ok(sbom.components.length >= 250);

  let expressionCount = 0;
  for (const comp of sbom.components) {
    for (const entry of comp.licenses || []) {
      if (entry.license && entry.license.id) {
        assert.doesNotMatch(
          entry.license.id,
          /[()]|\s+(?:AND|OR|WITH)\s+/i,
          `Compound SPDX expression leaked into license.id for ${comp.name}: ${entry.license.id}`
        );
      }
      if (entry.expression) {
        expressionCount += 1;
        assert.equal(entry.license, undefined, 'CycloneDX licenseChoice must not mix expression and license object');
      }
    }
  }
  assert.ok(expressionCount >= 5, `Expected >=5 compound SPDX expression entries, got ${expressionCount}`);
});

test('DB-01: momo-refunds enforces canonical orders -> momo_refunds lock order in both Phase 3 and queryMomoRefundStatus', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/momo-refunds.js'), 'utf8');

  // Verify deterministic ORDER BY id ASC on getOrderRefundLedger FOR UPDATE
  assert.match(src, /FROM momo_refunds WHERE order_id = \$1 ORDER BY id ASC\$\{lock \? ' FOR UPDATE' : ''\}/);

  // Phase 3: SELECT id FROM orders WHERE id = $1 FOR UPDATE MUST appear before UPDATE momo_refunds
  const phase3Start = src.indexOf('// Phase 3:');
  assert.ok(phase3Start > 0);
  const phase3Chunk = src.slice(phase3Start, src.indexOf('async function queryMomoRefundStatus', phase3Start));
  const p3OrderLock = phase3Chunk.indexOf("SELECT id FROM orders WHERE id = $1 FOR UPDATE");
  const p3RefundUpdate = phase3Chunk.indexOf('UPDATE momo_refunds');
  assert.ok(p3OrderLock > 0 && p3RefundUpdate > 0 && p3OrderLock < p3RefundUpdate, 'Phase 3 must lock orders before updating momo_refunds');

  // queryMomoRefundStatus: SELECT id FROM orders WHERE id = $1 FOR UPDATE MUST appear before SELECT * FROM momo_refunds ... FOR UPDATE
  const queryChunk = src.slice(src.indexOf('async function queryMomoRefundStatus'));
  const qOrderLock = queryChunk.indexOf("SELECT id FROM orders WHERE id = $1 FOR UPDATE");
  const qRefundLock = queryChunk.indexOf("SELECT * FROM momo_refunds WHERE id = $1 FOR UPDATE");
  assert.ok(qOrderLock > 0 && qRefundLock > 0 && qOrderLock < qRefundLock, 'queryMomoRefundStatus must lock orders before momo_refunds');
});

test('BE-01 & BE-02: Mi 6 admin server returns 400 on malformed raw URL without unhandledRejection and 500 on pg_dump failure without partial HTTP 200', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-mi6-be-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const adminSrc = fs.readFileSync(path.join(ROOT, 'infra/mi6/admin/server.js'), 'utf8');
  assert.match(adminSrc, /try\s*\{\s*u = new URL\(req\.url \|\| '\/', 'http:\/\/x'\);/);
  assert.doesNotMatch(adminSrc, /d\.stdout\.pipe\(res\)/, '/api/pg/dump must stage and check exit code before writing HTTP 200');

  // Load the native handler with every permitted subprocess mocked; unknown host commands fail closed.
  const origAdminDataDir = process.env.ADMIN_DATA_DIR;
  process.env.ADMIN_DATA_DIR = tmpDir;
  t.after(() => {
    if (origAdminDataDir === undefined) delete process.env.ADMIN_DATA_DIR;
    else process.env.ADMIN_DATA_DIR = origAdminDataDir;
  });

  const origSpawn = cp.spawn;
  let mountCalls = 0;
  let spawnBehavior = 'fail_after_partial';
  let unhandledErrors = [];
  const onUnhandled = (err) => unhandledErrors.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    cp.spawn = origSpawn;
    process.off('unhandledRejection', onUnhandled);
  });

  cp.spawn = function mockedSpawn(cmd, args, opts) {
    if (cmd === '/usr/local/sbin/ubuntu-mount.sh' && Array.isArray(args) && args.length === 0) {
      mountCalls += 1;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      process.nextTick(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0, null);
      });
      return child;
    }
    if (String(cmd).endsWith('initctl') && Array.isArray(args) && args[0] === 'list') {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      process.nextTick(() => {
        child.stdout.write('node-app (gaeru) start/running, process 29221\npostgresql-chroot start/running, process 26886\n');
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0, null);
      });
      return child;
    }
    if (cmd === 'chroot' && Array.isArray(args) && args.some(a => String(a).includes('pg_dump'))) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => { child.killed = true; };
      process.nextTick(() => {
        if (spawnBehavior === 'fail_after_partial') {
          child.stdout.write('-- partial sql header\nCREATE TABLE broken;\n');
          child.stderr.write('pg_dump: error: connection terminated unexpectedly\n');
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 1, null);
        } else if (spawnBehavior === 'spawn_error') {
          child.stdout.end();
          child.stderr.end();
          child.emit('error', Object.assign(new Error('spawn chroot ENOENT'), { code: 'ENOENT' }));
        } else if (spawnBehavior === 'empty_zero_exit') {
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0, null);
        } else {
          child.stdout.write('-- PostgreSQL database dump\nSELECT 1;\n');
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0, null);
        }
      });
      return child;
    }
    throw new Error(`Unexpected host subprocess in isolated BE test: ${cmd}`);
  };
  assert.throws(() => cp.spawn('/audit-unexpected-command', []), /Unexpected host subprocess/);

  const serverPath = require.resolve('../infra/mi6/admin/server');
  delete require.cache[serverPath];
  const { server, _test } = require('../infra/mi6/admin/server');
  const { sessions } = _test;
  t.after(() => { delete require.cache[serverPath]; });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = server.address().port;

  // BE-01: Raw malformed URL MUST return HTTP 400 immediately without unhandledRejection
  const rawRes = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error('Request hung on malformed URL')); });
    sock.on('data', (c) => { data += c.toString('utf8'); });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
  assert.match(rawRes, /^HTTP\/1\.1 400 /);
  assert.equal(unhandledErrors.length, 0, `Unexpected unhandledRejection: ${unhandledErrors[0]?.message}`);

  // Subsequent healthy request works cleanly
  const meRes = await fetch(`http://127.0.0.1:${port}/api/me`, { headers: { Connection: 'close' } });
  assert.equal(meRes.status, 200);

  // Inject authenticated synthetic session for BE-02 dump probes
  const sid = 'a'.repeat(64);
  sessions.set(sid, { exp: Date.now() + 60000, idleExp: Date.now() + 60000 });
  const cookieHeader = { Cookie: `mi6sid=${sid}`, Connection: 'close' };

  const countTmpDumps = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('gaeru-pg-dump-')).length;
  const beforeTmp = countTmpDumps();

  // BE-02a: pg_dump partial stdout + exit 1 MUST return 500 JSON (never HTTP 200!)
  spawnBehavior = 'fail_after_partial';
  const failRes = await fetch(`http://127.0.0.1:${port}/api/pg/dump?db=gaeru_store`, { headers: cookieHeader });
  assert.equal(failRes.status, 500);
  const failJson = await failRes.json();
  assert.match(failJson.error, /pg_dump thất bại/);
  assert.equal(countTmpDumps(), beforeTmp, 'Failed pg_dump must remove temp file');

  // BE-02b: pg_dump spawn ENOENT MUST return 500 JSON
  spawnBehavior = 'spawn_error';
  const errRes = await fetch(`http://127.0.0.1:${port}/api/pg/dump?db=gaeru_store`, { headers: cookieHeader });
  assert.equal(errRes.status, 500);
  assert.equal(countTmpDumps(), beforeTmp);

  // BE-02c: empty 0-byte exit 0 dump MUST return 500 JSON
  spawnBehavior = 'empty_zero_exit';
  const emptyRes = await fetch(`http://127.0.0.1:${port}/api/pg/dump?db=gaeru_store`, { headers: cookieHeader });
  assert.equal(emptyRes.status, 500);
  assert.equal(countTmpDumps(), beforeTmp);

  // BE-02d: valid exit 0 dump returns HTTP 200 with exact Content-Length & SQL body, then cleans up temp file
  spawnBehavior = 'success';
  const okRes = await fetch(`http://127.0.0.1:${port}/api/pg/dump?db=gaeru_store`, { headers: cookieHeader });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('content-type'), 'application/sql');
  const sqlBody = await okRes.text();
  assert.equal(sqlBody, '-- PostgreSQL database dump\nSELECT 1;\n');
  assert.equal(Number(okRes.headers.get('content-length')), Buffer.byteLength(sqlBody));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(countTmpDumps(), beforeTmp, 'Completed download must clean up temp dump file');
  assert.equal(mountCalls, 4, 'Each dump case must use the mocked mount helper');

  // Instanced Upstart jobStatus regression: SERVICES passes 'node-app APP=gaeru' with empty inst
  _test.invalidateUpstartCache();
  const svcNode = await _test.jobStatus('node-app APP=gaeru', '');
  assert.deepEqual(svcNode, { state: 'start/running', running: true, pid: 29221 });
  const appNode = await _test.jobStatus('node-app', 'APP=gaeru');
  assert.deepEqual(appNode, { state: 'start/running', running: true, pid: 29221 });
  const badInjected = await _test.jobStatus('node-app APP=gaeru; id', '');
  assert.deepEqual(badInjected, { state: 'invalid', running: false, pid: null });
  const badSemi = await _test.jobStatus('node-app;id', '');
  assert.deepEqual(badSemi, { state: 'invalid', running: false, pid: null });
});

test('UI-01: checkout-flow gaeru:customer-updated resets vietnam-address controller, combobox & saved options', async () => {
  const dataset = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets/data/vietnam-addresses.json'), 'utf8'));
  const { window, document } = parseHTML(`<!doctype html><html><body>
    <form id="checkout-form">
      <details data-contact-details>
        <summary data-contact-summary></summary>
        <label data-saved-address-label hidden>
          <select data-saved-address><option value="">Địa chỉ mới</option></select>
        </label>
        <p data-address-status></p>
        <input name="name" required>
        <input name="email" required>
        <input name="phone" required>
        <label>Địa chỉ nhận hàng<input name="address" required></label>
        <label>Tỉnh / Thành phố<input name="city" required></label>
      </details>
    </form>
  </body></html>`);

  const ctx = vm.createContext({
    window,
    document,
    globalThis: window,
    URLSearchParams,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MutationObserver: window.MutationObserver || class MutationObserver { observe() {} disconnect() {} },
    fetch: async () => ({ ok: true, json: async () => dataset }),
    setTimeout,
    clearTimeout,
    console
  });
  window.GAERUCustomerSession = {
    customer: { id: 'cust-A', fullName: 'Khách A', email: 'a@example.com', phone: '0901111111' },
    async refresh() {}
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'vietnam-address.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'checkout-flow.js'), 'utf8'), ctx);

  window.GAERUAddress.setData(dataset);
  const form = document.getElementById('checkout-form');
  window.GAERUAddress.enhance(form);
  // Linkedom does not implement HTMLFormElement.elements, HTMLSelectElement.value, or HTMLSelectElement.remove
  const citySelect = form.querySelector('[name="city"]');
  let cityVal = '';
  Object.defineProperty(citySelect, 'value', { configurable: true, get: () => cityVal, set: (v) => { cityVal = String(v ?? ''); } });
  const savedSel = form.querySelector('[data-saved-address]');
  let savedVal = '';
  Object.defineProperty(savedSel, 'value', { configurable: true, get: () => savedVal, set: (v) => { savedVal = String(v ?? ''); } });
  Object.defineProperty(savedSel, 'options', { configurable: true, get: () => savedSel.querySelectorAll('option') });
  const namedEls = {};
  for (const el of form.querySelectorAll('input[name], select[name], textarea[name]')) {
    namedEls[el.getAttribute('name')] = el;
  }
  Object.defineProperty(form, 'elements', { value: namedEls, configurable: true });

  await window.GAERUCheckout.hydrateContact({
    root: { shippingRates: { 'Hà Nội': 0 } },
    form,
    request: async () => ({
      addresses: [{
        id: 'addr-1',
        label: 'Nhà riêng',
        isDefault: true,
        fullName: 'Khách A',
        phone: '0901111111',
        address: '12 Điện Biên Phủ, Phường Ba Đình',
        city: 'Hà Nội'
      }]
    }),
    updateTotal() {}
  });

  // Confirm autofilled state before logout
  assert.equal(form.elements.city.value, 'Hà Nội');
  assert.match(window.GAERUAddress.getAddress(form, { validate: false }), /Phường Ba Đình/);
  const proxy = form.querySelector('.vn-address-choice');
  assert.ok(proxy && proxy.value.includes('Phường Ba Đình'));

  // Simulate customer logout / account change
  window.GAERUCustomerSession.customer = null;
  document.dispatchEvent(new window.Event('gaeru:customer-updated'));

  assert.equal(form.elements.city.value, '');
  assert.equal(form.elements.address.value, '');
  assert.equal(proxy.value, '', 'Combobox display must be cleared on account change');
  assert.equal(savedSel.options.length, 1, 'Previous account saved address options must be removed');
  assert.equal(citySelect.dataset.wardCode, undefined, 'Previous ward code must be cleared');

  // Typing a new street MUST NOT concatenate previous account's ward
  form.elements.address.value = '99 Nguyễn Trãi';
  assert.equal(window.GAERUAddress.getAddress(form, { validate: false }), '99 Nguyễn Trãi');
});

test('OPS release entry points embed the current recovery helper as valid Bash programs', () => {
  const bashBin = findBashBin();
  assert.ok(bashBin, 'Bash is required to verify the deployment and rollback programs');
  const helper = fs.readFileSync(path.join(ROOT, 'scripts/mi6-release-lifecycle.sh'), 'utf8').replace(/\r\n/g, '\n');
  for (const filename of ['sync-to-mi6.ps1', 'rollback-mi6.ps1']) {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', filename), 'utf8').replace(/\r\n/g, '\n');
    const marker = filename === 'sync-to-mi6.ps1' ? "$remoteTemplate = @'\n" : "$remote = @'\n";
    const start = src.indexOf(marker);
    assert.notEqual(start, -1, filename);
    const end = src.indexOf("\n'@", start);
    assert.ok(end > start, filename);
    const program = src.slice(start + marker.length, end).replace('__LIFECYCLE_HELPERS__', helper);
    assert.equal(program.includes('__LIFECYCLE_HELPERS__'), false);
    const parsed = cp.spawnSync(bashBin, ['-n'], { input: program, encoding: 'utf8', windowsHide: true });
    assert.equal(parsed.status, 0, filename + ': ' + (parsed.stderr || parsed.stdout));
  }
});
