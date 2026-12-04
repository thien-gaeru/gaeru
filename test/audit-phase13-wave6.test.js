'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const {
  ramCache,
  getFreshData,
  smartPageCache,
  canonicalizeHtmlCacheUrl,
  invalidateTags,
  flushAllCache
} = require('../cache');
const { createPriorityPoolController } = require('../src/db');
const { PgRateLimitStore } = require('../src/security-hardening');
const { attachTransactionalCacheInvalidation } = require('../src/app');

test('Phase 13 Wave 6: Cold-miss singleflight coalesces 25 concurrent misses into 1 rebuild + 24 coalesced (REM-075)', { timeout: 15000 }, async () => {
  flushAllCache();
  const app = express();
  const cache = smartPageCache(60000);
  const requestsEntered = Promise.withResolvers();
  const requestCount = 25;
  let entered = 0;
  app.use((req, res, next) => {
    cache(req, res, next);
    if (++entered === requestCount) requestsEntered.resolve();
  });
  let renders = 0;
  app.get('/san-pham/k9', async (_req, res) => {
    renders++;
    await requestsEntered.promise;
    res.type('html').send(`<!doctype html><html><body>Render #${renders}</body></html>`);
  });

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const responses = await Promise.all(
      Array.from({ length: requestCount }, () => fetch(`${base}/san-pham/k9`, { signal: AbortSignal.timeout(12000) }))
    );
    const statuses = responses.map((r) => r.status);
    const xCaches = responses.map((r) => r.headers.get('x-cache'));
    assert.ok(statuses.every((s) => s === 200));
    assert.equal(renders, 1, `Expected singleflight 1 rebuild for 25 cold misses, got ${renders}`);
    assert.equal(xCaches.filter((x) => x === 'MISS-REBUILT').length, 1);
    assert.equal(xCaches.filter((x) => x === 'HIT-COALESCED').length, requestCount - 1);
  } finally {
    requestsEntered.resolve();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('Phase 13 Wave 6: Query-param poisoning guard, getFreshData tag purge & stock-only order write preserves SSR HTML (REM-074, REM-075)', async () => {
  flushAllCache();

  // 1. canonicalizeHtmlCacheUrl enforces per-route allowlists & blocks arbitrary param poisoning
  assert.equal(
    canonicalizeHtmlCacheUrl('/cua-hang?utm_source=x&category=audio&category=dup&page=2&extra=ignore'),
    '/cua-hang?category=audio&page=2'
  );
  assert.equal(canonicalizeHtmlCacheUrl('/cua-hang?category=poison-xss&page=999999'), '/cua-hang');
  assert.equal(canonicalizeHtmlCacheUrl('/?id=poison-1&slug=poison-2&page=3'), '/');

  // 2. ?q= flood does not evict hot catalog HTML from ramCache
  const app = express();
  app.use(smartPageCache(60000));
  app.get('/cua-hang', (req, res) => {
    const safeQ = String(req.query.q || 'all').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    res.type('html').send(`<html><body>Q=${safeQ}</body></html>`);
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const hot = await fetch(`${base}/cua-hang`);
    assert.equal(hot.headers.get('x-cache'), 'MISS-REBUILT');
    assert.ok(ramCache.has('html:/cua-hang'));
    for (let i = 0; i < 30; i++) {
      await fetch(`${base}/cua-hang?q=random-poison-${i}`);
    }
    assert.equal(ramCache.has('html:/cua-hang?q=random-poison-0'), false, 'Free-text ?q= must not pollute HTML RAM cache');
    assert.equal(ramCache.has('html:/cua-hang'), true, 'Hot catalog HTML must remain cached');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }

  // 3. getFreshData attaches tags so invalidateTags removes it immediately
  await getFreshData('data:catalog', async () => [{ slug: 'k9', variants: [{ sku: 'K9', stockQuantity: 10 }] }], 60000);
  await getFreshData('data:search-index', async () => [{ slug: 'k9', inStock: true }], 60000);
  assert.ok(ramCache.has('data:catalog'));
  assert.ok(ramCache.has('data:search-index'));
  invalidateTags(['products'], { immediate: true });
  assert.equal(ramCache.has('data:catalog'), false);

  // 4. Stock-only product_variants update preserves warm HTML cache while clearing real data:catalog & data:search-index
  await getFreshData('data:catalog', async () => [{ slug: 'k9', variants: [{ sku: 'K9', stockQuantity: 10 }] }], 60000);
  await getFreshData('data:search-index', async () => [{ slug: 'k9', inStock: true }], 60000);
  ramCache.set('html:/', { raw: '<html>home</html>', etag: 'e1', time: Date.now() });
  const mockPool = { query: async () => ({ rows: [] }) };
  attachTransactionalCacheInvalidation(mockPool);
  await mockPool.query('UPDATE product_variants SET stock_quantity = stock_quantity - $1, updated_at = now() WHERE id = $2', [1, 'id-1']);
  assert.equal(ramCache.has('html:/'), true, 'Order stock decrement must NOT wipe warm SSR HTML cache');
  assert.equal(ramCache.has('data:catalog'), false, 'Order stock decrement must refresh data:catalog');
  assert.equal(ramCache.has('data:search-index'), false, 'Order stock decrement must refresh data:search-index');
  // Reloading catalog with stock 10->9 keeps HTML warm; 9->0 (sell-out availability flip) invalidates HTML!
  await getFreshData('data:catalog', async () => [{ slug: 'k9', variants: [{ sku: 'K9', stockQuantity: 9 }] }], 60000);
  assert.equal(ramCache.has('html:/'), true, 'Stock 10->9 reload must preserve warm SSR HTML');
  ramCache.delete('data:catalog');
  await getFreshData('data:catalog', async () => [{ slug: 'k9', variants: [{ sku: 'K9', stockQuantity: 0 }] }], 60000);
  assert.equal(ramCache.has('html:/'), false, 'Stock 9->0 sell-out transition must invalidate stale SSR HTML');
});

test('Phase 13 Wave 6: Priority pool strictly respects poolMax & PgRateLimitStore executes 0 hot-path DELETEs (REM-078)', async () => {
  // 1. Priority pool never exceeds poolMax (activeHighOps + activeLowOps <= poolMax)
  let inFlight = 0;
  let peakInFlight = 0;
  const fakePool = {
    options: { max: 3 },
    async query() {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return { rows: [] };
    }
  };
  const ctrl = createPriorityPoolController(fakePool, { maxLowPriorityOps: 2, maxHighPriorityOps: 3, starvationThresholdMs: 1, maxConsecutiveHighOps: 1 });
  const ops = [];
  for (let i = 0; i < 6; i++) {
    ops.push(ctrl.lowPriorityPool.query('SELECT 1'));
    ops.push(ctrl.highPriorityPool.query('SELECT 1'));
  }
  await Promise.all(ops);
  assert.ok(peakInFlight <= 3, `Priority pool oversubscribed poolMax=3: peak=${peakInFlight}`);

  // 2. PgRateLimitStore executes 0 DELETE statements on hot increment() path (even over 250 calls)
  let deleteCount = 0;
  const rlPool = {
    async query(sql) {
      if (/^\s*DELETE\b/i.test(String(sql))) deleteCount++;
      return { rows: [{ hits: 1, expires_at: new Date(Date.now() + 60000) }], rowCount: 1 };
    }
  };
  const store = new PgRateLimitStore(rlPool, 'wave6-test', { cleanupIntervalMs: 0 });
  store.init({ windowMs: 60000 });
  for (let i = 0; i < 250; i++) {
    await store.increment('127.0.0.1');
  }
  assert.equal(deleteCount, 0, 'PgRateLimitStore.increment() must execute 0 DELETEs on hot path');
  await store.cleanupExpired();
  assert.equal(deleteCount, 1, 'Explicit background cleanupExpired() executes DELETE cleanly');
  store.stop();
});
