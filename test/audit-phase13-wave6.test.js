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

test('Phase 13 Wave 6: Cold-miss singleflight coalesces 25 concurrent misses into 1 rebuild + 24 coalesced (REM-075)', async () => {
  flushAllCache();
  const app = express();
  app.use(smartPageCache(60000));
  let renders = 0;
  app.get('/san-pham/k9', async (_req, res) => {
    renders++;
    await new Promise((r) => setTimeout(r, 40));
    res.type('html').send(`<!doctype html><html><body>Render #${renders}</body></html>`);
  });

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => fetch(`${base}/san-pham/k9`))
    );
    const statuses = responses.map((r) => r.status);
    const xCaches = responses.map((r) => r.headers.get('x-cache'));
    assert.ok(statuses.every((s) => s === 200));
    assert.equal(renders, 1, `Expected singleflight 1 rebuild for 25 cold misses, got ${renders}`);
    assert.equal(xCaches.filter((x) => x === 'MISS-REBUILT').length, 1);
    assert.equal(xCaches.filter((x) => x === 'HIT-COALESCED').length, 24);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('Phase 13 Wave 6: Query-param poisoning guard, getFreshData tag purge & stock-only order write preserves SSR HTML (REM-074, REM-075)', async () => {
  flushAllCache();

  // 1. canonicalizeHtmlCacheUrl caps cardinality & lengths
  assert.equal(
    canonicalizeHtmlCacheUrl('/cua-hang?utm_source=x&category=audio&category=dup&page=2&extra=ignore'),
    '/cua-hang?category=audio&page=2'
  );
  assert.equal(canonicalizeHtmlCacheUrl('/cua-hang?page=999999'), '/cua-hang');

  // 2. ?q= flood does not evict hot catalog HTML from ramCache
  const app = express();
  app.use(smartPageCache(60000));
  app.get('/cua-hang', (req, res) => res.type('html').send(`<html><body>Q=${req.query.q || 'all'}</body></html>`));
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
  await getFreshData('data:products:wave6', async () => ({ items: [1, 2] }), 60000, ['products']);
  assert.ok(ramCache.has('data:products:wave6'));
  invalidateTags(['products'], { immediate: true });
  assert.equal(ramCache.has('data:products:wave6'), false);

  // 4. Stock-only product_variants update preserves warm HTML cache while clearing data:products
  ramCache.set('html:/', { raw: '<html>home</html>', etag: 'e1', time: Date.now() });
  ramCache.set('data:products:list', { data: [], time: Date.now() });
  const mockPool = { query: async () => ({ rows: [] }) };
  attachTransactionalCacheInvalidation(mockPool);
  await mockPool.query('UPDATE product_variants SET stock_quantity = stock_quantity - $1, updated_at = now() WHERE id = $2', [1, 'id-1']);
  assert.equal(ramCache.has('html:/'), true, 'Order stock decrement must NOT wipe warm SSR HTML cache');
  assert.equal(ramCache.has('data:products:list'), false, 'Order stock decrement must refresh API product data');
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
