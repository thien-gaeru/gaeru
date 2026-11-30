'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const readiness = require('../src/lib/readiness-gate');
function pending() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function request(middleware) {
  const result = { status: null, body: null }, req = { path: '/readyz', headers: {}, query: {}, socket: { remoteAddress: '127.0.0.1' } };
  const res = { setHeader() {}, status(code) { result.status = code; return this; }, json(body) { result.body = body; return result; } };
  return Promise.resolve(middleware(req, res, () => assert.fail('readiness endpoint must respond'))).then(() => result);
}
test.beforeEach(() => readiness.resetReadinessForTesting());
test.afterEach(() => readiness.resetReadinessForTesting());
test('a DB success arriving after readiness is revoked cannot return a ready response', async () => {
  const probe = pending();
  const middleware = readiness.createReadinessMiddleware({ dbProbe: () => probe.promise });
  const response = request(middleware);
  readiness.setReady(false); probe.resolve();
  assert.deepEqual(await response, { status: 503, body: { status: 'initializing', isReady: false } });
});
test('a startup failure appearing during a DB probe takes precedence over its eventual success', async () => {
  const probe = pending();
  const response = request(readiness.createReadinessMiddleware({ dbProbe: () => probe.promise }));
  readiness.setStartupError(new Error('private diagnostic must not be returned')); probe.resolve();
  assert.deepEqual(await response, { status: 503, body: { status: 'failed', error: 'STARTUP_FAILED', isReady: false } });
});
test('replacing the global DB probe neither reuses its inflight success nor caches it for the replacement', async () => {
  const old = pending(); let newCalls = 0;
  readiness.setDbProbe(() => old.promise);
  const middleware = readiness.createReadinessMiddleware(), before = request(middleware);
  readiness.setDbProbe(async () => { newCalls++; throw new Error('replacement DB is unavailable'); });
  const after = request(middleware); old.resolve();
  assert.equal((await before).status, 503);
  assert.equal((await after).status, 503);
  assert.equal(newCalls, 1);
  assert.equal((await request(middleware)).status, 503);
  assert.equal(newCalls, 1, 'failure cache belongs to the replacement probe');
});
test('an old failing probe cannot replace the new healthy probe cache or clear its inflight promise', async () => {
  const old = pending(), fresh = pending(); let newCalls = 0;
  readiness.setDbProbe(() => old.promise);
  const middleware = readiness.createReadinessMiddleware(), before = request(middleware);
  readiness.setDbProbe(() => { newCalls++; return fresh.promise; });
  const after = request(middleware);
  old.reject(new Error('old DB failed')); await before;
  const concurrent = request(middleware); fresh.resolve();
  assert.equal((await after).status, 200);
  assert.equal((await concurrent).status, 200);
  assert.equal((await request(middleware)).status, 200);
  assert.equal(newCalls, 1);
});
