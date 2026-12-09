const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(require.resolve('../src/server'), 'utf8');

function fixture({ migrationError, pendingMigration = false, mediaCheck = { verified: true }, pendingMediaAudit = false, mediaAuditError, pendingPoolClose = false, clock, env = {} } = {}) {
  const events = new EventEmitter();
  const calls = { poolClosed: 0, storeClosed: 0, listening: 0, listenerClosed: 0, workersStopped: 0, workersStarted: [], catalogSyncs: 0, readyMessages: [], copiedAssets: 0, backgroundMediaAudits: 0, auditChecks: [], auditStartedAfterListen: [], logs: [], errors: [] };
  let resolveMigration, resolveMediaAudit;
  const migration = pendingMigration ? new Promise(resolve => { resolveMigration = resolve; }) : Promise.resolve();
  const mediaAudit = pendingMediaAudit ? new Promise(resolve => { resolveMediaAudit = resolve; }) : Promise.resolve();
  const pool = { on() {}, async end() { calls.poolClosed++; if (pendingPoolClose) await new Promise(() => {}); } };
  class Store { async close() { calls.storeClosed++; } }
  const server = new EventEmitter();
  server.close = callback => { calls.listenerClosed++; callback(); };
  const modules = {
    dotenv: { config() {} },
    'node:path': require('node:path'),
    'express-session': {},
    'connect-pg-simple': () => Store,
    './config': { loadConfig: () => ({ PORT: 3000 }) },
    './db': { createPool: () => pool, inspectDatabaseTls: async () => ({}) },
    './app': { createApp: () => ({ listen(port, host, ready) { calls.listening++; queueMicrotask(ready); return server; } }) },
    './migrate': { migrateDatabase: async () => { await migration; if (migrationError) throw migrationError; } },
    './schema-contract': { verifyReleaseSchemaCompatibility: async () => ({ compatible: true }) },
    './lib/readiness-gate': require('../src/lib/readiness-gate'),
    'node:perf_hooks': require('node:perf_hooks'),
    './lib/filesystem-media': { probe: async () => mediaCheck },
    './lib/cache-warmup': { warmUpCache: async () => {} },
    './persistent-assets': { syncAssets: async () => { calls.copiedAssets++; return {}; } },
    './media-storage-audit': {
      runLocalMediaAudit: async () => {
        calls.backgroundMediaAudits++;calls.auditStartedAfterListen.push(calls.listening===1);
        await mediaAudit;if(mediaAuditError)throw mediaAuditError;
        return {state:'verified'};
      },
      auditMediaStorage: async (pool, options) => { calls.auditChecks.push(options); return { state: options.probeStatus.verified ? 'verified' : 'unavailable' }; }
    },
    './shipping-adapters': { syncViettelProvinceCatalog: async () => { calls.catalogSyncs++; } },
    './store-api': { releaseExpiredCheckoutIntents: async () => {} }
  };
  const workerNames = {
    './shopping-chat-file-retention':'startChatFileRetentionWorker', './tiktok-ads':'startTikTokAdsWorker', './shopping-chat-ai-first':'startAIChatWorker',
    './shopping-chat-compression':'startChatCompressionWorker', './shopping-chat-email':'startChatEmailWorker',
    './order-email':'startOrderEmailWorker', './warranty-email':'startWarrantyEmailWorker',
    './care-api':'startCareEmailWorker',
    './momo-reconciliation':'startMomoReconciliationWorker',
    './shipping-management':'startCarrierWebhookInboxWorker',
    './email-marketing':'startEmailWorker', './abandoned-cart':'startAbandonedCartWorker', './account-retention':'startRetentionWorker'
  };
  for (const [module, method] of Object.entries(workerNames)) modules[module] = { [method]: () => { calls.workersStarted.push(method); return () => calls.workersStopped++; } };
  const fakeProcess = { env, on: events.on.bind(events), exitCode: 0, send(message) { calls.readyMessages.push(message); } };
  if (clock) {
    fakeProcess.connected = true;
    fakeProcess.disconnect = () => { fakeProcess.connected = false; calls.disconnected = (calls.disconnected || 0) + 1; };
    fakeProcess.exit = code => { (calls.exits ??= []).push(code); };
  }
  vm.runInNewContext(source, {
    __dirname: path.join(__dirname, '..', 'src'),
    require(name) { assert.ok(modules[name], `Unexpected import ${name}`); return modules[name]; },
    console: { log(...args) { calls.logs.push(args); }, error(...args) { calls.errors.push(args); } }, process: fakeProcess,
    ...(clock ? { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout } : {})
  }, { filename: 'server.js' });
  return { calls, events, server, fakeProcess, resolveMigration, resolveMediaAudit };
}
const settle = async () => { for (let i=0;i<5;i++) await new Promise(resolve => setImmediate(resolve)); };

test('a stuck audit reaches the settlement deadline and a stuck pool exits once with failure', async () => {
  const timers = new Set();
  const clock = {
    setTimeout(run, delay) { const timer = { run, delay, unref() {} }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  };
  const fire = delay => {
    const timer = [...timers].find(candidate => candidate.delay === delay);
    assert.ok(timer);
    timers.delete(timer);
    timer.run();
  };
  const f = fixture({ clock, pendingMediaAudit: true, pendingPoolClose: true, env: { NODE_ENV: 'test' } });
  await settle();
  f.events.emit('SIGTERM');
  f.events.emit('SIGINT');
  await settle();
  assert.equal(f.calls.poolClosed, 0);
  fire(4000);
  await settle();
  assert.ok(f.calls.poolClosed > 0);
  assert.equal(f.calls.listenerClosed, 1);
  fire(15000);
  assert.deepEqual(f.calls.exits, [1]);
  assert.equal(f.calls.disconnected, 1);
});

test('a host with background jobs disabled still becomes ready and serves HTTP without starting outbox consumers', async () => {
  for (const env of [{ BACKGROUND_JOBS_ENABLED: 'false' }, { CLUSTER_WORKER: 'true', WORKER_INDEX: '0', BACKGROUND_JOBS_ENABLED: 'false' }]) {
    const f = fixture({ env });
    await settle();
    assert.equal(f.calls.listening, 1);
    assert.equal(f.calls.readyMessages.filter(m => m.type === 'WORKER_READY').length, 1);
    assert.deepEqual(f.calls.workersStarted, []);
    assert.equal(f.calls.catalogSyncs, 0);
    assert.equal(f.calls.copiedAssets, 1);
    assert.equal(f.calls.backgroundMediaAudits, 1);
    assert.equal(f.fakeProcess.exitCode, 0);
    f.events.emit('SIGTERM');
    await settle();
    assert.equal(f.calls.workersStopped, 0);
    assert.equal(f.calls.poolClosed, 1);
    assert.equal(f.calls.storeClosed, 1);
  }
});

test('background processing remains enabled by default and explicit true still respects the cluster worker slot', async () => {
  for (const [env, expected] of [
    [{}, 13],
    [{ CLUSTER_WORKER: 'true', WORKER_INDEX: '0' }, 13],
    [{ CLUSTER_WORKER: 'true', WORKER_INDEX: '0', BACKGROUND_JOBS_ENABLED: 'true' }, 13],
    [{ CLUSTER_WORKER: 'true', WORKER_INDEX: '1', BACKGROUND_JOBS_ENABLED: 'true' }, 0]
  ]) {
    const f = fixture({ env });
    await settle();
    assert.equal(f.calls.workersStarted.length, expected);
    assert.equal(f.calls.catalogSyncs, expected ? 1 : 0);
    f.events.emit('SIGTERM');
    await settle();
    assert.equal(f.calls.workersStopped, expected);
  }
});

test('startup failure closes database/session resources and redacts error details', async () => {
  const error = Object.assign(new Error('postgres://user:private-password@example.test/db'), { code: 'ECONNREFUSED' });
  const f = fixture({ migrationError: error });
  await settle();
  assert.equal(f.fakeProcess.exitCode, 1);
  assert.equal(f.calls.poolClosed, 1);
  assert.equal(f.calls.storeClosed, 1);
  assert.equal(f.calls.listening, 1);
  assert.equal(f.calls.listenerClosed, 1);
  assert.doesNotMatch(JSON.stringify(f.calls.errors), /private-password/);
});

test('shutdown before startup completes closes listener and releases resources once', async () => {
  const f = fixture({ pendingMigration: true });
  assert.doesNotThrow(() => f.events.emit('SIGTERM'));
  f.resolveMigration();
  await settle();
  f.events.emit('SIGINT');
  await settle();
  assert.equal(f.calls.listenerClosed, 1);
  assert.equal(f.calls.poolClosed, 1);
  assert.equal(f.calls.storeClosed, 1);
});

test('listener errors stop workers and close resources without exposing the raw error', async () => {
  const f = fixture();
  await settle();
  assert.equal(f.calls.listening, 1);
  assert.equal(f.calls.copiedAssets, 1);
  assert.equal(f.calls.backgroundMediaAudits, 1);
  assert.doesNotThrow(() => f.server.emit('error', Object.assign(new Error('sensitive listener context'), { code: 'EADDRINUSE' })));
  await settle();
  assert.equal(f.fakeProcess.exitCode, 1);
  assert.equal(f.calls.workersStopped, 13);
  assert.equal(f.calls.poolClosed, 1);
  assert.equal(f.calls.storeClosed, 1);
  assert.doesNotMatch(JSON.stringify(f.calls.errors), /sensitive listener context/);
});

test('an unavailable media volume leaves the listener available without copying or rewriting media', async () => {
  const mediaCheck = { configured: true, verified: false, errorCode: 'EACCES' };
  const f = fixture({ mediaCheck });
  await settle();
  assert.equal(f.calls.listening, 1);
  assert.equal(f.fakeProcess.exitCode, 0);
  assert.equal(f.calls.copiedAssets, 0);
  assert.equal(f.calls.backgroundMediaAudits, 0);
  assert.equal(f.calls.auditChecks.length, 1);
  assert.equal(f.calls.auditChecks[0].probeStatus, mediaCheck);
  assert.match(JSON.stringify(f.calls.logs), /unavailable/);
  assert.deepEqual(f.calls.errors, []);
  f.events.emit('SIGTERM');
  await settle();
  assert.equal(f.calls.workersStopped, 13);
  assert.equal(f.calls.poolClosed, 1);
  assert.equal(f.calls.storeClosed, 1);
});

test('a blocked background media audit does not block listening and shutdown waits before closing its database', async () => {
  const f = fixture({ pendingMediaAudit: true });
  await settle();
  assert.equal(f.calls.listening, 1);
  assert.equal(f.calls.backgroundMediaAudits, 1);
  assert.deepEqual(f.calls.auditStartedAfterListen, [true]);
  assert.equal(f.calls.auditChecks.length, 0);
  assert.equal(f.fakeProcess.exitCode, 0);
  f.events.emit('SIGTERM');
  await settle();
  assert.equal(f.calls.listenerClosed, 1);
  assert.equal(f.calls.workersStopped, 13);
  assert.equal(f.calls.storeClosed, 0);
  assert.equal(f.calls.poolClosed, 0);
  f.events.emit('SIGINT');
  f.resolveMediaAudit();
  await settle();
  assert.equal(f.calls.storeClosed, 1);
  assert.equal(f.calls.poolClosed, 1);
  assert.equal(f.calls.listenerClosed, 1);
});

test('a background audit rejection is caught and redacted without taking down the listener', async () => {
  const error=Object.assign(new Error('postgres://user:private-password@example.test/db'),{code:'ECONNRESET'});
  const f = fixture({ mediaAuditError:error });
  await settle();
  assert.equal(f.calls.listening, 1);
  assert.equal(f.fakeProcess.exitCode, 0);
  assert.equal(f.calls.poolClosed, 0);
  assert.equal(f.calls.errors.length, 1);
  assert.match(JSON.stringify(f.calls.errors), /Local media audit failed/);
  assert.match(JSON.stringify(f.calls.errors), /ECONNRESET/);
  assert.doesNotMatch(JSON.stringify(f.calls.errors), /private-password|example\.test/);
  f.events.emit('SIGTERM');
  await settle();
  assert.equal(f.calls.storeClosed, 1);
  assert.equal(f.calls.poolClosed, 1);
});

test('readiness gate rejects business traffic with 503 while initializing and passes when ready', async () => {
  const { setReady, readinessMiddleware, resetReadinessForTesting } = require('../src/lib/readiness-gate');
  resetReadinessForTesting();
  setReady(false);

  let statusCode = 0;
  const headers = {};
  let responseBody = null;
  const mockReq = {
    path: '/san-pham/test',
    accepts: () => false
  };
  const mockRes = {
    setHeader(k, v) { headers[k] = v; },
    status(code) { statusCode = code; return this; },
    json(data) { responseBody = data; return this; }
  };
  let passed = false;
  readinessMiddleware(mockReq, mockRes, () => { passed = true; });

  assert.equal(passed, false);
  assert.equal(statusCode, 503);
  assert.equal(headers['Retry-After'], '1');
  assert.equal(responseBody?.error, 'SERVICE_INITIALIZING');

  // Liveness probe passes even when not ready
  let livenessPassed = false;
  let livenessStatus = 0;
  const livenessReq = { path: '/healthz' };
  const livenessRes = {
    status(code) { livenessStatus = code; return this; },
    json(data) { return data; }
  };
  readinessMiddleware(livenessReq, livenessRes, () => { livenessPassed = true; });
  assert.equal(livenessStatus, 200);

  // Static assets pass through even when not ready
  let assetPassed = false;
  const assetReq = { path: '/assets/products/m3-description/9.webp' };
  readinessMiddleware(assetReq, mockRes, () => { assetPassed = true; });
  assert.equal(assetPassed, true);

  // GAERU-16: API endpoints with .json extension must NOT bypass readiness gate
  let apiJsonPassed = false;
  let apiJsonStatus = 0;
  const apiJsonReq = { path: '/api/products.json', accepts: () => false };
  const apiJsonRes = {
    setHeader(k, v) {},
    status(code) { apiJsonStatus = code; return this; },
    json(data) { return data; }
  };
  readinessMiddleware(apiJsonReq, apiJsonRes, () => { apiJsonPassed = true; });
  assert.equal(apiJsonPassed, false, 'API route with .json suffix must not bypass readiness');
  assert.equal(apiJsonStatus, 503);

  // When ready, business traffic passes freely
  setReady(true);
  let readyPassed = false;
  readinessMiddleware(mockReq, mockRes, () => { readyPassed = true; });
  assert.equal(readyPassed, true);

  resetReadinessForTesting();
});

test('cluster worker disconnect triggers graceful shutdown cleanly once', async () => {
  const f = fixture({ env: { CLUSTER_WORKER: '1', WORKER_INDEX: '1' } });
  await settle();
  assert.equal(f.calls.listening, 1);
  assert.equal(f.calls.readyMessages.filter(m => m.type === 'WORKER_READY').length, 1);
  assert.equal(f.calls.copiedAssets, 0, 'non-primary worker skips duplicate syncAssets');
  assert.equal(f.calls.backgroundMediaAudits, 0, 'non-primary worker skips duplicate runLocalMediaAudit');

  f.events.emit('disconnect');
  await settle();
  assert.equal(f.calls.listenerClosed, 1);
  assert.equal(f.calls.poolClosed, 1);
  assert.equal(f.calls.storeClosed, 1);
});

test('cluster worker GRACEFUL_SHUTDOWN IPC message triggers graceful shutdown cleanly once', async () => {
  const f = fixture({ env: { CLUSTER_WORKER: '1', WORKER_INDEX: '1' } });
  await settle();
  assert.equal(f.calls.listening, 1);

  f.events.emit('message', { type: 'OTHER_EVENT' });
  await settle();
  assert.equal(f.calls.listenerClosed, 0);

  f.events.emit('message', { type: 'GRACEFUL_SHUTDOWN' });
  f.events.emit('disconnect');
  await settle();
  assert.equal(f.calls.listenerClosed, 1);
  assert.equal(f.calls.poolClosed, 1);
  assert.equal(f.calls.storeClosed, 1);
});
