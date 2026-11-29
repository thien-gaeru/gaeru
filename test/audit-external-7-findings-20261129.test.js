'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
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

  // Load infra/mi6/admin/server.js directly via its native module.exports ({ server, _test }) with mocked cp.spawn/execFile
  const origAdminDataDir = process.env.ADMIN_DATA_DIR;
  process.env.ADMIN_DATA_DIR = tmpDir;
  t.after(() => {
    if (origAdminDataDir === undefined) delete process.env.ADMIN_DATA_DIR;
    else process.env.ADMIN_DATA_DIR = origAdminDataDir;
  });

  const origSpawn = cp.spawn;
  const origExecFile = cp.execFile;
  const origCreateReadStream = fs.createReadStream;
  let spawnBehavior = 'fail_after_partial';
  let unhandledErrors = [];
  let mountCalls = 0;
  let pgDumpCalls = 0;
  let initctlCalls = 0;
  const trackedDumpStreams = [];
  const onUnhandled = (err) => unhandledErrors.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    for (const s of trackedDumpStreams) {
      try { if (!s.destroyed) s.destroy(); } catch {}
    }
    cp.spawn = origSpawn;
    cp.execFile = origExecFile;
    fs.createReadStream = origCreateReadStream;
    process.off('unhandledRejection', onUnhandled);
  });

  fs.createReadStream = function spiedCreateReadStream(file, opts) {
    const stream = origCreateReadStream.call(fs, file, opts);
    if (String(file).includes('gaeru-pg-dump-')) trackedDumpStreams.push(stream);
    return stream;
  };

  // TEST-PATCH-01: Fail-closed subprocess isolation — never fall through to real host helpers
  cp.execFile = function mockedExecFile(file, args) {
    throw new Error(`Unexpected cp.execFile in isolated BE test: ${file} ${JSON.stringify(args || [])}`);
  };
  cp.spawn = function mockedSpawn(cmd, args) {
    if (String(cmd).includes('ubuntu-mount')) {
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
      initctlCalls += 1;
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
      pgDumpCalls += 1;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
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
        } else if (spawnBehavior === 'large_8mb_abort') {
          child.stdout.end(Buffer.alloc(8 * 1024 * 1024, 0x78));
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
    throw new Error(`Unexpected cp.spawn in isolated BE test: ${cmd} ${JSON.stringify(args || [])}`);
  };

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

  // BE-PATCH-01: Client abort mid-download on 8 MiB dump MUST destroy ReadStream, close FD & unlink temp file
  spawnBehavior = 'large_8mb_abort';
  const abortStreamStart = trackedDumpStreams.length;
  await new Promise((resolve, reject) => {
    const reqAbort = http.get({
      host: '127.0.0.1',
      port,
      path: '/api/pg/dump?db=gaeru_store',
      headers: { Cookie: `mi6sid=${sid}` }
    }, (resAbort) => {
      assert.equal(resAbort.statusCode, 200);
      resAbort.once('data', (chunk) => {
        assert.ok(chunk.length > 0);
        resAbort.destroy();
        reqAbort.destroy();
        resolve();
      });
    });
    reqAbort.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
  await new Promise((r) => setTimeout(r, 250));
  const abortedStreams = trackedDumpStreams.slice(abortStreamStart);
  assert.equal(abortedStreams.length, 1, 'Expected 1 ReadStream created for aborted 8 MiB dump');
  const abortedRs = abortedStreams[0];
  assert.equal(abortedRs.destroyed, true, 'BE-PATCH-01: ReadStream must be destroyed on client abort');
  assert.equal(abortedRs.closed, true, 'BE-PATCH-01: ReadStream must be closed on client abort');
  let fdStillOpen = false;
  if (abortedRs.fd !== null && abortedRs.fd !== undefined) {
    try { fs.fstatSync(abortedRs.fd); fdStillOpen = true; } catch {}
  }
  assert.equal(fdStillOpen, false, 'BE-PATCH-01: Underlying FD must be closed (no FD leak)');
  assert.equal(countTmpDumps(), beforeTmp, 'BE-PATCH-01: Temp file must be unlinked after FD closes');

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

  assert.equal(mountCalls, 5, 'All 5 /api/pg/dump calls must hit mocked ubuntu-mount spawn');
  assert.equal(pgDumpCalls, 5, 'All 5 /api/pg/dump calls must hit mocked pg_dump spawn');
  assert.ok(initctlCalls >= 1, 'jobStatus must hit mocked initctl spawn');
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

test('OPS-01, PA-OPS-01 & OPS-02: rollback preserves/restores working deps on every failure; deploy stages npm pre-cutover & rolls back real files on HUP/swap/reload/health failures', (t) => {
  const bashBin = findBashBin();
  if (!bashBin) {
    t.skip('Bash binary not available');
    return;
  }
  const crypto = require('node:crypto');
  const forward = (p) => p.replace(/\\/g, '/');
  const gitIn = (dir, ...args) => cp.execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-rb-test-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));

  const makeGitFixture = (name) => {
    const root = path.join(fixture, name);
    const rel = path.join(root, 'storage/releases/rel-a');
    const act = path.join(root, 'storage/apps/gaeru');
    fs.mkdirSync(path.join(rel, 'src'), { recursive: true });
    fs.mkdirSync(path.join(rel, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(act, 'logs'), { recursive: true });
    for (const d of ['tmp', 'run', 'etc/init', 'storage/releases/.node_modules_cache']) {
      fs.mkdirSync(path.join(root, d), { recursive: true });
    }
    fs.writeFileSync(path.join(rel, 'src/app.js'), 'version-one');
    fs.writeFileSync(path.join(rel, 'src/cluster-master.js'), 'master-one');
    fs.writeFileSync(path.join(rel, 'src/cluster.js'), 'cluster-one');
    fs.writeFileSync(path.join(rel, 'package-lock.json'), '{"version":"one"}');
    fs.writeFileSync(path.join(rel, 'package.json'), '{"name":"fixture","version":"1.0.0"}');
    fs.writeFileSync(path.join(rel, 'scripts/node-app.conf'), 'config-one');
    gitIn(rel, 'init', '--quiet');
    gitIn(rel, 'add', '.');
    gitIn(rel, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'A');
    const shaA = gitIn(rel, 'rev-parse', 'HEAD');

    fs.cpSync(rel, act, { recursive: true });
    fs.writeFileSync(path.join(act, 'src/app.js'), 'version-two');
    fs.writeFileSync(path.join(act, 'src/cluster-master.js'), 'master-two');
    fs.writeFileSync(path.join(act, 'package-lock.json'), '{"version":"two"}');
    fs.writeFileSync(path.join(act, 'src/new-only.js'), 'obsolete-b');
    gitIn(act, 'add', '.');
    gitIn(act, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'B');
    const shaB = gitIn(act, 'rev-parse', 'HEAD');

    fs.mkdirSync(path.join(act, 'node_modules/fixture-dep'), { recursive: true });
    fs.writeFileSync(path.join(act, 'node_modules/fixture-dep/version.txt'), 'two');
    fs.writeFileSync(path.join(root, 'etc/init/node-app.conf'), 'config-two');

    const hashA = crypto.createHash('sha256').update('{"version":"one"}').digest('hex');
    const hashB = crypto.createHash('sha256').update('{"version":"two"}').digest('hex');
    const cacheA = path.join(root, 'storage/releases/.node_modules_cache', hashA);
    fs.mkdirSync(path.join(cacheA, 'fixture-dep'), { recursive: true });
    fs.writeFileSync(path.join(cacheA, 'fixture-dep/version.txt'), 'one');
    fs.writeFileSync(path.join(cacheA, '.gaeru-lock-sha256'), `${hashA}\n`);
    return { root, rel, act, shaA, shaB, hashA, hashB, cacheA };
  };

  // --- OPS-02: Verify rollback_release() defined BEFORE cutover & real recovery on HUP/rc5/rc4/restart/health/npm/swap failures ---
  const syncSrc = fs.readFileSync(path.join(ROOT, 'scripts/sync-to-mi6.ps1'), 'utf8').replace(/\r\n/g, '\n');
  const syncRemote = syncSrc.split("$remoteTemplate = @'\n")[1].split("\n'@")[0];
  const rbDefIdx = syncRemote.indexOf('rollback_release() {');
  const cutoverIdx = syncRemote.indexOf('CUTOVER_STARTED=1');
  const npmStageIdx = syncRemote.indexOf('Staging production node_modules');
  const reloadBlockIdx = syncRemote.indexOf('if [ "$RELOAD_MODE" != "skip" ]; then');
  assert.ok(rbDefIdx > 0 && cutoverIdx > rbDefIdx, 'rollback_release() MUST be defined BEFORE live cutover');
  assert.ok(npmStageIdx > 0 && npmStageIdx < cutoverIdx, 'npm ci staging MUST occur BEFORE live cutover');
  assert.ok(reloadBlockIdx > cutoverIdx, 'reload block MUST occur AFTER cutover');

  const syncHostIdx = syncRemote.indexOf('\nsync_host_file()', reloadBlockIdx);
  const cleanupAndRbDef = syncRemote.slice(syncRemote.indexOf('LOCK_OWNED=0'), syncRemote.indexOf('exec 9>'));
  const reloadFragment = syncRemote.slice(reloadBlockIdx, syncHostIdx);

  for (const scenario of [
    { name: 'rolling_reload_rc5', mode: 'hup', killRc: 0, verifyRc: 5, healthOk: 1, expectExit: 1 },
    { name: 'rolling_reload_rc4', mode: 'hup', killRc: 0, verifyRc: 4, healthOk: 1, expectExit: 1 },
    { name: 'hup_command_fail', mode: 'hup', killRc: 9, verifyRc: 0, healthOk: 1, expectExit: 9 },
    { name: 'restart_verify_fail', mode: 'restart', killRc: 0, verifyRc: 3, healthOk: 1, expectExit: 1 },
    { name: 'health_check_fail', mode: 'hup', killRc: 0, verifyRc: 0, healthOk: 0, expectExit: 1 },
  ]) {
    const f = makeGitFixture(`ops2-${scenario.name}`);
    const oldList = path.join(f.root, 'tmp/old.list');
    const newList = path.join(f.root, 'tmp/new.list');
    fs.writeFileSync(oldList, gitIn(f.rel, 'ls-files').split('\n').sort().join('\n') + '\n');
    fs.writeFileSync(newList, gitIn(f.act, 'ls-files').split('\n').sort().join('\n') + '\n');
    const oldNmDir = path.join(f.root, 'storage/apps/.gaeru-node-modules-old.test');
    fs.mkdirSync(path.join(oldNmDir, 'fixture-dep'), { recursive: true });
    fs.writeFileSync(path.join(oldNmDir, 'fixture-dep/version.txt'), 'one');

    const mapPaths = (s) => s
      .replaceAll('/storage', `${forward(f.root)}/storage`)
      .replaceAll('/etc/init', `${forward(f.root)}/etc/init`)
      .replaceAll('/tmp', `${forward(f.root)}/tmp`)
      .replace(/sleep 2/g, 'true')
      .replace(/sleep 1/g, 'true')
      .replace(/sleep 0\.5/g, 'true')
      .replace(/seq 1 75/g, 'seq 1 2')
      .replace(/seq 1 30/g, 'seq 1 2')
      .replace(/seq 1 20/g, 'seq 1 2');

    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `APP_DIR=${JSON.stringify(forward(f.act))}`,
      `CODE_TAR="" GIT_TAR="" DEPLOY_LOCK=${JSON.stringify(forward(path.join(f.root, 'run/lock')))}`,
      `OLD_LIST=${JSON.stringify(forward(oldList))}`,
      `NEW_LIST=${JSON.stringify(forward(newList))}`,
      `RELOAD_MODE=${scenario.mode}`,
      'OLD_NODE_CONF_SHA=a; NEW_NODE_CONF_SHA=a; OLD_MASTER_SHA=a; NEW_MASTER_SHA=a; OLD_CLUSTER_SHA=a; NEW_CLUSTER_SHA=a',
      'RELOAD_STATUS_FILE=/nonexistent/status.json',
      `EXPECTED_SHA=${f.shaB}`,
      'pgrep(){ printf 123; }',
      'pkill(){ return 0; }',
      'chown(){ return 0; }',
      'initctl(){ if [ "${1:-}" = "status" ]; then echo "node-app start/running, process 123"; fi; return 0; }',
      `kill(){ return ${scenario.killRc}; }`,
      'run_mi6_node(){ if [ "${1:-}" = "-e" ] && printf "%s" "${2:-}" | grep -q "d.status"; then return ' + (scenario.healthOk ? '0' : '1') + '; fi; printf 0; }',
      `verify_workers_on_release(){ return ${scenario.verifyRc}; }`,
      `curl(){ if [ "$*" = "-fsS --max-time 3 http://127.0.0.1:3000/api/health" ]; then echo '{"status":"ok"}'; else echo ${scenario.healthOk ? '200' : '503'}; fi; }`,
      mapPaths(cleanupAndRbDef),
      `PREV_RELEASE_LINK=${JSON.stringify(forward(f.rel))}`,
      `OLD_NM=${JSON.stringify(forward(oldNmDir))}`,
      'CUTOVER_STARTED=1',
      mapPaths(reloadFragment)
    ].join('\n');

    const shPath = path.join(f.root, 'run.sh');
    fs.writeFileSync(shPath, script, 'utf8');
    const run = cp.spawnSync(bashBin, [forward(shPath)], { encoding: 'utf8' });
    assert.equal(run.status, scenario.expectExit, `${scenario.name}: expected exit ${scenario.expectExit}, got ${run.status}: ${run.stderr}`);
    assert.match(run.stderr, /ROLLBACK:/, `${scenario.name}: must invoke real rollback_release`);
    assert.equal(fs.readFileSync(path.join(f.act, 'src/app.js'), 'utf8'), 'version-one', `${scenario.name}: must restore version-one code`);
    assert.equal(fs.existsSync(path.join(f.act, 'src/new-only.js')), false, `${scenario.name}: must remove obsolete file from B`);
    assert.equal(fs.readFileSync(path.join(f.act, 'node_modules/fixture-dep/version.txt'), 'utf8'), 'one', `${scenario.name}: must restore previous node_modules`);
  }

  // OPS-02 pre-cutover npm ci failure MUST leave live APP_DIR untouched (code A, lock A, deps A) & exit 42
  {
    const f = makeGitFixture('ops2-npm-precutover-fail');
    const relB = path.join(f.root, 'storage/releases/rel-b');
    fs.cpSync(f.act, relB, { recursive: true });
    fs.rmSync(path.join(relB, 'node_modules'), { recursive: true, force: true });
    // Active starts cleanly on release A with deps A
    fs.rmSync(f.act, { recursive: true, force: true });
    fs.cpSync(f.rel, f.act, { recursive: true });
    fs.mkdirSync(path.join(f.act, 'node_modules/fixture-dep'), { recursive: true });
    fs.writeFileSync(path.join(f.act, 'node_modules/fixture-dep/version.txt'), 'one');

    const npmPreFrag = syncRemote.slice(syncRemote.indexOf('PREV_RELEASE_LINK=$(readlink'), syncRemote.indexOf('CUTOVER_STARTED=1'));
    const mapPaths = (s) => s
      .replaceAll('/storage', `${forward(f.root)}/storage`)
      .replaceAll('/etc/init', `${forward(f.root)}/etc/init`)
      .replaceAll('/tmp', `${forward(f.root)}/tmp`)
      .replace('/usr/local/sbin/ubuntu-mount.sh', ':');
    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `APP_DIR=${JSON.stringify(forward(f.act))}`,
      `RELEASE_DIR=${JSON.stringify(forward(relB))}`,
      `OLD_LOCK_SHA=${f.hashA}`,
      `CODE_TAR="" GIT_TAR="" DEPLOY_LOCK=${JSON.stringify(forward(path.join(f.root, 'run/lock')))}`,
      `OLD_LIST=${JSON.stringify(forward(path.join(f.root, 'tmp/old.list')))}`,
      `NEW_LIST=${JSON.stringify(forward(path.join(f.root, 'tmp/new.list')))}`,
      'chown(){ return 0; }',
      'env(){ printf "INJECTED_NPM_CI_FAIL\\n" >&2; return 42; }',
      mapPaths(cleanupAndRbDef),
      mapPaths(npmPreFrag)
    ].join('\n');
    const shPath = path.join(f.root, 'npm-fail.sh');
    fs.writeFileSync(shPath, script, 'utf8');
    const run = cp.spawnSync(bashBin, [forward(shPath)], { encoding: 'utf8' });
    assert.equal(run.status, 42, `npm ci failure must preserve exit 42, got ${run.status}: ${run.stderr}`);
    assert.equal(fs.readFileSync(path.join(f.act, 'src/app.js'), 'utf8'), 'version-one', 'Live app code must remain untouched on pre-cutover npm failure');
    assert.equal(fs.readFileSync(path.join(f.act, 'package-lock.json'), 'utf8'), '{"version":"one"}', 'Live lockfile must remain untouched');
    assert.equal(fs.readFileSync(path.join(f.act, 'node_modules/fixture-dep/version.txt'), 'utf8'), 'one', 'Live deps must remain untouched');
    assert.equal(fs.existsSync(path.join(f.act, 'src/new-only.js')), false, 'No new release files may leak into live APP_DIR');
  }

  // OPS-02 post-cutover node_modules swap failure MUST invoke EXIT-trap rollback_release & restore code A + deps A
  {
    const f = makeGitFixture('ops2-swap-fail');
    const oldList = path.join(f.root, 'tmp/old.list');
    const newList = path.join(f.root, 'tmp/new.list');
    fs.writeFileSync(oldList, gitIn(f.rel, 'ls-files').split('\n').sort().join('\n') + '\n');
    fs.writeFileSync(newList, gitIn(f.act, 'ls-files').split('\n').sort().join('\n') + '\n');
    fs.writeFileSync(path.join(f.act, 'node_modules/fixture-dep/version.txt'), 'one');
    const swapFrag = syncRemote.slice(syncRemote.indexOf('# Swap pre-staged production node_modules'), syncRemote.indexOf('RELOAD_STATUS_FILE='));
    const mapPaths = (s) => s
      .replaceAll('/storage', `${forward(f.root)}/storage`)
      .replaceAll('/etc/init', `${forward(f.root)}/etc/init`)
      .replaceAll('/tmp', `${forward(f.root)}/tmp`);
    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `APP_DIR=${JSON.stringify(forward(f.act))}`,
      `CODE_TAR="" GIT_TAR="" DEPLOY_LOCK=${JSON.stringify(forward(path.join(f.root, 'run/lock')))}`,
      `OLD_LIST=${JSON.stringify(forward(oldList))}`,
      `NEW_LIST=${JSON.stringify(forward(newList))}`,
      `NEW_LOCK_SHA=${f.hashB}`,
      `LOCK_STAMP=${JSON.stringify(forward(path.join(f.act, 'node_modules/.gaeru-lock-sha256')))}`,
      'NEED_NPM_CI=1',
      'OLD_NODE_CONF_SHA=a; NEW_NODE_CONF_SHA=a; OLD_MASTER_SHA=a; NEW_MASTER_SHA=a; OLD_CLUSTER_SHA=a; NEW_CLUSTER_SHA=a',
      'pgrep(){ printf 123; }',
      'pkill(){ return 0; }',
      'initctl(){ return 0; }',
      'kill(){ return 0; }',
      'chown(){ return 0; }',
      'mv(){ if [ "${1:-}" = "${NPM_STAGE:-}/node_modules" ] && [ "${2:-}" = "$APP_DIR/node_modules" ]; then printf "INJECTED_SWAP_FAIL\\n" >&2; return 18; fi; command mv "$@"; }',
      mapPaths(cleanupAndRbDef),
      `PREV_RELEASE_LINK=${JSON.stringify(forward(f.rel))}`,
      'mkdir -p "$NPM_STAGE/node_modules/fixture-dep"; printf two > "$NPM_STAGE/node_modules/fixture-dep/version.txt"',
      'CUTOVER_STARTED=1',
      mapPaths(swapFrag)
    ].join('\n');
    const shPath = path.join(f.root, 'swap-fail.sh');
    fs.writeFileSync(shPath, script, 'utf8');
    const run = cp.spawnSync(bashBin, [forward(shPath)], { encoding: 'utf8' });
    assert.equal(run.status, 18, `Swap failure must preserve exit 18, got ${run.status}: ${run.stderr}`);
    assert.match(run.stderr, /ROLLBACK:/, 'EXIT trap must trigger rollback_release on swap failure');
    assert.equal(fs.readFileSync(path.join(f.act, 'src/app.js'), 'utf8'), 'version-one', 'Code must be reverted to version-one');
    assert.equal(fs.existsSync(path.join(f.act, 'src/new-only.js')), false, 'Obsolete file must be removed');
    assert.equal(fs.readFileSync(path.join(f.act, 'node_modules/fixture-dep/version.txt'), 'utf8'), 'one', 'Previous working deps must be restored');
  }

  // --- OPS-01 & PA-OPS-01: Run exact embedded rollback-mi6.ps1 shell across success + fault-injection cases ---
  const rbSrc = fs.readFileSync(path.join(ROOT, 'scripts/rollback-mi6.ps1'), 'utf8').replace(/\r\n/g, '\n');
  const rbShellRaw = rbSrc.split("$remote = @'\n")[1].split("\n'@.Replace")[0];

  for (const name of ['manual-cache-copy-failure', 'manual-npm-swap-failure', 'manual-stale-worker', 'manual-success']) {
    const f = makeGitFixture(`ops1-${name}`);
    let rbShell = rbShellRaw
      .replaceAll('/storage', `${forward(f.root)}/storage`)
      .replaceAll('/tmp', `${forward(f.root)}/tmp`)
      .replaceAll('/run', `${forward(f.root)}/run`)
      .replaceAll('/etc/init', `${forward(f.root)}/etc/init`)
      .replace('/usr/local/sbin/ubuntu-mount.sh', ':')
      .replace(`RELEASE_DIR="${forward(f.root)}/storage/releases/$TARGET_SHA"`, `RELEASE_DIR=${JSON.stringify(forward(f.rel))}`)
      .replace('__TARGET_SHA__', f.shaA);

    const statusObj = {
      numWorkers: 1,
      reloadSeq: 2,
      status: 'running',
      workers: [{ slot: 0, pid: process.pid, alive: true, ready: true, releaseSha: name === 'manual-stale-worker' ? f.shaB : f.shaA }]
    };
    const seedPath = path.join(f.root, 'seed.json');
    fs.writeFileSync(seedPath, JSON.stringify(statusObj));

    const stubs = [
      '#!/usr/bin/env bash',
      'pgrep(){ printf 123; }',
      'pkill(){ return 0; }',
      'kill(){ return 0; }',
      'sleep(){ return 0; }',
      'flock(){ return 0; }',
      'chown(){ return 0; }',
      `initctl(){ if [ "\${1:-}" = "start" ]; then command cp -f ${JSON.stringify(forward(seedPath))} ${JSON.stringify(forward(path.join(f.act, 'logs/cluster-reload-status.json')))}; fi; return 0; }`,
      'curl(){ if printf "%s" "$*" | grep -q "/api/health"; then printf \'{"status":"ok"}\'; else printf 200; fi; }'
    ];
    if (name === 'manual-cache-copy-failure') {
      stubs.push('cp(){ if [ "${1:-}" = "-a" ] && [ "${2:-}" = "${NM_CACHE:-}" ]; then printf "INJECTED_CACHE_COPY_FAIL\\n" >&2; return 28; fi; command cp "$@"; }');
    }
    if (name === 'manual-npm-swap-failure') {
      fs.renameSync(f.cacheA, `${f.cacheA}-disabled`);
      stubs.push('env(){ mkdir -p "$NPM_STAGE/node_modules/fixture-dep"; printf one > "$NPM_STAGE/node_modules/fixture-dep/version.txt"; return 0; }');
      stubs.push('mv(){ if [ "${1:-}" = "${NPM_STAGE:-}/node_modules" ] && [ "${2:-}" = "$APP_DIR/node_modules" ]; then printf "INJECTED_NPM_SWAP_FAIL\\n" >&2; return 18; fi; command mv "$@"; }');
    }

    const shPath = path.join(f.root, 'rb.sh');
    fs.writeFileSync(shPath, `${stubs.join('\n')}\n${rbShell}\n`, 'utf8');
    const run = cp.spawnSync(bashBin, [forward(shPath)], { encoding: 'utf8' });
    const depFile = path.join(f.act, 'node_modules/fixture-dep/version.txt');
    const oldBackups = fs.readdirSync(path.join(f.root, 'storage/apps')).filter((n) => n.startsWith('.gaeru-rb-nm-old.'));

    if (name === 'manual-cache-copy-failure') {
      assert.equal(run.status, 28, `PA-OPS-01 cache copy fail must exit 28: ${run.stderr}`);
      assert.doesNotMatch(run.stdout, /ROLLBACK_VERIFIED/);
      assert.equal(fs.readFileSync(depFile, 'utf8'), 'two', 'PA-OPS-01: active working deps MUST stay intact when cache copy fails');
    } else if (name === 'manual-npm-swap-failure') {
      assert.equal(run.status, 18, `PA-OPS-01 npm swap fail must exit 18: ${run.stderr}`);
      assert.doesNotMatch(run.stdout, /ROLLBACK_VERIFIED/);
      assert.equal(fs.readFileSync(depFile, 'utf8'), 'two', 'PA-OPS-01: cleanup trap MUST restore OLD_NM back to node_modules on swap failure');
    } else if (name === 'manual-stale-worker') {
      assert.notEqual(run.status, 0, 'OPS-01 stale worker MUST fail closed');
      assert.doesNotMatch(run.stdout, /ROLLBACK_VERIFIED/);
      assert.equal(oldBackups.length, 1, 'PA-OPS-01: previous working deps backup MUST be preserved on post-swap failure');
    } else {
      assert.equal(run.status, 0, run.stderr || run.stdout);
      assert.match(run.stdout, new RegExp(`ROLLBACK_VERIFIED=${f.shaA} readyz=200`));
      assert.equal(fs.readFileSync(path.join(f.act, 'src/app.js'), 'utf8'), 'version-one');
      assert.equal(fs.existsSync(path.join(f.act, 'src/new-only.js')), false);
      assert.equal(fs.readFileSync(depFile, 'utf8'), 'one');
      assert.equal(oldBackups.length, 0, 'Old deps backup should be cleaned up ONLY after rollback succeeds');
    }
  }
});
