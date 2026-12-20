'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const session = require('express-session');
const { parseHTML } = require('linkedom');
const { PGlite } = require('@electric-sql/pglite');

const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');

const ROOT = path.resolve(__dirname, '..');
const SHELL_SRC = fs.readFileSync(path.join(ROOT, 'store-shell.js'), 'utf8');

// Mirrors the real published GAERU catalog structure (P01 & P185 descriptions do NOT list iPhone model numbers).
const LIVE_LIKE_CATALOG = [
  {
    name: 'GAERU K9',
    slug: 'gaeru-k9',
    sku: 'K9IP1M',
    category: 'audio',
    desc: 'Micro thu âm không dây cài áo cho livestream, quay video, lọc ồn.',
    inStock: true,
    tags: ['GAERU K9', 'gaeru-k9', 'audio', 'micro', 'micro không dây', 'K9IP1M', 'K9TC2M'],
    variants: [
      { sku: 'K9IP1M', name: 'Chân Lightning · Bộ 1 Micro', active: true, inStock: true, stockQuantity: 5, priceVnd: 202300, options: { 'Loại Chân Cắm': 'Chân Lightning', 'Lựa chọn': 'Bộ 1 Micro' } },
      { sku: 'K9TC2M', name: 'Chân Type C · Bộ 2 Micro', active: true, inStock: true, stockQuantity: 5, priceVnd: 280000, options: { 'Loại Chân Cắm': 'Chân Type C', 'Lựa chọn': 'Bộ 2 Micro' } }
    ]
  },
  {
    name: 'GAERU M3',
    slug: 'gaeru-m3',
    sku: 'M3-01',
    category: 'audio',
    desc: 'Bộ 2 micro không dây lọc ồn AI, quay vlog livestream.',
    inStock: true,
    tags: ['GAERU M3', 'gaeru-m3', 'audio', 'micro', 'M3-01', 'M3-G4'],
    variants: [
      { sku: 'M3-01', name: 'Chân Type C', active: true, inStock: true, stockQuantity: 4, priceVnd: 840000, options: { 'Cổng kết nối': 'Chân Type C' } },
      { sku: 'M3-G4', name: 'Chân Type C + Chuyển Lightning', active: true, inStock: true, stockQuantity: 4, priceVnd: 920000, options: { 'Cổng kết nối': 'Chân Type C + Chuyển Lightning' } }
    ]
  },
  {
    name: 'GAERU P01',
    slug: 'gaeru-p01',
    sku: 'P01TP',
    category: 'video',
    desc: 'Gimbal AI tự động nhận diện khuôn mặt & xoay 360° theo người không cần app, pin 6–8 giờ, bản để bàn hoặc chân 2m1.',
    inStock: true,
    tags: ['GAERU P01', 'gaeru-p01', 'video', 'Gimbal AI tự động quay theo người', 'gimbal', 'quay video', 'chống rung', 'theo dõi ai', 'P01TP', 'P01'],
    variants: [
      { sku: 'P01TP', name: 'Gimbal GAERU P01 + Chân 2m1', active: true, inStock: true, stockQuantity: 3, priceVnd: 590000, options: { 'Phiên bản': 'Gimbal GAERU P01 + Chân 2m1' } },
      { sku: 'P01', name: 'Gimbal P01 để bàn', active: true, inStock: true, stockQuantity: 3, priceVnd: 455000, options: { 'Phiên bản': 'Gimbal P01 để bàn' } }
    ]
  },
  {
    name: 'GAERU P185',
    slug: 'gaeru-p185',
    sku: 'P185',
    category: 'accessory',
    desc: 'Gậy chụp hình selfie kiêm tripod 4 chân hợp kim kéo dài 29,5–176 cm, nặng 423g, kèm remote Bluetooth sạc Type-C.',
    inStock: true,
    tags: ['GAERU P185', 'gaeru-p185', 'accessory', 'phụ kiện', 'gậy selfie', 'gậy chụp hình', 'tripod', 'chân đỡ', 'P185'],
    variants: [
      { sku: 'P185', name: 'Phiên bản tiêu chuẩn', active: true, inStock: true, stockQuantity: 10, priceVnd: 315000, options: {} }
    ]
  },
  {
    name: 'Đầu chuyển đổi',
    slug: 'dau-chuyen-doi-micro-gaeru',
    sku: 'G4',
    category: 'audio',
    desc: 'Phụ kiện đầu chuyển cho micro GAERU.',
    inStock: true,
    tags: ['Đầu chuyển đổi', 'dau-chuyen-doi-micro-gaeru', 'audio', 'G4'],
    variants: [
      { sku: 'G4', name: 'Cổng Type C sang Lightning', active: true, inStock: true, stockQuantity: 20, priceVnd: 80000, options: { 'Phân loại': 'Cổng Type C sang Lightning' } }
    ]
  }
];

function createPolicyShellFixture({ fetchIndex, fetchSemantic } = {}) {
  const { window: domWindow, document } = parseHTML(
    '<!doctype html><html><body data-policy-commerce="/commerce.js"><div id="site-header"></div><main></main><div id="site-footer"></div></body></html>'
  );
  const window = new Proxy({}, { get(target, key) { return key in target ? Reflect.get(target, key) : domWindow[key]; } });
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const indexCalls = [];
  const semanticCalls = [];
  const setTimeout = (fn, ms = 0) => { const id = ++nextId; timers.set(id, { fn, at: now + ms }); return id; };
  const clearTimeout = (id) => timers.delete(id);

  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.requestAnimationFrame = (fn) => { fn(); return 1; };
  window.scrollTo = () => {};
  window.setTimeout = setTimeout;
  window.clearTimeout = clearTimeout;

  const ctx = {
    window,
    document,
    location: { pathname: '/giao-hang-doi-tra', search: '', hash: '', origin: 'http://127.0.0.1' },
    history: { replaceState() {} },
    navigator: { userAgent: 'test' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CustomEvent: window.CustomEvent,
    Event: window.Event,
    Node: window.Node,
    AbortController,
    HTMLScriptElement: { supports: () => false },
    URL,
    URLSearchParams,
    Intl,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: window.requestAnimationFrame,
    fetch: (url, options = {}) => {
      if (url === '/api/search-index.json') {
        const call = { url, signal: options.signal };
        indexCalls.push(call);
        return fetchIndex ? fetchIndex(call, indexCalls.length) : Promise.resolve({ ok: true, json: async () => LIVE_LIKE_CATALOG });
      }
      if (String(url).includes('/api/search/semantic')) {
        const call = { url, signal: options.signal };
        semanticCalls.push(call);
        return fetchSemantic ? fetchSemantic(call, semanticCalls.length) : Promise.resolve({ ok: true, json: async () => ({ products: [], articles: [] }) });
      }
      return Promise.resolve({ ok: true, json: async () => [] });
    }
  };
  vm.runInNewContext(SHELL_SRC, ctx, { filename: 'store-shell.js' });

  async function tick(ms) {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await new Promise((r) => setImmediate(r));
    }
    now = end;
    await new Promise((r) => setImmediate(r));
  }

  const input = document.querySelector('#search-query');
  const results = document.querySelector('#search-results');
  const toggle = document.querySelector('.search-toggle');
  const openSearch = () => toggle.dispatchEvent(new window.Event('click', { bubbles: true }));
  const focusSearch = () => input.dispatchEvent(new window.Event('focus'));
  const type = (value) => { input.value = value; input.dispatchEvent(new window.Event('input', { bubbles: true })); };
  const closeSearch = () => document.querySelector('.menu-toggle').dispatchEvent(new window.Event('click', { bubbles: true }));

  return {
    window,
    document,
    input,
    results,
    indexCalls,
    semanticCalls,
    openSearch,
    focusSearch,
    type,
    closeSearch,
    tick,
    html: () => results.innerHTML,
    text: () => results.textContent
  };
}

// ============================================================================
// SEARCH-COLD-INDEX-01 (IDX-01 .. IDX-14)
// ============================================================================

test('IDX-01/02/03/08: cold policy page shows loading then auto-renders USB-C, Lightning, and micro iPhone 14 once deferred index resolves without a second input event (single-flight)', async () => {
  for (const [query, expectedSlug] of [
    ['USB-C', 'gaeru-k9'],
    ['Lightning', 'gaeru-k9'],
    ['micro iPhone 14', 'gaeru-k9']
  ]) {
    let resolveIndex;
    const f = createPolicyShellFixture({
      fetchIndex: () => new Promise((resolve) => {
        resolveIndex = () => resolve({ ok: true, json: async () => LIVE_LIKE_CATALOG });
      })
    });

    // IDX-08: near-simultaneous click + focus must produce strictly 1 in-flight index request
    f.openSearch();
    f.focusSearch();
    assert.equal(f.indexCalls.length, 1);

    // Paste query before index resolves (50ms debounce fires while index is still pending)
    f.type(query);
    await f.tick(100);
    assert.match(f.text(), /Đang tải danh mục sản phẩm/, `Query "${query}" must show loading status while index is in-flight`);
    assert.doesNotMatch(f.text(), /Không tìm thấy/, `Query "${query}" must never flash false no-results before index loads`);
    assert.equal(f.semanticCalls.length, 0, `Structured query "${query}" must not call semantic while index loads`);

    // Resolve index 700ms later WITHOUT dispatching another input event
    await f.tick(700);
    resolveIndex();
    await f.tick(0);

    assert.match(f.html(), new RegExp(`/san-pham/${expectedSlug}`), `Query "${query}" must auto-render ${expectedSlug} once index resolves`);
    assert.doesNotMatch(f.text(), /Đang tải|Không tìm thấy/);
    assert.equal(f.semanticCalls.length, 0);
  }
});

test('IDX-05/06/07: valid empty index shows no-results; index error shows explicit retry button and recovers without retyping', async () => {
  // IDX-05: valid empty array index -> genuine no-results after ready
  const fEmpty = createPolicyShellFixture({
    fetchIndex: async () => ({ ok: true, json: async () => [] })
  });
  fEmpty.openSearch();
  fEmpty.type('USB-C');
  await fEmpty.tick(100);
  assert.match(fEmpty.text(), /Không tìm thấy sản phẩm phù hợp/);
  assert.doesNotMatch(fEmpty.text(), /Đang tải/);

  // IDX-06 & IDX-07: first fetch fails 503 -> error state with retry button (no false no-results); click retry -> loads and renders
  let attempt = 0;
  const fErr = createPolicyShellFixture({
    fetchIndex: async () => {
      attempt++;
      if (attempt === 1) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, json: async () => LIVE_LIKE_CATALOG };
    }
  });
  fErr.openSearch();
  fErr.type('USB-C');
  await fErr.tick(100);
  assert.doesNotMatch(fErr.text(), /Không tìm thấy sản phẩm phù hợp/, 'Index error must not claim no matching products');
  const retryBtn = fErr.document.querySelector('[data-search-retry]');
  assert.ok(retryBtn, 'Error state must render an explicit retry button');
  assert.ok(fErr.document.querySelector('a[href^="/cua-hang"]'), 'Error state must link to /cua-hang');

  // Explicit retry click without retyping query
  retryBtn.dispatchEvent(new fErr.window.Event('click', { bubbles: true }));
  await fErr.tick(50);
  assert.equal(attempt, 2);
  assert.match(fErr.html(), /\/san-pham\/gaeru-k9/);
});

test('IDX-09/10/11: query change, panel close, and full catalog products-loaded event maintain strict concurrency invariants', async () => {
  // IDX-09: query changes from USB-C to P01 before index resolves -> only P01 renders
  let resolveA;
  const fChange = createPolicyShellFixture({
    fetchIndex: () => new Promise((r) => { resolveA = () => r({ ok: true, json: async () => LIVE_LIKE_CATALOG }); })
  });
  fChange.openSearch();
  fChange.type('USB-C');
  await fChange.tick(80);
  fChange.type('P01');
  await fChange.tick(80);
  resolveA();
  await fChange.tick(0);
  assert.match(fChange.html(), /\/san-pham\/gaeru-p01/);
  assert.doesNotMatch(fChange.html(), /\/san-pham\/gaeru-m3/);

  // IDX-10: closing panel before index resolves must NOT reopen or write stale results
  let resolveClosed;
  const fClosed = createPolicyShellFixture({
    fetchIndex: () => new Promise((r) => { resolveClosed = () => r({ ok: true, json: async () => LIVE_LIKE_CATALOG }); })
  });
  fClosed.openSearch();
  fClosed.type('USB-C');
  await fClosed.tick(80);
  fClosed.closeSearch();
  resolveClosed();
  await fClosed.tick(50);
  assert.equal(fClosed.html(), '');

  // IDX-11: gaeru:products-loaded arriving while index is still pending immediately renders from full catalog
  const fLoaded = createPolicyShellFixture({
    fetchIndex: () => new Promise(() => {}) // never resolves
  });
  fLoaded.openSearch();
  fLoaded.type('USB-C');
  await fLoaded.tick(80);
  assert.match(fLoaded.text(), /Đang tải danh mục sản phẩm/);
  fLoaded.window.GAERUStore = { products: LIVE_LIKE_CATALOG };
  fLoaded.document.dispatchEvent(new fLoaded.window.CustomEvent('gaeru:products-loaded'));
  await fLoaded.tick(0);
  assert.match(fLoaded.html(), /\/san-pham\/gaeru-k9/);
});

// ============================================================================
// SEARCH-DEVICE-INTENT-01 (INT-01 .. INT-17)
// ============================================================================

test('INT-01..INT-12 & INT-17: device intent classifier keeps video/accessory separate from mic port filtering while preserving hard mic constraints', () => {
  const ctx = vm.createContext({ window: {}, URL });
  vm.runInContext(
    SHELL_SRC.slice(SHELL_SRC.indexOf('const SHELL_SEARCH_CATEGORY_ALIASES'), SHELL_SRC.indexOf('let semanticSearchTimer;')),
    ctx
  );
  const { inspect, classifyIntent, hasDevicePortQuery } = ctx.window.GAERUCatalogSearch;

  const slugsOf = (res) => Array.from(res.products, (p) => p.slug);

  // INT-01: gimbal iPhone livestream -> P01 present, no mic guidance, not blocked by audio port constraint
  const r01 = inspect(LIVE_LIKE_CATALOG, 'gimbal iPhone livestream');
  assert.deepEqual(slugsOf(r01), ['gaeru-p01']);
  assert.equal(r01.guidance, '');
  assert.equal(hasDevicePortQuery('gimbal iPhone livestream'), false);
  assert.equal(classifyIntent('gimbal iPhone livestream').productKind, 'video');

  // INT-02: gimbal iPhone 15 vlog -> P01 present without requiring USB-C receiver
  const r02 = inspect(LIVE_LIKE_CATALOG, 'gimbal iPhone 15 vlog');
  assert.deepEqual(slugsOf(r02), ['gaeru-p01']);
  assert.equal(r02.guidance, '');

  // INT-03: P01 iPhone 14 livestream -> P01 present
  const r03 = inspect(LIVE_LIKE_CATALOG, 'P01 iPhone 14 livestream');
  assert.deepEqual(slugsOf(r03), ['gaeru-p01']);
  assert.equal(r03.guidance, '');

  // INT-04: tripod iPhone vlog & P185 iPhone -> P185 present
  const r04a = inspect(LIVE_LIKE_CATALOG, 'tripod iPhone vlog');
  assert.deepEqual(slugsOf(r04a), ['gaeru-p185']);
  assert.equal(r04a.guidance, '');
  const r04b = inspect(LIVE_LIKE_CATALOG, 'P185 iPhone');
  assert.deepEqual(slugsOf(r04b), ['gaeru-p185']);

  // INT-05/06/07/08: mic queries & exact SKUs keep hard same-SKU port/count rules untouched
  const r05 = inspect(LIVE_LIKE_CATALOG, 'micro iPhone 14');
  assert.deepEqual(slugsOf(r05), ['gaeru-k9', 'gaeru-m3']);
  assert.equal(hasDevicePortQuery('micro iPhone 14'), true);
  assert.match(r05.guidance, /Lightning/);

  const r06 = inspect(LIVE_LIKE_CATALOG, 'micro iPhone 15');
  assert.deepEqual(slugsOf(r06), ['gaeru-k9', 'gaeru-m3']);
  assert.equal(slugsOf(r06).includes('gaeru-p185'), false);

  const r07 = inspect(LIVE_LIKE_CATALOG, 'micro iPhone 15 bộ 2 micro');
  assert.deepEqual(slugsOf(r07), ['gaeru-k9', 'gaeru-m3']);
  assert.equal(r07.bestVariantBySlug.get('gaeru-k9')?.sku, 'K9TC2M');

  assert.equal(inspect(LIVE_LIKE_CATALOG, 'K9TC2M').products[0]?.slug, 'gaeru-k9');
  assert.equal(inspect(LIVE_LIKE_CATALOG, 'G4').products[0]?.slug, 'dau-chuyen-doi-micro-gaeru');

  // INT-09: bare "iPhone" / "iPhone livestream" does not assume mic-only and retains video/accessory clamp devices
  const r09 = inspect(LIVE_LIKE_CATALOG, 'iPhone livestream');
  assert.equal(classifyIntent('iPhone livestream').productKind, 'unknown');
  assert.ok(slugsOf(r09).includes('gaeru-p01'), 'iPhone livestream must include gimbal P01');
  assert.ok(slugsOf(r09).includes('gaeru-k9'), 'iPhone livestream must include compatible mics');

  // INT-10: mixed query "gimbal và micro iPhone 15 livestream" returns BOTH P01 and USB-C-compatible mics
  const r10 = inspect(LIVE_LIKE_CATALOG, 'gimbal và micro iPhone 15 livestream');
  assert.equal(classifyIntent('gimbal và micro iPhone 15 livestream').productKind, 'mixed');
  assert.ok(slugsOf(r10).includes('gaeru-p01'), 'Mixed query must keep gimbal P01');
  assert.ok(slugsOf(r10).includes('gaeru-k9'), 'Mixed query must keep compatible USB-C mic K9');
  assert.equal(slugsOf(r10).includes('gaeru-p185'), false, 'Mixed gimbal+mic query must not pull unrelated tripod');

  // INT-12: catalog category=video filter after inspect keeps P01
  const videoFiltered = Array.from(r01.products).filter((p) => p.category === 'video');
  assert.deepEqual(videoFiltered.map((p) => p.slug), ['gaeru-p01']);

  // INT-17: Vietnamese accents / uppercase consistency
  assert.deepEqual(slugsOf(inspect(LIVE_LIKE_CATALOG, 'GIMBAL IPHONE 15 VLOG')), ['gaeru-p01']);
  assert.deepEqual(slugsOf(inspect(LIVE_LIKE_CATALOG, 'Chân đỡ iPhone 15')), ['gaeru-p185']);
});

test('INT-14 & INT-15 (backend): /api/search/semantic preserves P01/P185 for iPhone video/tripod queries and keeps strict same-SKU rules for mics', async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const pool = {
    async query(sql, values) {
      const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
      return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
    },
    async connect() { return { query: pool.query, release() {} }; }
  };
  await migrateDatabase(pool);

  const p01 = (await pool.query("INSERT INTO products(slug,name,category,description,active) VALUES('gaeru-p01','GAERU P01','video','Gimbal AI tự động nhận diện khuôn mặt xoay 360',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO product_variants(product_id,sku,name,options,price_vnd,stock_quantity,active) VALUES($1,'P01','Gimbal P01 để bàn','{\"Phiên bản\":\"Gimbal P01 để bàn\"}'::jsonb,455000,5,true)", [p01.id]);

  const p185 = (await pool.query("INSERT INTO products(slug,name,category,description,active) VALUES('gaeru-p185','GAERU P185','accessory','Gậy chụp hình selfie tripod 4 chân kèm remote Bluetooth sạc Type-C',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO product_variants(product_id,sku,name,options,price_vnd,stock_quantity,active) VALUES($1,'P185','Phiên bản tiêu chuẩn','{}'::jsonb,315000,5,true)", [p185.id]);

  const k9 = (await pool.query("INSERT INTO products(slug,name,category,description,active) VALUES('gaeru-k9','GAERU K9','audio','Micro thu âm không dây cài áo',true) RETURNING id")).rows[0];
  await pool.query(
    `INSERT INTO product_variants(product_id,sku,name,options,price_vnd,stock_quantity,active) VALUES
     ($1,'K9IP1M','Chân Lightning · Bộ 1 Micro','{"Loại Chân Cắm":"Chân Lightning","Lựa chọn":"Bộ 1 Micro"}'::jsonb,200000,5,true),
     ($1,'K9TC2M','Chân Type C · Bộ 2 Micro','{"Loại Chân Cắm":"Chân Type C","Lựa chọn":"Bộ 2 Micro"}'::jsonb,250000,5,true)`,
    [k9.id]
  );

  const app = createApp({ pool, sessionStore: new session.MemoryStore(), config: { NODE_ENV: 'test', SESSION_SECRET: 'search-intent-sem-secret-at-least-32-chars' } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  // INT-14: gimbal iPhone 15 vlog MUST return gaeru-p01 (not zeroed by implicit iPhone USB-C port)
  const rGimbal = await fetch(base + '/api/search/semantic?q=' + encodeURIComponent('gimbal iPhone 15 vlog'));
  assert.equal(rGimbal.status, 200);
  const dGimbal = await rGimbal.json();
  assert.equal(dGimbal.products.some((p) => p.slug === 'gaeru-p01'), true, 'Semantic search must return gaeru-p01 for gimbal iPhone 15 vlog');
  assert.equal(dGimbal.products.some((p) => p.slug === 'gaeru-k9'), false, 'Gimbal query must not return unrelated mic');

  // Tripod iPhone vlog MUST return gaeru-p185
  const rTripod = await fetch(base + '/api/search/semantic?q=' + encodeURIComponent('tripod iPhone vlog'));
  assert.equal(rTripod.status, 200);
  const dTripod = await rTripod.json();
  assert.equal(dTripod.products.some((p) => p.slug === 'gaeru-p185'), true);

  // INT-15: micro iPhone 14 bộ 2 micro MUST still exclude K9 (no single SKU has Lightning + 2 mic) and exclude P01/P185
  const rMic = await fetch(base + '/api/search/semantic?q=' + encodeURIComponent('micro iPhone 14 bộ 2 micro'));
  assert.equal(rMic.status, 200);
  const dMic = await rMic.json();
  assert.equal(dMic.products.some((p) => p.slug === 'gaeru-k9'), false);
  assert.equal(dMic.products.some((p) => p.slug === 'gaeru-p01'), false);
  assert.equal(dMic.products.some((p) => p.slug === 'gaeru-p185'), false);
});
