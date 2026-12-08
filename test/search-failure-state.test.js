'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

function fixture(semantic, products = [], fetchIndex = async () => response([])) {
  const { window: domWindow, document } = parseHTML('<html><body><div id="site-header"></div><main></main><div id="site-footer"></div></body></html>');
  // Linkedom's default view shares Node globals; isolate script-owned globals per page.
  const window = new Proxy({}, { get(target, key) { return key in target ? Reflect.get(target, key) : domWindow[key]; } });
  let now = 0, nextId = 0;
  const timers = new Map(), requests = [];
  const setTimeout = (fn, ms = 0) => { const id = ++nextId; timers.set(id, { fn, at: now + ms }); return id; };
  const clearTimeout = id => timers.delete(id);
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.requestAnimationFrame = fn => { fn(); return 1; };
  window.scrollTo = () => {};
  window.GAERUStore = { searchProducts: () => products };
  window.setTimeout = setTimeout;
  window.clearTimeout = clearTimeout;
  const ctx = { window, document, location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1' },
    history: { replaceState() {} }, navigator: { userAgent: 'test' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CustomEvent: window.CustomEvent, Event: window.Event, Node: window.Node, AbortController,
    HTMLScriptElement: { supports: () => false }, URLSearchParams, setTimeout, clearTimeout,
    requestAnimationFrame: window.requestAnimationFrame,
    fetch: (url, options) => {
      if (url === '/api/search-index.json') return fetchIndex(options.signal);
      if (!String(url).includes('/api/search/semantic')) return Promise.resolve({ ok: true, json: async () => [] });
      const request = { url, options }; requests.push(request);
      return Promise.resolve().then(() => semantic(request, requests.length));
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../store-shell.js'), 'utf8'), ctx);
  async function tick(ms) {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); now = next[1].at; next[1].fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    now = end;
    await new Promise(resolve => setImmediate(resolve));
  }
  const input = document.querySelector('#search-query');
  const type = value => { input.value = value; input.dispatchEvent(new window.Event('input', { bubbles: true })); };
  return { window, document, requests, type, tick, text: () => document.querySelector('#search-results').textContent };
}
const response = data => ({ ok: true, json: async () => data });

for (const status of [429, 500, 503]) {
  test(`search HTTP ${status} ends loading with retry guidance`, async () => {
    const f = fixture(async () => ({ ok: false, status, json: async () => ({}) }));
    f.type('unknown query'); await f.tick(270);
    assert.doesNotMatch(f.text(), /Đang tìm/);
    assert.match(f.text(), /thử lại/i);
  });
}
for (const data of [null, [], {}]) {
  test(`search malformed payload ${JSON.stringify(data)} ends loading`, async () => {
    const f = fixture(async () => response(data));
    f.type('unknown query'); await f.tick(270);
    assert.doesNotMatch(f.text(), /Đang tìm/);
    assert.match(f.text(), /thử lại/i);
  });
}
test('search transport/JSON failure ends loading and valid empty response stays distinct', async () => {
  for (const semantic of [async () => { throw Error('offline'); }, async () => ({ ok: true, json: async () => { throw Error('bad json'); } })]) {
    const f = fixture(semantic); f.type('unknown query'); await f.tick(270);
    assert.match(f.text(), /thử lại/i); assert.doesNotMatch(f.text(), /Đang tìm/);
  }
  const f = fixture(async () => response({ products: [], articles: [] }));
  f.type('unknown query'); await f.tick(270);
  assert.match(f.text(), /Không tìm thấy/); assert.doesNotMatch(f.text(), /Đang tìm|thử lại/i);
});
test('search failure retains an available lexical result', async () => {
  let resolve;
  const f = fixture(() => new Promise(r => { resolve = r; }), [{ slug: 'micro', name: 'Synthetic microphone' }]);
  f.type('micro'); await f.tick(270);
  const link = f.document.querySelector('#search-results a');
  resolve({ ok: false, status: 503 }); await f.tick(0);
  assert.equal(f.document.querySelector('#search-results a'), link, 'failure must preserve the existing interactive node');
  assert.match(f.text(), /Synthetic microphone/); assert.doesNotMatch(f.text(), /Đang tìm/);
});
test('hung search times out, aborts and cannot publish a late response', async () => {
  let resolve;
  const f = fixture(() => new Promise(r => { resolve = r; }));
  f.type('unknown query'); await f.tick(270); assert.match(f.text(), /Đang tìm/);
  await f.tick(8000); assert.match(f.text(), /thử lại/i);
  assert.equal(f.requests[0].options.signal.aborted, true);
  resolve(response({ products: [{ slug: 'late', name: 'Late result' }] })); await f.tick(0);
  assert.doesNotMatch(f.text(), /Late result/);
});
test('old response cannot replace a newer request even when the query returns to the same text', async () => {
  let oldResolve;
  const f = fixture((_req, n) => n === 1 ? new Promise(r => { oldResolve = r; }) : response({ products: [{ slug: 'fresh', name: 'Fresh result' }] }));
  f.type('same query'); await f.tick(270);
  f.type('other query'); f.type('same query'); await f.tick(270);
  oldResolve(response({ products: [{ slug: 'stale', name: 'Stale result' }] })); await f.tick(0);
  assert.match(f.text(), /Fresh result/); assert.doesNotMatch(f.text(), /Stale result/);
});
test('closing search cancels its request and clears UI', async () => {
  const f = fixture(() => new Promise(() => {}));
  f.document.querySelector('.search-toggle').dispatchEvent(new f.window.Event('click', { bubbles: true }));
  await f.tick(0);
  f.type('unknown query'); await f.tick(270);
  f.document.querySelector('.menu-toggle').dispatchEvent(new f.window.Event('click', { bubbles: true }));
  assert.equal(f.requests[0].options.signal.aborted, true);
  await f.tick(8500); assert.equal(f.text(), '');
});

test('legacy search retries after a synchronous failure and after a timeout while reading the body', async () => {
  let calls = 0;
  let bodySignal;
  const f = fixture(() => response([]), [], signal => {
    calls++;
    if (calls === 1) throw new Error('Network setup failed');
    if (calls === 2) {
      bodySignal = signal;
      return {ok:true, json:()=>new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')), {once:true});
      })};
    }
    return response([]);
  });
  const focus = () => f.document.querySelector('#search-query').dispatchEvent(new f.window.Event('focus'));
  focus();
  await f.tick(0);
  assert.equal(calls, 1);
  focus();
  await f.tick(0);
  focus();
  assert.equal(calls, 2);
  await f.tick(8000);
  assert.equal(bodySignal.aborted, true);
  focus();
  await f.tick(0);
  assert.equal(calls, 3);
});
