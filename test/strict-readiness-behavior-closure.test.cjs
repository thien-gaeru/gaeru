'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { parseHTML } = require('linkedom');
const gate = require('../src/lib/readiness-gate');

const READY = { status: 'ready', isReady: true, db: 'ok' };
const DOWN = { status: 'degraded', error: 'DB_UNAVAILABLE', isReady: false };
const INITIALIZING = { status: 'initializing', isReady: false };
const FAILED = { status: 'failed', error: 'STARTUP_FAILED', isReady: false };
const publicFailure = {
  error: 'SERVICE_INITIALIZING',
  message: 'Hệ thống đang khởi động, vui lòng thử lại sau giây lát.'
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function begin(middleware, supplied = {}, withHeaders = true) {
  const req = { path: '/readyz', query: {}, headers: {}, socket: { remoteAddress: '127.0.0.1' }, ...supplied };
  const result = { code: null, body: null, type: null, headers: {}, next: 0 };
  const res = {
    status(code) { result.code = code; return this; },
    json(body) { result.body = body; return this; },
    type(value) { result.type = value; return this; },
    send(body) { result.body = body; return this; }
  };
  if (withHeaders) res.setHeader = (key, value) => { result.headers[key.toLowerCase()] = value; };
  let returned;
  assert.doesNotThrow(() => { returned = middleware(req, res, () => { result.next++; }); }, 'Valid middleware request must not throw');
  const done = Promise.resolve(returned).then(() => result, error => {
    assert.fail('Valid readiness request must resolve a response rather than reject: ' + String(error?.name));
  });
  return { result, done };
}
async function response(middleware, supplied, withHeaders) {
  const call = begin(middleware, supplied, withHeaders);
  // Every caller of this helper supplies an immediately settling probe.
  // Check the observable response after draining microtasks, before awaiting
  // the promise, so a broken probe race is an assertion failure, not a hang.
  await microtasks();
  assert.ok(call.result.code !== null || call.result.next > 0, 'A settled probe must respond; ordinary traffic must respond or continue');
  return call.done;
}
async function microtasks() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
async function withClock(work) {
  const original = { now: Date.now, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  let now = 10000, sequence = 0;
  const timers = new Map();
  Date.now = () => now;
  global.setTimeout = (callback, milliseconds) => {
    const handle = { id: ++sequence, unref() { return this; } };
    timers.set(handle, { callback, at: now + milliseconds, milliseconds });
    return handle;
  };
  global.clearTimeout = handle => timers.delete(handle);
  const clock = {
    get now() { return now; },
    pendingDelays() { return [...timers.values()].map(t => t.milliseconds); },
    async advance(milliseconds) {
      now += milliseconds;
      for (const [handle, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(handle); timer.callback(); }
      }
      await microtasks();
    }
  };
  try { return await work(clock); }
  finally { Date.now = original.now; global.setTimeout = original.setTimeout; global.clearTimeout = original.clearTimeout; }
}
test.beforeEach(() => gate.resetReadinessForTesting());
test.afterEach(() => gate.resetReadinessForTesting());

test('readiness state is boolean, snapshots cannot mutate it, and reset restores the public defaults', async () => {
  assert.deepEqual(gate.getReadiness(), { isReady: true, startupError: null, hasDbProbe: false });
  for (const value of [false, 0, '', null]) { gate.setReady(value); assert.equal(gate.isAppReady(), false); }
  for (const value of [true, 1, 'ready', {}]) { gate.setReady(value); assert.equal(gate.isAppReady(), true); }
  gate.setReady(false); gate.setReady(); assert.equal(gate.isAppReady(), true);
  const error = new Error('synthetic private startup diagnostic');
  gate.setStartupError(error); gate.setDbProbe(() => {});
  assert.deepEqual(gate.getReadiness(), { isReady: false, startupError: error, hasDbProbe: true });
  const copy = gate.getReadiness(); copy.isReady = true; copy.startupError = null; copy.hasDbProbe = false;
  assert.deepEqual(gate.getReadiness(), { isReady: false, startupError: error, hasDbProbe: true });
  gate.resetReadinessForTesting();
  assert.deepEqual(gate.getReadiness(), { isReady: true, startupError: null, hasDbProbe: false });
  assert.deepEqual((await response(gate.readinessMiddleware)).body, { status: 'ready', isReady: true });
});

test('both liveness endpoints stay HTTP200 through initializing and failed startup without touching the DB', async () => {
  let calls = 0; gate.setDbProbe(() => { calls++; throw Error('must not probe liveness'); });
  for (const ready of [true, false]) {
    gate.setReady(ready);
    for (const path of ['/healthz', '/livez']) {
      const result = await response(gate.readinessMiddleware, { path, query: undefined, headers: undefined, socket: undefined });
      assert.equal(result.code, 200); assert.equal(result.next, 0);
      assert.deepEqual(result.body, { status: ready ? 'ready' : 'initializing', isReady: ready });
      assert.equal(result.headers['cache-control'], 'no-store');
    }
  }
  gate.setStartupError(Error('synthetic internal detail'));
  const failed = await response(gate.readinessMiddleware, { path: '/livez' }, false);
  assert.equal(failed.code, 200); assert.deepEqual(failed.body, { status: 'initializing', isReady: false });
  assert.equal(calls, 0);
});

test('readiness has distinct ready, initializing and sanitized failed responses without a configured probe', async () => {
  let result = await response(gate.readinessMiddleware, {}, false);
  assert.equal(result.code, 200); assert.deepEqual(result.body, { status: 'ready', isReady: true });
  gate.setReady(false); result = await response(gate.readinessMiddleware);
  assert.equal(result.code, 503); assert.deepEqual(result.body, INITIALIZING); assert.equal(result.headers['cache-control'], 'no-store');
  gate.setStartupError(Error('must stay private')); gate.setReady(true);
  result = await response(gate.readinessMiddleware);
  assert.equal(result.code, 503); assert.deepEqual(result.body, FAILED);
  assert.equal(JSON.stringify(result).includes('must stay private'), false);
});

test('unready business responses are JSON503 with no-store, retry and browser protection headers', async () => {
  gate.setReady(false);
  for (const accepts of [undefined, false, () => false]) {
    const result = await response(gate.readinessMiddleware, { path: '/api/orders', accepts });
    assert.equal(result.code, 503); assert.equal(result.next, 0); assert.deepEqual(result.body, publicFailure);
    assert.deepEqual(result.headers, { 'retry-after': '1', 'cache-control': 'no-store, must-revalidate', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
  }
  gate.setReady(true);
  const ready = await response(gate.readinessMiddleware, { path: '/api/orders' });
  assert.equal(ready.next, 1); assert.equal(ready.code, null); assert.equal(ready.body, null); assert.deepEqual(ready.headers, {});
});

test('HTML503 is an accessible Vietnamese fallback with refresh and a restrictive CSP', async () => {
  gate.setReady(false); let queried = null;
  const result = await response(gate.readinessMiddleware, { path: '/', accepts(value) { queried = value; return 'html'; } });
  assert.equal(queried, 'html'); assert.equal(result.code, 503); assert.equal(result.type, 'html'); assert.equal(result.next, 0);
  assert.equal(result.headers.refresh, '2');
  assert.equal(result.headers['content-security-policy'], "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
  assert.equal(result.headers['retry-after'], '1'); assert.equal(result.headers['x-content-type-options'], 'nosniff'); assert.equal(result.headers['x-frame-options'], 'DENY');
  const { document } = parseHTML(result.body);
  assert.equal(document.doctype?.name, 'html'); assert.equal(document.documentElement.lang, 'vi');
  assert.equal(document.querySelector('meta[charset]')?.getAttribute('charset'), 'utf-8');
  assert.equal(document.title, 'GAERU - Đang khởi động');
  assert.equal(document.querySelector('meta[name=viewport]')?.getAttribute('content'), 'width=device-width,initial-scale=1');
  assert.equal(document.querySelector('meta[http-equiv=refresh]')?.getAttribute('content'), '2');
  assert.equal(document.querySelector('h1')?.textContent, 'Hệ thống đang chuẩn bị dữ liệu');
  assert.equal(document.querySelector('p')?.textContent, 'Vui lòng đợi vài giây, trang sẽ tự động tải lại.');
  const css = document.querySelector('style')?.textContent || '';
  for (const needed of ['body{', 'font-family:', 'text-align:center', 'padding:72px 24px', 'background:#f5f5f7', 'h1{', 'p{']) assert.ok(css.includes(needed), needed);
});

test('known static assets bypass startup while API/admin suffixes and extension-spoofed business paths stay gated', async () => {
  gate.setReady(false);
  const assets = ['/assets/raw.unknown', '/public/manual', '/manifest.webmanifest', '/site.webmanifest', '/search-index.json', '/apiculture.js', '/gaeru_ceo-theme.css', '/nested/api/icon.js'];
  for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'ico', 'avif', 'woff', 'woff2', 'ttf', 'css', 'js', 'map', 'mp4', 'webm', 'pdf', 'vtt']) assets.push('/nested/icon.' + ext, '/nested/icon.' + ext.toUpperCase());
  for (const path of assets) { const r = await response(gate.readinessMiddleware, { path }); assert.equal(r.next, 1, String(path)); assert.equal(r.code, null); }
  for (const path of ['/api', '/API', '/api/orders.js', '/api/orders.json', '/gaeru_ceo', '/GAERU_CEO/orders.webp', '/gaeru_ceo/list.json', '/orders', '/unknown.json', '/SEARCH-INDEX.JSON', '/assets', '/public', '/nested/file.png/edit', '/healthz/other', '/livez-extra', null, undefined, 17]) {
    const r = await response(gate.readinessMiddleware, { path }); assert.equal(r.next, 0, String(path)); assert.equal(r.code, 503, String(path)); assert.deepEqual(r.body, publicFailure);
  }
});

test('non-function probes are removed; real synchronous and asynchronous failures produce the same sanitized unavailable response', async () => {
  for (const invalid of [null, undefined, false, 'probe']) {
    gate.setDbProbe(invalid); assert.equal(gate.getReadiness().hasDbProbe, false);
    assert.deepEqual((await response(gate.createReadinessMiddleware({ dbProbe: invalid }))).body, { status: 'ready', isReady: true });
  }
  for (const probe of [() => { throw Error('private SQL diagnostic'); }, async () => { throw Error('private SQL diagnostic'); }]) {
    const middleware = gate.createReadinessMiddleware({ dbProbe: probe, dbProbeCacheMs: 0 });
    const result = await response(middleware); assert.equal(result.code, 503); assert.deepEqual(result.body, DOWN);
    assert.equal(result.headers['cache-control'], 'no-store'); assert.equal(JSON.stringify(result).includes('private SQL'), false);
  }
});

test('instance probes override the global probe, and separate instances never share health/cache state', async () => {
  let globalCalls = 0, goodCalls = 0, badCalls = 0;
  gate.setDbProbe(() => { globalCalls++; throw Error('global down'); });
  const good = gate.createReadinessMiddleware({ dbProbe: () => { goodCalls++; } });
  const bad = gate.createReadinessMiddleware({ dbProbe: () => { badCalls++; throw Error('instance down'); } });
  assert.deepEqual((await response(good)).body, READY); assert.deepEqual((await response(bad)).body, DOWN);
  assert.deepEqual((await response(good)).body, READY); assert.deepEqual((await response(bad)).body, DOWN);
  assert.equal(goodCalls, 1); assert.equal(badCalls, 1); assert.equal(globalCalls, 0);
  assert.deepEqual((await response(gate.createReadinessMiddleware())).body, DOWN); assert.equal(globalCalls, 1);
});

test('concurrent requests coalesce separately for local and global probes, then fresh requests can start a new probe', async () => {
  for (const useGlobal of [false, true]) {
    gate.resetReadinessForTesting(); let calls = 0; const pending = deferred();
    const probe = () => { calls++; return pending.promise; };
    if (useGlobal) gate.setDbProbe(probe, { cacheMs: 0 });
    const first = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeCacheMs: 0 });
    const other = useGlobal ? gate.createReadinessMiddleware() : first;
    const requests = Array.from({ length: 8 }, (_, i) => begin(i % 2 ? first : other, { query: { fresh: '1' } }));
    await microtasks(); assert.equal(calls, 1);
    pending.resolve(); for (const r of requests) assert.deepEqual((await r.done).body, READY);
    assert.deepEqual((await response(other)).body, READY); assert.equal(calls, 2, 'completed inflight entry must be removed');
  }
});

test('success cache expires at its configured boundary for both local and global probes', async () => {
  await withClock(async clock => {
    for (const useGlobal of [false, true]) {
      gate.resetReadinessForTesting(); let calls = 0; const probe = () => { calls++; };
      if (useGlobal) gate.setDbProbe(probe, { cacheMs: 1000 });
      const middleware = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeCacheMs: 1000 });
      assert.deepEqual((await response(middleware)).body, READY);
      await clock.advance(999); await response(middleware); assert.equal(calls, 1);
      await clock.advance(1); await response(middleware); assert.equal(calls, 2);
      assert.deepEqual(clock.pendingDelays(), [], 'winning probes clear their deadline');
    }
  });
});

test('failed probes cache for at most250ms and respect a shorter configured cache window', async () => {
  await withClock(async clock => {
    for (const useGlobal of [false, true]) for (const [cacheMs, expiry] of [[1000, 250], [100, 100]]) {
      gate.resetReadinessForTesting(); let calls = 0; const probe = () => { calls++; throw Error('down'); };
      if (useGlobal) gate.setDbProbe(probe, { cacheMs });
      const middleware = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeCacheMs: cacheMs });
      const first = await response(middleware); assert.equal(first.code, 503); assert.deepEqual(first.body, DOWN);
      await clock.advance(expiry - 1); assert.deepEqual((await response(middleware)).body, DOWN); assert.equal(calls, 1);
      await clock.advance(1); await response(middleware); assert.equal(calls, 2);
      assert.deepEqual(clock.pendingDelays(), []);
    }
  });
});

test('cache defaults reject nonfinite/non-numeric options and nonpositive windows disable caching', async () => {
  await withClock(async clock => {
    for (const useGlobal of [false, true]) for (const cacheMs of [undefined, NaN, Infinity, '1000']) {
      gate.resetReadinessForTesting(); let calls = 0; const probe = () => { calls++; };
      if (useGlobal) gate.setDbProbe(probe, { cacheMs });
      const middleware = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeCacheMs: cacheMs });
      await response(middleware); await clock.advance(1999); await response(middleware); assert.equal(calls, 1);
      await clock.advance(1); await response(middleware); assert.equal(calls, 2);
    }
    for (const useGlobal of [false, true]) for (const cacheMs of [0, -1]) {
      gate.resetReadinessForTesting(); let calls = 0; const probe = () => { calls++; };
      if (useGlobal) gate.setDbProbe(probe, { cacheMs });
      const middleware = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeCacheMs: cacheMs });
      await response(middleware); await response(middleware); assert.equal(calls, 2);
    }
  });
});

test('cache age starts at completion and successful global cache is shared across middleware instances', async () => {
  await withClock(async clock => {
    const pending = deferred(); let calls = 0; gate.setDbProbe(() => { calls++; return pending.promise; }, { cacheMs: 1000 });
    const first = gate.createReadinessMiddleware(), second = gate.createReadinessMiddleware();
    const request = begin(first); await microtasks(); await clock.advance(500); pending.resolve(); await request.done;
    await clock.advance(999); assert.deepEqual((await response(second)).body, READY); assert.equal(calls, 1);
    await clock.advance(1); await response(second); assert.equal(calls, 2);
  });
});

test('fresh flags require the exactstring1 and a direct recognized loopback peer without proxy headers', async () => {
  const cases = [
    ...['127.0.0.1', '::1', '::ffff:127.0.0.1'].flatMap(remoteAddress => [
      { socket: { remoteAddress }, query: { fresh: '1' }, headers: {}, expectedCalls: 2 },
      { socket: { remoteAddress }, query: {}, headers: { 'x-gaeru-probe-fresh': '1' }, expectedCalls: 2 }
    ]),
    ...['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-real-ip', 'forwarded', 'x-gaeru-origin-auth'].map(name => ({ socket: { remoteAddress: '127.0.0.1' }, query: { fresh: '1' }, headers: { [name]: 'synthetic-proxy-value' }, expectedCalls: 1 })),
    ...['203.0.113.5', '127.0.0.2', 'localhost', '', null].map(remoteAddress => ({ socket: { remoteAddress }, query: { fresh: '1' }, headers: {}, expectedCalls: 1 })),
    { socket: undefined, query: { fresh: '1' }, headers: {}, expectedCalls: 1 },
    { socket: { remoteAddress: '127.0.0.1' }, query: { fresh: '1' }, headers: undefined, expectedCalls: 2 },
    { socket: { remoteAddress: '127.0.0.1' }, query: undefined, headers: undefined, expectedCalls: 1 },
    ...[1, true, '01', ['1'], null].flatMap(value => [
      { query: { fresh: value }, headers: {}, expectedCalls: 1 },
      { query: {}, headers: { 'x-gaeru-probe-fresh': value }, expectedCalls: 1 }
    ])
  ];
  for (const useGlobal of [false, true]) for (const row of cases) {
    gate.resetReadinessForTesting(); let calls = 0; const probe = () => { calls++; };
    if (useGlobal) gate.setDbProbe(probe, { cacheMs: 10000 });
    const middleware = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeCacheMs: 10000 });
    await response(middleware); assert.deepEqual((await response(middleware, row)).body, READY);
    assert.equal(calls, row.expectedCalls, JSON.stringify({ useGlobal, ...row }));
  }
});

test('a direct caller can force retry of a failure cache, but forwarded callers cannot amplify failed probes', async () => {
  let healthy = false, calls = 0;
  const middleware = gate.createReadinessMiddleware({ dbProbe: () => { calls++; if (!healthy) throw Error('down'); }, dbProbeCacheMs: 10000 });
  assert.deepEqual((await response(middleware)).body, DOWN); healthy = true;
  assert.deepEqual((await response(middleware, { query: { fresh: '1' }, headers: { forwarded: 'for=203.0.113.1' } })).body, DOWN); assert.equal(calls, 1);
  assert.deepEqual((await response(middleware, { query: { fresh: '1' } })).body, READY); assert.equal(calls, 2);
});

test('configured deadlines are finite defaults or at least200ms and return unavailable exactly at the deadline', async () => {
  await withClock(async clock => {
    for (const useGlobal of [false, true]) for (const [configured, expected] of [[undefined, 2500], [NaN, 2500], [Infinity, 2500], ['300', 2500], [-1, 200], [0, 200], [50, 200], [350, 350]]) {
      gate.resetReadinessForTesting(); const probe = () => new Promise(() => {});
      if (useGlobal) gate.setDbProbe(probe, { timeoutMs: configured });
      const middleware = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeTimeoutMs: configured });
      const call = begin(middleware); await microtasks(); assert.deepEqual(clock.pendingDelays(), [expected]);
      await clock.advance(expected - 1); assert.equal(call.result.code, null);
      await clock.advance(1); assert.equal(call.result.code, 503, 'Deadline must produce a response after the clock advances');
      const result = await call.done; assert.equal(result.code, 503); assert.deepEqual(result.body, DOWN);
      assert.deepEqual(clock.pendingDelays(), []);
    }
  });
});

test('clock rollback invalidates a previous health result for both instance and global caches', async () => {
  await withClock(async clock => {
    for (const useGlobal of [false, true]) for (const cacheMs of [0, 1000]) {
      gate.resetReadinessForTesting(); let healthy = true, calls = 0;
      const probe = () => { calls++; if (!healthy) throw Error('synthetic DB down after clock adjustment'); };
      if (useGlobal) gate.setDbProbe(probe, { cacheMs });
      const middleware = gate.createReadinessMiddleware(useGlobal ? {} : { dbProbe: probe, dbProbeCacheMs: cacheMs });
      assert.deepEqual((await response(middleware)).body, READY);
      healthy = false; await clock.advance(-100);
      assert.deepEqual((await response(middleware)).body, DOWN);
      assert.equal(calls, 2, 'Cache must not hide a DB failure after the system clock moves backwards');
    }
  });
});

test('a probe resolving after its deadline cannot flip the cached failure into a cached success', async () => {
  await withClock(async clock => {
    const old = deferred(); let calls = 0;
    const middleware = gate.createReadinessMiddleware({ dbProbe: () => { calls++; return calls === 1 ? old.promise : Promise.resolve(); }, dbProbeCacheMs: 10000, dbProbeTimeoutMs: 200 });
    const call = begin(middleware); await microtasks(); await clock.advance(200); assert.deepEqual((await call.done).body, DOWN);
    old.resolve(); await microtasks(); assert.deepEqual((await response(middleware)).body, DOWN); assert.equal(calls, 1);
    assert.deepEqual((await response(middleware, { query: { fresh: '1' } })).body, READY); assert.equal(calls, 2);
  });
});

test('global replacement retains valid tuning until reset, while removing the probe clears prior cache', async () => {
  await withClock(async clock => {
    let calls = 0; gate.setDbProbe(() => { calls++; }, { cacheMs: 100, timeoutMs: 350 });
    const middleware = gate.createReadinessMiddleware(); await response(middleware);
    gate.setDbProbe(() => { calls++; }, { cacheMs: NaN, timeoutMs: NaN });
    await response(middleware); await clock.advance(99); await response(middleware); assert.equal(calls, 2);
    await clock.advance(1); await response(middleware); assert.equal(calls, 3);
    gate.setDbProbe(null); assert.deepEqual((await response(middleware)).body, { status: 'ready', isReady: true });
    gate.resetReadinessForTesting(); gate.setDbProbe(() => { calls++; }); await response(middleware);
    await clock.advance(1999); await response(middleware); assert.equal(calls, 4);
    await clock.advance(1); await response(middleware); assert.equal(calls, 5);
    gate.setDbProbe(() => new Promise(() => {})); const call = begin(middleware); await microtasks(); assert.deepEqual(clock.pendingDelays(), [2500]);
    await clock.advance(2500); assert.deepEqual((await call.done).body, DOWN);
  });
});

test('reset invalidates a pending global generation without letting its response contaminate a new cache', async () => {
  const old = deferred(); gate.setDbProbe(() => old.promise);
  const middleware = gate.createReadinessMiddleware(), request = begin(middleware); await microtasks();
  gate.resetReadinessForTesting(); let calls = 0; gate.setDbProbe(() => { calls++; throw Error('new DB down'); });
  assert.deepEqual((await response(middleware)).body, DOWN); old.resolve(); assert.deepEqual((await request.done).body, DOWN);
  assert.deepEqual((await response(middleware)).body, DOWN); assert.equal(calls, 1);
});

test('instance probes also recheck startup state after I/O and preserve startup-error priority', async () => {
  for (const failProbe of [false, true]) {
    gate.resetReadinessForTesting(); const pending = deferred();
    const call = begin(gate.createReadinessMiddleware({ dbProbe: () => pending.promise })); await microtasks();
    gate.setReady(false); gate.setStartupError(Error('internal never exposed'));
    if (failProbe) pending.reject(Error('SQL internal')); else pending.resolve();
    const result = await call.done; assert.equal(result.code, 503); assert.deepEqual(result.body, FAILED);
  }
});

test('an abandoned readiness request does not keep a Node process alive solely for its DB deadline', () => {
  const modulePath = require.resolve('../src/lib/readiness-gate');
  const code = `const gate=require(${JSON.stringify(modulePath)});let responded=false;const m=gate.createReadinessMiddleware({dbProbe:()=>new Promise(()=>{}),dbProbeTimeoutMs:200});process.on('exit',()=>console.log(JSON.stringify({responded})));m({path:'/readyz',query:{},headers:{},socket:{remoteAddress:'127.0.0.1'}},{setHeader(){},status(){return this},json(){responded=true}},()=>{});`;
  const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 3000, windowsHide: true, env: process.env });
  assert.equal(result.error, undefined, 'Child must exit naturally, not by watchdog'); assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), { responded: false }, 'A background probe deadline must not hold an otherwise idle process open');
});

test('a scheduler failure degrades readiness without leaking its internal error or trying to clear an absent timer', async () => {
  const originalSetTimeout = global.setTimeout, originalClearTimeout = global.clearTimeout;
  let clears = 0;
  global.setTimeout = () => { throw Error('synthetic private scheduler failure'); };
  global.clearTimeout = () => { clears++; };
  try {
    const result = await response(gate.createReadinessMiddleware({ dbProbe: () => new Promise(() => {}) }));
    assert.equal(result.code, 503);
    assert.deepEqual(result.body, DOWN);
    assert.equal(clears, 0);
    assert.equal(JSON.stringify(result).includes('scheduler'), false);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});
