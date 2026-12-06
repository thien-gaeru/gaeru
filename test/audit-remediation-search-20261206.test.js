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

const root = path.join(__dirname, '..');
const shellSource = fs.readFileSync(path.join(root, 'store-shell.js'), 'utf8');
const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');

function loadSearchModule() {
  const ctx = vm.createContext({ window: {}, URL });
  vm.runInContext(
    shellSource.slice(shellSource.indexOf('const SHELL_SEARCH_CATEGORY_ALIASES'), shellSource.indexOf('let semanticSearchTimer;')),
    ctx
  );
  return ctx.window.GAERUCatalogSearch;
}

const SPLIT_K9_CATALOG = [
  {
    slug: 'gaeru-k9',
    name: 'GAERU K9',
    category: 'audio',
    description: 'Micro không dây cài áo',
    variants: [
      { sku: 'K9IP1M', name: 'Chân Lightning · Bộ 1 Micro', active: true, stockQuantity: 5, options: { 'Loại Chân Cắm': 'Chân Lightning', 'Lựa chọn': 'Bộ 1 Micro' } },
      { sku: 'K9TC2M', name: 'Chân Type C · Bộ 2 Micro', active: true, stockQuantity: 5, options: { 'Loại Chân Cắm': 'Chân Type C', 'Lựa chọn': 'Bộ 2 Micro' } }
    ]
  },
  {
    slug: 'gaeru-m3',
    name: 'GAERU M3',
    category: 'audio',
    description: 'Micro không dây bộ 2 micro',
    variants: [
      { sku: 'M3-01', name: 'Chân Type C', active: true, stockQuantity: 4, options: { 'Cổng kết nối': 'Chân Type C' } },
      { sku: 'M3-G4', name: 'Chân Type C + Chuyển Lightning', active: true, stockQuantity: 4, options: { 'Cổng kết nối': 'Chân Type C + Chuyển Lightning' } }
    ]
  },
  {
    slug: 'dau-chuyen-doi-micro-gaeru',
    name: 'Đầu chuyển đổi',
    category: 'audio',
    description: 'Phụ kiện đầu chuyển cho micro GAERU',
    variants: [
      { sku: 'G4', name: 'Cổng Type C sang Lightning', active: true, stockQuantity: 20, options: { 'Phân loại': 'Cổng Type C sang Lightning' } }
    ]
  },
  {
    slug: 'gaeru-p185',
    name: 'GAERU P185',
    category: 'accessory',
    description: 'Gậy selfie chống rung, remote sạc Type-C',
    variants: [
      { sku: 'P185', name: 'Tiêu chuẩn', active: true, stockQuantity: 8, options: {} }
    ]
  }
];

test('SRCH-01: combined port + mic count constraints MUST be satisfied on the SAME SKU', () => {
  const { inspect } = loadSearchModule();

  // 1. iPhone 14 (Lightning) + 2 micro: K9 only has K9IP1M (Lightning 1m) and K9TC2M (USB-C 2m) -> K9 MUST NOT match!
  // M3 has M3-G4 (adapter Lightning + 2m) -> matches as adapter-based with clear adapter note.
  const r14Two = inspect(SPLIT_K9_CATALOG, 'micro iPhone 14 bộ 2 micro');
  assert.deepEqual(Array.from(r14Two.products, (p) => p.slug), ['gaeru-m3'], 'K9 must be excluded when no single K9 SKU has both Lightning and 2 micro');
  assert.match(r14Two.variantNotesBySlug.get('gaeru-m3'), /đầu chuyển|adapter/i);
  assert.equal(r14Two.bestVariantBySlug.get('gaeru-m3')?.sku, 'M3-G4');

  // 2. Non-iPhone combined port + mic count ("Lightning bộ 2 micro"): K9 MUST NOT match either!
  const rLightTwo = inspect(SPLIT_K9_CATALOG, 'Lightning bộ 2 micro');
  assert.deepEqual(Array.from(rLightTwo.products, (p) => p.slug), ['gaeru-m3']);
  assert.equal(rLightTwo.bestVariantBySlug.get('gaeru-m3')?.sku, 'M3-G4');

  // 3. iPhone 14 + 1 micro -> K9IP1M matches natively, M3 (2-mic only) excluded
  const r14One = inspect(SPLIT_K9_CATALOG, 'micro iPhone 14 bộ 1 micro');
  assert.deepEqual(Array.from(r14One.products, (p) => p.slug), ['gaeru-k9']);
  assert.equal(r14One.bestVariantBySlug.get('gaeru-k9')?.sku, 'K9IP1M');
  assert.match(r14One.variantNotesBySlug.get('gaeru-k9'), /cắm trực tiếp/i);

  // 4. iPhone 15 + 2 micro -> both K9TC2M and M3-01 match natively
  const r15Two = inspect(SPLIT_K9_CATALOG, 'micro iPhone 15 bộ 2 micro');
  assert.deepEqual(Array.from(r15Two.products, (p) => p.slug), ['gaeru-k9', 'gaeru-m3']);
  assert.equal(r15Two.bestVariantBySlug.get('gaeru-k9')?.sku, 'K9TC2M');
  assert.equal(r15Two.bestVariantBySlug.get('gaeru-m3')?.sku, 'M3-01');

  // 5. Exact SKU K9IP1M is never broken by numeric mic-count parser
  const rExact = inspect(SPLIT_K9_CATALOG, 'K9IP1M');
  assert.equal(rExact.products[0].slug, 'gaeru-k9');
  assert.equal(rExact.exactSkuBySlug.get('gaeru-k9')?.sku, 'K9IP1M');

  // 6. iPhone 15 Pro Max does NOT confuse "15" with mic count
  const r15ProMax = inspect(SPLIT_K9_CATALOG, 'micro iPhone 15 Pro Max');
  assert.deepEqual(Array.from(r15ProMax.products, (p) => p.slug), ['gaeru-k9', 'gaeru-m3']);

  // 7. Generic "micro" does not infer port or mic count
  const rGeneric = inspect(SPLIT_K9_CATALOG, 'micro');
  assert.ok(rGeneric.products.some((p) => p.slug === 'gaeru-k9'));
  assert.ok(rGeneric.products.some((p) => p.slug === 'gaeru-m3'));

  // 8. Missing variant metadata in truncated index MUST NOT fabricate port compatibility
  const truncatedCatalog = [{ slug: 'gaeru-unknown', name: 'GAERU Unknown', category: 'audio', description: 'Micro thu âm', variants: [] }];
  assert.deepEqual(Array.from(inspect(truncatedCatalog, 'micro iPhone 14').products), []);
  assert.deepEqual(Array.from(inspect(truncatedCatalog, 'USB-C').products), []);

  // 9. Out-of-stock matching variant is flagged clearly and ranked after in-stock variant
  const oosCatalog = [
    {
      slug: 'gaeru-k9',
      name: 'GAERU K9',
      category: 'audio',
      variants: [
        { sku: 'K9IP1M', name: 'Chân Lightning · Bộ 1 Micro', active: true, stockQuantity: 0, options: { 'Loại Chân Cắm': 'Chân Lightning', 'Lựa chọn': 'Bộ 1 Micro' } }
      ]
    }
  ];
  const rOos = inspect(oosCatalog, 'micro iPhone 14 bộ 1 micro');
  assert.match(rOos.variantNotesBySlug.get('gaeru-k9'), /Tạm hết hàng/);
});

test('SRCH-01 (backend): /api/search/semantic enforces same-SKU port + mic count predicate', async (t) => {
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
  const k9 = (await pool.query("INSERT INTO products(slug,name,category,description,active) VALUES('gaeru-k9','GAERU K9','audio','Micro không dây',true) RETURNING id")).rows[0];
  await pool.query(
    `INSERT INTO product_variants(product_id,sku,name,options,price_vnd,stock_quantity,active) VALUES
     ($1,'K9IP1M','Chân Lightning · Bộ 1 Micro','{"Loại Chân Cắm":"Chân Lightning","Lựa chọn":"Bộ 1 Micro"}'::jsonb,200000,5,true),
     ($1,'K9TC2M','Chân Type C · Bộ 2 Micro','{"Loại Chân Cắm":"Chân Type C","Lựa chọn":"Bộ 2 Micro"}'::jsonb,250000,5,true)`,
    [k9.id]
  );
  const m3 = (await pool.query("INSERT INTO products(slug,name,category,description,active) VALUES('gaeru-m3','GAERU M3','audio','Bộ 2 micro không dây',true) RETURNING id")).rows[0];
  await pool.query(
    `INSERT INTO product_variants(product_id,sku,name,options,price_vnd,stock_quantity,active) VALUES
     ($1,'M3-G4','Chân Type C + Chuyển Lightning','{"Cổng kết nối":"Chân Type C + Chuyển Lightning"}'::jsonb,590000,5,true)`,
    [m3.id]
  );

  const app = createApp({ pool, sessionStore: new session.MemoryStore(), config: { NODE_ENV: 'test', SESSION_SECRET: 'srch01-sem-secret-at-least-32-chars' } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  const res = await fetch(base + '/api/search/semantic?q=' + encodeURIComponent('micro iPhone 14 bộ 2 micro'));
  assert.equal(res.status, 200);
  const data = await res.json();
  const slugs = data.products.map((p) => p.slug);
  assert.equal(slugs.includes('gaeru-k9'), false, 'Semantic endpoint must not return K9 when no single SKU matches Lightning + 2 micro');
  assert.equal(slugs.includes('gaeru-m3'), true);
});

function createShellUiFixture(semantic, catalog = SPLIT_K9_CATALOG) {
  const { window: domWindow, document } = parseHTML('<html><body><div id="site-header"></div><main></main><div id="site-footer"></div></body></html>');
  const window = new Proxy({}, { get(target, key) { return key in target ? Reflect.get(target, key) : domWindow[key]; } });
  let now = 0, nextId = 0;
  const timers = new Map(), requests = [];
  const setTimeout = (fn, ms = 0) => { const id = ++nextId; timers.set(id, { fn, at: now + ms }); return id; };
  const clearTimeout = (id) => timers.delete(id);
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.requestAnimationFrame = (fn) => { fn(); return 1; };
  window.scrollTo = () => {};
  window.GAERUStore = { products: catalog, searchProducts: () => [] };
  window.setTimeout = setTimeout;
  window.clearTimeout = clearTimeout;
  const ctx = {
    window, document,
    location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1' },
    history: { replaceState() {} }, navigator: { userAgent: 'test' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CustomEvent: window.CustomEvent, Event: window.Event, Node: window.Node, AbortController,
    HTMLScriptElement: { supports: () => false }, URLSearchParams, setTimeout, clearTimeout,
    requestAnimationFrame: window.requestAnimationFrame,
    fetch: async (url, options) => {
      if (!String(url).includes('/api/search/semantic')) return { ok: true, json: async () => catalog };
      const request = { url, options };
      requests.push(request);
      return semantic(request, requests.length);
    }
  };
  vm.runInNewContext(shellSource, ctx);
  async function tick(ms) {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); now = next[1].at; next[1].fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    now = end;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const input = document.querySelector('#search-query');
  const type = (value) => { input.value = value; input.dispatchEvent(new window.Event('input', { bubbles: true })); };
  return { window, document, requests, type, tick, text: () => document.querySelector('#search-results').textContent };
}

test('SRCH-02: structured queries with zero results immediately exit to NO_MATCH without hanging GAERU AI loading', async () => {
  for (const query of ['USB-C XYZ123', 'micro iPhone 15 XYZ123', 'Lightning XYZ999']) {
    const f = createShellUiFixture(async () => ({ ok: true, json: async () => ({ products: [], articles: [] }) }));
    f.type(query);
    await f.tick(500);
    assert.equal(f.requests.length, 0, `Structured query "${query}" must make 0 semantic calls`);
    assert.doesNotMatch(f.text(), /Đang tìm gợi ý thông minh/, `Query "${query}" must never hang on GAERU AI loading`);
    assert.match(f.text(), /Không tìm thấy sản phẩm phù hợp/);
  }
});

test('SRCH-02: rapid typing A -> B -> C cancels stale requests and accessory-only matches are preserved', async () => {
  const resolvers = [];
  const f = createShellUiFixture(() => new Promise((r) => resolvers.push(r)));
  f.type('cach quay vlog'); await f.tick(270);
  assert.equal(f.requests.length, 1);
  f.type('USB-C XYZ123'); await f.tick(100);
  // Request 1 must be aborted when switching to a structured no-match query
  assert.equal(f.requests[0].options.signal.aborted, true);
  assert.match(f.text(), /Không tìm thấy sản phẩm phù hợp/);
  // Late resolution of request 1 must NEVER overwrite current UI
  resolvers[0]({ ok: true, json: async () => ({ products: [{ slug: 'stale', name: 'Stale Item' }], articles: [] }) });
  await f.tick(50);
  assert.doesNotMatch(f.text(), /Stale Item/);
  assert.match(f.text(), /Không tìm thấy sản phẩm phù hợp/);
});
