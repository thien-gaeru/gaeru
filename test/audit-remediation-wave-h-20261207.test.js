'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { webcrypto } = crypto;
const express = require('express');
const { Pool } = require('pg');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase } = require('../src/migrate');
const { createStoreApi } = require('../src/store-api');
const { createMarketing } = require('../src/marketing');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

async function waitForCondition(fn, { timeoutMs = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function deviceStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: (n) => [...values.keys()][n],
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: (k) => values.delete(k)
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function createCheckoutHarness({
  t,
  fetchImpl,
  session = { customer: { id: 'cust-a' } },
  sharedStorage = deviceStorage(),
  tabStorage = deviceStorage(),
  search = '?variant=v1',
  productsData = null,
  bundleQuoteTimeoutMs
}) {
  const { parseHTML } = require('linkedom');
  const { document, window: domWindow } = parseHTML(
    '<html><head></head><body><main><section id="checkout-content"></section></main></body></html>'
  );
  const root = document.querySelector('#checkout-content');
  const htmlDesc = Object.getOwnPropertyDescriptor(domWindow.Element.prototype, 'innerHTML');
  Object.defineProperty(root, 'innerHTML', {
    get() { return htmlDesc.get.call(this); },
    set(value) {
      htmlDesc.set.call(this, value);
      const f = this.querySelector('form');
      if (!f) return;
      f.elements = Object.fromEntries([...f.querySelectorAll('[name]')].map((x) => [x.name, x]));
      for (const sel of f.querySelectorAll('select')) {
        Object.defineProperty(sel, 'value', { value: sel.querySelector('option')?.value || '', writable: true });
      }
    }
  });
  const commerce = fs.readFileSync(path.join(__dirname, '../commerce.js'), 'utf8');
  const checkoutFlow = require('../checkout-flow');
  const redirects = [];
  const activeTimers = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      fn(...args);
    }, ms);
    if (typeof id?.unref === 'function') id.unref();
    activeTimers.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    activeTimers.delete(id);
    clearTimeout(id);
  };
  const cleanup = () => {
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
  };
  if (t) t.after(cleanup);
  const windowObj = {
    GAERUCustomerSession: {
      get customer() { return session.customer; },
      set customer(v) { session.customer = v; },
      async refresh() {}
    },
    addEventListener() {},
    GAERUCheckout: {
      ...checkoutFlow,
      ...(bundleQuoteTimeoutMs ? { bundleQuoteTimeoutMs } : {}),
      hydrateContact() {},
      bindRecoveryConsent() {},
      watchBankTransfer() {}
    }
  };
  const wrappedFetch = async (url, opts = {}) => {
    if (url === '/api/orders/checkout-attempt/open') {
      return jsonResponse({ key: opts.headers.get('X-Idempotency-Key') });
    }
    if (url === '/api/customer/cart/sync') {
      return jsonResponse({ customerId: session.customer?.id || 'guest', revision: 0, items: [] });
    }
    return fetchImpl(url, opts);
  };
  const ctx = vm.createContext({
    document,
    window: windowObj,
    localStorage: sharedStorage,
    sessionStorage: tabStorage,
    location: { search, assign: (u) => redirects.push(u) },
    crypto: webcrypto,
    TextEncoder,
    Headers,
    FormData,
    URLSearchParams,
    AbortController,
    CustomEvent: domWindow.CustomEvent,
    Event: domWindow.Event,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    fetch: wrappedFetch
  });
  vm.runInContext(commerce.replace(/bindGlobalControls\(\);\s*initializeStore\(\);\s*$/, ''), ctx);
  const defaultProducts = productsData || [{
    id: 'prod-1',
    name: 'Micro WaveH',
    active: true,
    variants: [
      { id: 'v1', name: 'USB-C', sku: 'WH-V1', active: true, stockQuantity: 10, priceVnd: 300000 },
      { id: 'v2', name: 'Lightning', sku: 'WH-V2', active: true, stockQuantity: 10, priceVnd: 200000 }
    ]
  }];
  ctx.__seedProducts = defaultProducts;
  vm.runInContext('products = __seedProducts;', ctx);
  return { ctx, root, document, domWindow, sharedStorage, tabStorage, session, redirects, cleanup };
}

function fillCheckoutForm(form, overrides = {}) {
  const vals = {
    name: 'Khach WaveH',
    email: 'waveh@example.invalid',
    phone: '0901234567',
    address: '12 Le Loi, Hoan Kiem',
    city: 'Hà Nội',
    note: '',
    paymentMethod: 'cod',
    ...overrides
  };
  for (const [k, v] of Object.entries(vals)) {
    if (form.elements[k]) form.elements[k].value = v;
  }
}

async function createDbPool(t) {
  if (process.env.TEST_PG_URL) {
    const pool = new Pool({ connectionString: process.env.TEST_PG_URL, max: 10 });
    await migrateDatabase(pool);
    t.after(() => pool.end());
    return { pool, isNativePg: true };
  }
  const db = await PGlite.create();
  let txChain = Promise.resolve();
  const rawQuery = async (sql, params) => {
    const res = !params && typeof sql === 'string' && sql.includes(';')
      ? (await db.exec(sql)).at(-1)
      : await db.query(sql, params);
    const rows = res?.rows || [];
    return { ...res, rows, rowCount: res?.affectedRows ?? rows.length };
  };
  const pool = {
    query: (sql, params) => {
      const next = txChain.then(() => rawQuery(sql, params));
      txChain = next.catch(() => {});
      return next;
    },
    connect: async () => {
      let releaseLock;
      const myTurn = txChain;
      txChain = txChain.then(() => new Promise((resolve) => { releaseLock = resolve; }));
      await myTurn;
      let released = false;
      return {
        query: (sql, params) => rawQuery(sql, params),
        release: () => {
          if (!released) {
            released = true;
            releaseLock();
          }
        }
      };
    }
  };
  await migrateDatabase(pool);
  t.after(() => db.close());
  return { pool, isNativePg: false };
}

// =============================================================================
// FRONTEND ASYNC RACE MATRIX: T01–T13, T23
// =============================================================================

test('CHECKOUT-PRICE-02 T01: delayed 409 from voucher A after voucher B quote completes MUST NOT overwrite B', async () => {
  const orderReqs = [];
  const orderGates = [];
  const h = createCheckoutHarness({
    fetchImpl: async (url, opts = {}) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t01' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/customer/marketing/quote') {
        const { code } = JSON.parse(opts.body);
        if (code === 'VOUCHERA') {
          return jsonResponse({ code: 'VOUCHERA', subtotalVnd: 300000, bundleDiscountVnd: 0, discountVnd: 30000, message: 'Áp dụng VOUCHERA −30k' });
        }
        if (code === 'VOUCHERB') {
          return jsonResponse({ code: 'VOUCHERB', subtotalVnd: 300000, bundleDiscountVnd: 0, discountVnd: 40000, message: 'Áp dụng VOUCHERB −40k' });
        }
        return jsonResponse({ error: 'Invalid code' }, 400);
      }
      if (url === '/api/orders') {
        const body = JSON.parse(opts.body);
        const gate = deferred();
        orderReqs.push({ body, headers: opts.headers });
        orderGates.push(gate);
        return gate.promise;
      }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);
  const voucherInput = h.root.querySelector('#checkout-voucher-code');

  // Apply Voucher A (30k -> 270k)
  voucherInput.value = 'VOUCHERA';
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await waitForCondition(() => /270\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: '270k total' });

  // Submit with A -> request A held in-flight
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderReqs.length === 1, { label: 'request A dispatched' });
  assert.equal(orderReqs[0].body.voucherCode, 'VOUCHERA');
  assert.equal(orderReqs[0].body.expectedVoucherDiscountVnd, 30000);
  assert.equal(orderReqs[0].body.expectedTotalVnd, 270000);

  // While A is in-flight, customer switches to Voucher B (40k -> 260k) and B quote completes
  voucherInput.value = 'VOUCHERB';
  voucherInput.dispatchEvent(new h.domWindow.Event('input', { bubbles: true }));
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await waitForCondition(() => /260\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: '260k total' });

  // Now delayed 409 PRICE_CHANGED for A (30k -> 10k, 290k) arrives!
  orderGates[0].resolve(jsonResponse({
    error: 'Ưu đãi hoặc tổng thanh toán đã thay đổi từ 270.000 ₫ thành 290.000 ₫.',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 30000, loyaltyDiscountVnd: 0, totalVnd: 270000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 10000, loyaltyDiscountVnd: 0, totalVnd: 290000 }
    }
  }, 409));
  await flushMicrotasks();

  // Assert: UI MUST keep B (260k, −40k), banner hidden, A pending key cleared, button re-enabled
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /260\.000/, 'stale 409 from A MUST NOT overwrite B total 260k');
  assert.match(h.root.querySelector('[data-checkout-discount]').textContent, /40\.000/, 'stale 409 from A MUST NOT overwrite B discount 40k');
  assert.equal(h.root.querySelector('[data-price-change-notice]').hidden, true, 'stale 409 MUST NOT show stale price-change banner');
  assert.equal(h.tabStorage.getItem('gaeru-pending-checkout:cust-a'), null, 'pending order for A MUST still be reconciled/cleared');
  assert.equal(form.querySelector('button[type="submit"]').disabled, false, 'submit button MUST be unlocked');

  // Next submit sends B with consistent 40k / 260k and succeeds!
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderReqs.length === 2, { label: 'request B dispatched' });
  assert.equal(orderReqs[1].body.voucherCode, 'VOUCHERB');
  assert.equal(orderReqs[1].body.expectedVoucherDiscountVnd, 40000);
  assert.equal(orderReqs[1].body.expectedTotalVnd, 260000);
  orderGates[1].resolve(jsonResponse({ order: { orderNumber: 'WH-T01-B', subtotalVnd: 300000, shippingFeeVnd: 0, discountVnd: 40000, totalVnd: 260000 } }, 201));
  await waitForCondition(() => /WH-T01-B/.test(h.root.textContent), { label: 'order B rendered' });
});

test('CHECKOUT-PRICE-02 T02: delayed 409 from A while B quote is still pending MUST NOT apply A or cancel B quote', async () => {
  const orderGate = deferred();
  const quoteBGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url, opts = {}) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t02' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/customer/marketing/quote') {
        const { code } = JSON.parse(opts.body);
        if (code === 'VOUCHERA') {
          return jsonResponse({ code: 'VOUCHERA', subtotalVnd: 300000, bundleDiscountVnd: 0, discountVnd: 30000, message: 'A −30k' });
        }
        if (code === 'VOUCHERB') return quoteBGate.promise;
      }
      if (url === '/api/orders') {
        orderCount++;
        return orderGate.promise;
      }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);
  const voucherInput = h.root.querySelector('#checkout-voucher-code');

  voucherInput.value = 'VOUCHERA';
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await waitForCondition(() => /270\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: '270k' });

  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'order A sent' });

  // Customer switches to B -> B quote starts and stays pending
  voucherInput.value = 'VOUCHERB';
  voucherInput.dispatchEvent(new h.domWindow.Event('input', { bubbles: true }));
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await flushMicrotasks();

  // Delayed 409 for A arrives while B quote is STILL pending
  orderGate.resolve(jsonResponse({
    error: 'Giá đổi',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { voucherDiscountVnd: 30000, totalVnd: 270000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 10000, loyaltyDiscountVnd: 0, totalVnd: 290000 }
    }
  }, 409));
  await flushMicrotasks();

  assert.equal(h.root.querySelector('[data-price-change-notice]').hidden, true, 'stale A 409 must not open banner');
  assert.match(h.root.querySelector('[data-checkout-discount]').textContent, /^0/, 'must not apply A discount 10k');

  // Now B quote finishes -> MUST apply B cleanly (not fenced by stale A!)
  quoteBGate.resolve(jsonResponse({ code: 'VOUCHERB', subtotalVnd: 300000, bundleDiscountVnd: 0, discountVnd: 40000, message: 'B −40k' }));
  await waitForCondition(() => /260\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: 'B 260k applied' });
  assert.match(h.root.querySelector('[data-checkout-discount]').textContent, /40\.000/);
});

test('CHECKOUT-PRICE-02 T03: clearing voucher while A is pending MUST NOT restore A discount on delayed 409', async () => {
  const orderGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url, opts = {}) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t03' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/customer/marketing/quote') {
        return jsonResponse({ code: 'VOUCHERA', subtotalVnd: 300000, bundleDiscountVnd: 0, discountVnd: 30000, message: 'A −30k' });
      }
      if (url === '/api/orders') { orderCount++; return orderGate.promise; }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);
  const voucherInput = h.root.querySelector('#checkout-voucher-code');

  voucherInput.value = 'VOUCHERA';
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await waitForCondition(() => /270\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: '270k' });

  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'order A sent' });

  // Customer clears voucher input
  voucherInput.value = '';
  voucherInput.dispatchEvent(new h.domWindow.Event('input', { bubbles: true }));
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /300\.000/);

  orderGate.resolve(jsonResponse({
    error: 'Giá đổi',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { voucherDiscountVnd: 30000, totalVnd: 270000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 10000, loyaltyDiscountVnd: 0, totalVnd: 290000 }
    }
  }, 409));
  await flushMicrotasks();

  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /300\.000/, 'must remain 300k');
  assert.match(h.root.querySelector('[data-checkout-discount]').textContent, /^0/, 'must not restore voucher A discount');
  assert.equal(h.root.querySelector('[data-price-change-notice]').hidden, true);
});

test('CHECKOUT-PRICE-02 T04: changing GAERU Xu while request is pending MUST NOT overwrite new Xu selection on delayed 409', async () => {
  const orderGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t04' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 50000 } });
      if (url === '/api/orders') { orderCount++; return orderGate.promise; }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  await waitForCondition(() => h.root.querySelector('[data-checkout-loyalty]').hidden === false, { label: 'loyalty loaded' });
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);
  const checkbox = h.root.querySelector('#checkout-use-loyalty');
  const loyaltyInput = h.root.querySelector('#checkout-loyalty-points');
  checkbox.checked = true;
  checkbox.dispatchEvent(new h.domWindow.Event('change', { bubbles: true }));
  loyaltyInput.value = '20000';
  loyaltyInput.dispatchEvent(new h.domWindow.Event('input', { bubbles: true }));
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /280\.000/);

  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'order sent' });

  // Customer changes Xu to 5,000 while order is in-flight
  loyaltyInput.value = '5000';
  loyaltyInput.dispatchEvent(new h.domWindow.Event('input', { bubbles: true }));
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /295\.000/);

  // Delayed 409 tries to push loyaltyDiscountVnd: 15000
  orderGate.resolve(jsonResponse({
    error: 'Xu thay đổi',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { loyaltyDiscountVnd: 20000, totalVnd: 280000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 0, loyaltyDiscountVnd: 15000, totalVnd: 285000 }
    }
  }, 409));
  await flushMicrotasks();

  assert.equal(loyaltyInput.value, '5000', 'stale 409 MUST NOT overwrite customer Xu input');
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /295\.000/, 'total must reflect 5k Xu');
  assert.equal(h.root.querySelector('[data-price-change-notice]').hidden, true);
});

test('CHECKOUT-PRICE-02 T05: changing city/carrier/payment while pending ignores stale 409', async () => {
  const orderGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t05' });
      if (url === '/api/settings/public') {
        return jsonResponse({
          ordersEnabled: true,
          paymentMethods: ['cod', 'momo'],
          shippingRates: { 'Hà Nội': 15000, 'Đà Nẵng': 35000 },
          shippingCarriers: [{ id: 'ghn', name: 'GHN' }, { id: 'ghtk', name: 'GHTK' }]
        });
      }
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/orders') { orderCount++; return orderGate.promise; }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form, { city: 'Hà Nội', paymentMethod: 'cod', shippingCarrierId: 'ghn' });
  form.elements.city.dispatchEvent(new h.domWindow.Event('change', { bubbles: true }));
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /315\.000/);

  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'order sent' });

  // Customer switches city -> Đà Nẵng, carrier -> ghtk, payment -> momo
  form.elements.city.value = 'Đà Nẵng';
  form.elements.city.dispatchEvent(new h.domWindow.Event('change', { bubbles: true }));
  form.elements.shippingCarrierId.value = 'ghtk';
  form.elements.shippingCarrierId.dispatchEvent(new h.domWindow.Event('change', { bubbles: true }));
  form.elements.paymentMethod.value = 'momo';
  form.elements.paymentMethod.dispatchEvent(new h.domWindow.Event('change', { bubbles: true }));
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /335\.000/);

  orderGate.resolve(jsonResponse({
    error: 'Giá đổi',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { shippingFeeVnd: 15000, totalVnd: 315000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 20000, totalVnd: 320000 }
    }
  }, 409));
  await flushMicrotasks();

  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /335\.000/, 'must keep Đà Nẵng 335k');
  assert.equal(h.root.querySelector('[data-price-change-notice]').hidden, true, 'must not show stale Hà Nội price banner');
});

test('CHECKOUT-PRICE-02 T06: rerender for same owner isolates new DOM from old pending 409', async () => {
  const orderGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t06' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/orders') { orderCount++; return orderGate.promise; }
      if (url === '/api/orders/checkout-attempt') return jsonResponse({ status: 'unknown' });
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const oldForm = h.root.querySelector('#checkout-form');
  fillCheckoutForm(oldForm);
  oldForm.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'old order sent' });

  // Rerender checkout for the SAME owner while request is pending
  await h.ctx.renderCheckout();
  const newForm = h.root.querySelector('#checkout-form');
  assert.notEqual(newForm, oldForm);
  assert.equal(oldForm.isConnected, false);

  orderGate.resolve(jsonResponse({
    error: 'Giá đổi cũ',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { voucherDiscountVnd: 30000, totalVnd: 270000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 10000, loyaltyDiscountVnd: 0, totalVnd: 290000 }
    }
  }, 409));
  await flushMicrotasks();

  assert.equal(h.tabStorage.getItem('gaeru-pending-checkout:cust-a'), null, 'old request pending key reconciled');
  assert.equal(newForm.querySelector('[data-price-change-notice]').hidden, true, 'new form banner untouched');
  assert.match(h.root.querySelector('[data-checkout-discount]').textContent, /^0/, 'new form discount untouched by old 409');
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /300\.000/, 'new form total untouched by old 409');
  assert.equal(h.root.querySelector('#checkout-feedback').textContent, '', 'new form feedback untouched');
});

test('CHECKOUT-PRICE-02 T07: logout/login owner switch reconciles old owner key without touching new owner UI', async () => {
  const orderGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    session: { customer: { id: 'owner-a' } },
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t07' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/orders') { orderCount++; return orderGate.promise; }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const formA = h.root.querySelector('#checkout-form');
  fillCheckoutForm(formA);
  formA.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'owner A sent' });
  assert.ok(h.tabStorage.getItem('gaeru-pending-checkout:owner-a'), 'owner A pending key exists');

  // Switch account to owner-b
  h.session.customer = { id: 'owner-b' };
  h.tabStorage.setItem('gaeru-pending-checkout:owner-b', JSON.stringify({ key: 'keep-owner-b', at: Date.now() }));
  h.document.dispatchEvent(new h.domWindow.Event('gaeru:customer-updated'));
  await waitForCondition(() => h.root.querySelector('#checkout-form') && h.root.querySelector('#checkout-form') !== formA, { label: 'owner B rendered' });

  // Owner A's 409 PRICE_CHANGED resolves with non-zero voucherDiscountVnd (must NOT leak into Owner B's root DOM!)
  orderGate.resolve(jsonResponse({
    error: 'Owner A price changed',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { voucherDiscountVnd: 30000, totalVnd: 270000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 10000, loyaltyDiscountVnd: 0, totalVnd: 290000 }
    }
  }, 409));
  await flushMicrotasks();

  assert.equal(h.tabStorage.getItem('gaeru-pending-checkout:owner-a'), null, 'owner A pending key reconciled/cleared');
  assert.ok(h.tabStorage.getItem('gaeru-pending-checkout:owner-b'), 'owner B pending key untouched');
  assert.equal(h.root.querySelector('[data-price-change-notice]').hidden, true, 'owner B banner untouched');
  assert.match(h.root.querySelector('[data-checkout-discount]').textContent, /^0/, 'owner B discount untouched by owner A 409');
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /300\.000/, 'owner B total untouched by owner A 409');
  assert.equal(h.root.querySelector('#checkout-feedback').textContent, '', 'owner B feedback untouched');
});

test('CHECKOUT-PRICE-02 T08: bundle quote pending + customer types voucher after submit click MUST NOT POST without voucher', async () => {
  const bundleGate = deferred();
  const orderReqs = [];
  const shared = deviceStorage();
  shared.setItem('gaeru-store-cart-v2', JSON.stringify([
    { variantId: 'v1', quantity: 1 },
    { variantId: 'v2', quantity: 1 }
  ]));

  const h = createCheckoutHarness({
    search: '',
    session: { customer: null },
    sharedStorage: shared,
    fetchImpl: async (url, opts = {}) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t08' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/bundles/quote') return bundleGate.promise;
      if (url === '/api/customer/marketing/quote') {
        const { code } = JSON.parse(opts.body);
        return jsonResponse({ code, subtotalVnd: 500000, bundleDiscountVnd: 20000, discountVnd: 30000, message: 'OK' });
      }
      if (url === '/api/orders') {
        orderReqs.push(JSON.parse(opts.body));
        return jsonResponse({ order: { orderNumber: 'WH-T08', totalVnd: 450000 } }, 201);
      }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);
  const voucherInput = h.root.querySelector('#checkout-voucher-code');

  // Click submit while bundle quote is STILL pending and no voucher yet
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await flushMicrotasks();

  // While bundle quote is pending, customer types a voucher (reset + 650ms debounce)
  voucherInput.value = 'VNEW30';
  voucherInput.dispatchEvent(new h.domWindow.Event('input', { bubbles: true }));

  // Bundle quote resolves BEFORE the 650ms debounce fires
  bundleGate.resolve(jsonResponse({ bundleDiscountVnd: 20000 }));
  await flushMicrotasks();

  assert.equal(orderReqs.length, 0, 'MUST NOT auto-POST order without the voucher customer just typed');
  assert.equal(h.root.querySelector('[data-price-change-notice]').hidden, false, 'must prompt customer to review');
  assert.equal(form.querySelector('button[type="submit"]').disabled, false, 'submit button must be unlocked for review');
});

test('CHECKOUT-PRICE-02 T09: bundle quote pending + Xu/payment change OR bundle price change requires explicit review', async () => {
  // Part 1: user toggles paymentMethod while bundle quote is pending
  const bundleGate1 = deferred();
  const orderReqs1 = [];
  const shared1 = deviceStorage();
  shared1.setItem('gaeru-store-cart-v2', JSON.stringify([
    { variantId: 'v1', quantity: 1 },
    { variantId: 'v2', quantity: 1 }
  ]));

  const h1 = createCheckoutHarness({
    search: '',
    session: { customer: null },
    sharedStorage: shared1,
    fetchImpl: async (url, opts = {}) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t09a' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod', 'momo'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/bundles/quote') return bundleGate1.promise;
      if (url === '/api/orders') { orderReqs1.push(JSON.parse(opts.body)); return jsonResponse({ order: { orderNumber: 'NOPE' } }, 201); }
      return jsonResponse({});
    }
  });
  await h1.ctx.renderCheckout();
  const form1 = h1.root.querySelector('#checkout-form');
  fillCheckoutForm(form1, { paymentMethod: 'cod' });
  form1.dispatchEvent(new h1.domWindow.Event('submit', { cancelable: true }));
  await flushMicrotasks();
  form1.elements.paymentMethod.value = 'momo';
  form1.elements.paymentMethod.dispatchEvent(new h1.domWindow.Event('change', { bubbles: true }));
  bundleGate1.resolve(jsonResponse({ bundleDiscountVnd: 0 }));
  await flushMicrotasks();
  assert.equal(orderReqs1.length, 0, 'must not POST when paymentMethod changed during bundle quote');
  assert.equal(h1.root.querySelector('[data-price-change-notice]').hidden, false);

  // Part 2: bundle quote changes displayed total (500k -> 450k) AFTER click -> must pause for confirmation
  const bundleGate2 = deferred();
  const orderReqs2 = [];
  const shared2 = deviceStorage();
  shared2.setItem('gaeru-store-cart-v2', JSON.stringify([
    { variantId: 'v1', quantity: 1 },
    { variantId: 'v2', quantity: 1 }
  ]));
  const h2 = createCheckoutHarness({
    search: '',
    session: { customer: null },
    sharedStorage: shared2,
    fetchImpl: async (url, opts = {}) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t09b' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/bundles/quote') return bundleGate2.promise;
      if (url === '/api/orders') { orderReqs2.push(JSON.parse(opts.body)); return jsonResponse({ order: { orderNumber: 'WH-T09-OK', totalVnd: 450000 } }, 201); }
      return jsonResponse({});
    }
  });
  await h2.ctx.renderCheckout();
  const form2 = h2.root.querySelector('#checkout-form');
  fillCheckoutForm(form2);
  form2.dispatchEvent(new h2.domWindow.Event('submit', { cancelable: true }));
  await flushMicrotasks();
  bundleGate2.resolve(jsonResponse({ bundleDiscountVnd: 50000 }));
  await flushMicrotasks();
  assert.equal(orderReqs2.length, 0, 'must NOT auto-submit when bundle quote changed total after click');
  assert.match(h2.root.querySelector('[data-checkout-total]').textContent, /450\.000/);
  assert.equal(h2.root.querySelector('[data-price-change-notice]').hidden, false);

  // Explicit second click confirms 450k and succeeds!
  form2.dispatchEvent(new h2.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderReqs2.length === 1, { label: 'confirmed submit dispatched' });
  assert.equal(orderReqs2[0].expectedBundleDiscountVnd, 50000);
  assert.equal(orderReqs2[0].expectedTotalVnd, 450000);
});

test('CHECKOUT-PRICE-02 T10: bundle quote timeout or network failure fails cleanly for retry without unintended order', async () => {
  let quoteAttempts = 0;
  const orderReqs = [];
  const shared = deviceStorage();
  shared.setItem('gaeru-store-cart-v2', JSON.stringify([
    { variantId: 'v1', quantity: 1 },
    { variantId: 'v2', quantity: 1 }
  ]));

  const h = createCheckoutHarness({
    search: '',
    session: { customer: null },
    sharedStorage: shared,
    bundleQuoteTimeoutMs: 40,
    fetchImpl: async (url, opts = {}) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t10' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/bundles/quote') {
        quoteAttempts++;
        if (quoteAttempts === 1) {
          // Hang until aborted/timed out
          return new Promise(() => {});
        }
        return jsonResponse({ bundleDiscountVnd: 0 });
      }
      if (url === '/api/orders') {
        orderReqs.push(JSON.parse(opts.body));
        return jsonResponse({ order: { orderNumber: 'WH-T10-OK', totalVnd: 500000 } }, 201);
      }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);

  // First submit hits timeout on hanging bundle quote
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => form.querySelector('button[type="submit"]').disabled === false && h.root.querySelector('#checkout-feedback').textContent.length > 0, {
    timeoutMs: 1000,
    label: 'bundle quote timeout handled'
  });
  assert.equal(orderReqs.length, 0, 'MUST NOT create order when bundle quote timed out');
  assert.match(h.root.querySelector('#checkout-feedback').textContent, /thử lại/i);

  // Retry submit re-runs bundle quote, succeeds, and places order!
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderReqs.length === 1, { label: 'retry order dispatched' });
  assert.equal(quoteAttempts, 2, 'retry must re-request bundle quote');
  assert.equal(orderReqs[0].expectedTotalVnd, 500000);
});

test('CHECKOUT-PRICE-02 T11: stale bundle quote resolving after newer voucher quote MUST NOT overwrite combo discount', async () => {
  const oldBundleGate = deferred();
  const shared = deviceStorage();
  shared.setItem('gaeru-store-cart-v3:cust-a:snapshot', JSON.stringify({
    items: [
      { variantId: 'v1', quantity: 1 },
      { variantId: 'v2', quantity: 1 }
    ]
  }));

  const h = createCheckoutHarness({
    search: '',
    sharedStorage: shared,
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t11' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/bundles/quote') return oldBundleGate.promise;
      if (url === '/api/customer/marketing/quote') {
        return jsonResponse({ code: 'V11', subtotalVnd: 500000, bundleDiscountVnd: 50000, discountVnd: 40000, message: 'OK' });
      }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const voucherInput = h.root.querySelector('#checkout-voucher-code');
  voucherInput.value = 'V11';
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await waitForCondition(() => /410\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: '410k applied' });

  // Stale initial bundle quote arrives late with 10,000
  oldBundleGate.resolve(jsonResponse({ bundleDiscountVnd: 10000 }));
  await flushMicrotasks();

  assert.match(h.root.querySelector('[data-checkout-bundle-discount]').textContent, /50\.000/, 'stale bundle quote fenced');
  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /410\.000/, 'total remains 410k');
});

test('CHECKOUT-PRICE-02 T12: stale voucher quote resolving after authoritative 409 PRICE_CHANGED MUST be fenced', async () => {
  const quoteGates = [];
  const orderGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t12' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/customer/marketing/quote') {
        const g = deferred();
        quoteGates.push(g);
        return g.promise;
      }
      if (url === '/api/orders') { orderCount++; return orderGate.promise; }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);
  const voucherInput = h.root.querySelector('#checkout-voucher-code');

  // Apply V12 -> quote #1 resolves with 30k
  voucherInput.value = 'V12';
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await waitForCondition(() => quoteGates.length === 1, { label: 'quote 1 started' });
  quoteGates[0].resolve(jsonResponse({ code: 'V12', subtotalVnd: 300000, bundleDiscountVnd: 0, discountVnd: 30000, message: 'V12 −30k' }));
  await waitForCondition(() => /270\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: '270k' });

  // Trigger a second in-flight quote for the SAME code (re-click apply button) while submitting!
  h.root.querySelector('[data-voucher-apply]').dispatchEvent(new h.domWindow.Event('click', { bubbles: true }));
  await waitForCondition(() => quoteGates.length === 2, { label: 'stale quote 2 in-flight' });

  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'order sent' });

  // Authoritative 409 arrives -> updates UI to 10k / 290k and MUST fence stale quote #2!
  orderGate.resolve(jsonResponse({
    error: 'Ưu đãi thay đổi',
    code: 'PRICE_CHANGED',
    orderNotCreated: true,
    pricing: {
      previous: { voucherDiscountVnd: 30000, totalVnd: 270000 },
      current: { subtotalVnd: 300000, shippingFeeVnd: 0, bundleDiscountVnd: 0, voucherDiscountVnd: 10000, loyaltyDiscountVnd: 0, totalVnd: 290000 }
    }
  }, 409));
  await waitForCondition(() => /290\.000/.test(h.root.querySelector('[data-checkout-total]').textContent), { label: '290k updated' });

  // Now stale quote #2 resolves with old 30k!
  quoteGates[1].resolve(jsonResponse({ code: 'V12', subtotalVnd: 300000, bundleDiscountVnd: 0, discountVnd: 30000, message: 'Old −30k' }));
  await flushMicrotasks();

  assert.match(h.root.querySelector('[data-checkout-total]').textContent, /290\.000/, 'stale voucher quote MUST NOT overwrite 409 authoritative total');
  assert.match(h.root.querySelector('[data-checkout-discount]').textContent, /10\.000/, 'stale voucher quote MUST NOT overwrite 409 authoritative discount');
});

test('CHECKOUT-PRICE-02 T13: rapid double submit dispatches strictly one POST /api/orders', async () => {
  const orderGate = deferred();
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t13' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/orders') { orderCount++; return orderGate.promise; }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);

  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => orderCount === 1, { label: 'single order dispatched' });
  await flushMicrotasks();
  assert.equal(orderCount, 1, 'double/triple submit must dispatch strictly 1 POST');

  orderGate.resolve(jsonResponse({ order: { orderNumber: 'WH-T13', totalVnd: 300000 } }, 201));
  await waitForCondition(() => /WH-T13/.test(h.root.textContent), { label: 'order rendered' });
});

test('CHECKOUT-PRICE-02 T23: expired voucher entered in form MUST block submit rather than silently dropping voucher', async () => {
  let orderCount = 0;

  const h = createCheckoutHarness({
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t23' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/customer/marketing/quote') return jsonResponse({ error: 'Voucher đã hết hạn.' }, 409);
      if (url === '/api/orders') { orderCount++; return jsonResponse({ order: { orderNumber: 'UNEXPECTED' } }, 201); }
      return jsonResponse({});
    }
  });

  await h.ctx.renderCheckout();
  const form = h.root.querySelector('#checkout-form');
  fillCheckoutForm(form);
  const voucherInput = h.root.querySelector('#checkout-voucher-code');
  voucherInput.value = 'EXPIRED2026';
  voucherInput.dispatchEvent(new h.domWindow.Event('input', { bubbles: true }));

  form.dispatchEvent(new h.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => form.querySelector('button[type="submit"]').disabled === false && /Voucher chưa hợp lệ/.test(h.root.querySelector('#checkout-feedback').textContent), {
    label: 'expired voucher rejection'
  });
  assert.equal(orderCount, 0, 'expired voucher MUST NEVER be silently stripped to place order');
  assert.equal(voucherInput.value, 'EXPIRED2026');
});

// =============================================================================
// BACKEND + DB BEFORE/AFTER & IDEMPOTENCY MATRIX: T14–T22
// Supports both PGlite (default) and real native PostgreSQL 19 (via TEST_PG_URL)
// =============================================================================

test('CHECKOUT-PRICE-02 T14–T22: DB invariants, 409 cleanup, lost-response reconcile, concurrent idempotency & legacy client compat', { timeout: 60000 }, async (t) => {
  const { pool, isNativePg } = await createDbPool(t);

  const custId = (await pool.query(
    "INSERT INTO customers(email,full_name,active) VALUES('waveh-db@example.invalid','Khach DB',true) RETURNING id"
  )).rows[0].id;
  await pool.query(
    "INSERT INTO customer_loyalty(customer_id,points_balance,tier) VALUES($1,50000,'silver') ON CONFLICT(customer_id) DO UPDATE SET points_balance=50000",
    [custId]
  );

  const prodId = (await pool.query(
    "INSERT INTO products(name,slug,category,active) VALUES('Micro WaveH DB','micro-wave-h-db','audio',true) RETURNING id"
  )).rows[0].id;
  const var1 = (await pool.query(
    "INSERT INTO product_variants(product_id,name,sku,price_vnd,stock_quantity,active) VALUES($1,'USB-C','WHDB-V1',300000,10,true) RETURNING id",
    [prodId]
  )).rows[0].id;
  const var2 = (await pool.query(
    "INSERT INTO product_variants(product_id,name,sku,price_vnd,stock_quantity,active) VALUES($1,'Lightning','WHDB-V2',200000,10,true) RETURNING id",
    [prodId]
  )).rows[0].id;

  await pool.query(
    "INSERT INTO store_settings(setting_key,setting_value) VALUES('shipping_rates',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=$1",
    [JSON.stringify({ 'Toàn quốc': 0 })]
  );

  const voucherId = (await pool.query(
    `INSERT INTO marketing_vouchers(code,title,kind,amount,max_discount_vnd,min_spend_vnd,starts_at,ends_at,total_limit,per_customer_limit,public_claim,active)
     VALUES('WAVEH30','Giam 30k','fixed',30000,30000,100000,now()-interval '1 day',now()+interval '7 days',100,10,true,true) RETURNING id`
  )).rows[0].id;
  await pool.query("INSERT INTO customer_vouchers(customer_id,voucher_id,source) VALUES($1,$2,'saved')", [custId, voucherId]);

  const paymentChannels = {
    methods: ['cod', 'bank_transfer', 'momo'],
    bankTransfer: { bankName: 'MB Bank', accountNumber: '0987654321', accountHolder: 'GAERU', transferSyntax: 'GAERU {MA_DON}' },
    configs: {
      bank_transfer: { bankName: 'MB Bank', bankId: 'MB', accountNumber: '0987654321', accountHolder: 'GAERU', transferSyntax: 'GAERU {MA_DON}', qrTemplate: 'compact2' },
      momo: { partnerCode: 'MOMOGAERU', accessKey: 'MOMOACC01', secretKey: 'momo-super-secret-key-2026', environment: 'sandbox', enabled: true }
    }
  };

  let momoGatewayCalls = 0;
  const momoFetcher = async (url, opts = {}) => {
    if (String(url).includes('momo.vn')) {
      momoGatewayCalls++;
      const body = JSON.parse(opts.body || '{}');
      return new Response(JSON.stringify({
        resultCode: 0,
        partnerCode: body.partnerCode,
        requestId: body.requestId,
        orderId: body.orderId,
        amount: body.amount,
        payUrl: 'https://test-payment.momo.vn/pay?token=wh-' + body.orderId
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return fetch(url, opts);
  };
  const origFetch = global.fetch;

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.sessionID = 'sess-wave-h';
    req.session = { csrfToken: 'csrf-wh', customer: { id: custId } };
    req.paymentChannels = paymentChannels;
    next();
  });
  app.get('/api/csrf', (_req, res) => res.json({ csrfToken: 'csrf-wh' }));
  app.get('/api/settings/public', (_req, res) => res.json({
    ordersEnabled: true,
    paymentMethods: ['cod', 'bank_transfer', 'momo'],
    bankTransfer: paymentChannels.bankTransfer,
    shippingRates: { 'Toàn quốc': 0 }
  }));
  const marketing = createMarketing(pool);
  app.use('/api/customer/marketing', marketing.customer);
  app.use('/api', marketing.publicApi);
  app.use('/api', createStoreApi(pool, {
    ordersEnabled: true,
    getPaymentChannels: async () => paymentChannels,
    paymentFetcher: momoFetcher,
    config: {
      SESSION_SECRET: 'wave-h-test-secret-key-32-chars-minimum!',
      PUBLIC_BASE_URL: 'https://gaeru.com',
      paymentFetcher: momoFetcher
    }
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const snapshotDb = async () => ({
    orders: Number((await pool.query('SELECT count(*)::int AS c FROM orders')).rows[0].c),
    intents: Number((await pool.query('SELECT count(*)::int AS c FROM checkout_payment_intents')).rows[0].c),
    stock1: Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [var1])).rows[0].stock_quantity),
    stock2: Number((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [var2])).rows[0].stock_quantity),
    xu: Number((await pool.query('SELECT points_balance FROM customer_loyalty WHERE customer_id=$1', [custId])).rows[0].points_balance),
    redemptions: Number((await pool.query('SELECT count(*)::int AS c FROM voucher_redemptions WHERE released=false')).rows[0].c),
    inProgressKeys: Number((await pool.query("SELECT count(*)::int AS c FROM order_idempotency_keys WHERE status='in_progress'")).rows[0].c)
  });

  const issuedKeys = new Map();
  const postOrder = async (body, idemKey) => {
    if (/^[a-f0-9]{64}$/.test(idemKey || '')) {
      const issued = await origFetch(`${baseUrl}/api/orders/checkout-attempt/open`, {
        method: 'POST',
        headers: { 'X-CSRF-Token': 'csrf-wh', 'X-Checkout-Customer': custId, 'X-Idempotency-Key': idemKey }
      });
      assert.equal(issued.status, 200);
      issuedKeys.set(idemKey, (await issued.json()).key);
      idemKey = issuedKeys.get(idemKey);
    }
    const res = await origFetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'csrf-wh',
        ...(idemKey ? { 'X-Idempotency-Key': idemKey } : {})
      },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  const baseCustomer = {
    name: 'Khach DB',
    email: 'waveh-db@example.invalid',
    phone: '0901234567',
    address: '12 Le Loi, Hoan Kiem',
    city: 'Hà Nội',
    note: ''
  };

  const beforeAll = await snapshotDb();

  // T14 + T19: Voucher discount changed before POST -> 409, zero DB mutation, idempotency claim released
  await pool.query("UPDATE marketing_vouchers SET amount = 10000, max_discount_vnd = 10000 WHERE id = $1", [voucherId]);
  const keyT14 = crypto.randomBytes(32).toString('hex');
  const rT14 = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'momo',
    voucherCode: 'WAVEH30',
    loyaltyPointsToRedeem: 5000,
    expectedSubtotalVnd: 300000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 0,
    expectedVoucherDiscountVnd: 30000,
    expectedLoyaltyDiscountVnd: 5000,
    expectedTotalVnd: 265000,
    items: [{ variantId: var1, quantity: 1 }]
  }, keyT14);
  assert.equal(rT14.status, 409);
  assert.equal(rT14.body.code, 'PRICE_CHANGED');
  assert.equal(rT14.body.orderNotCreated, true);
  assert.equal(momoGatewayCalls, 0);
  assert.deepEqual(await snapshotDb(), beforeAll, 'T14/T19: 409 MUST leave DB completely unchanged and release claim');

  // T15: Combo discount changed before POST -> 409, no MoMo call, DB unchanged
  const rT15 = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'momo',
    expectedSubtotalVnd: 500000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 50000,
    expectedVoucherDiscountVnd: 0,
    expectedLoyaltyDiscountVnd: 0,
    expectedTotalVnd: 450000,
    items: [{ variantId: var1, quantity: 1 }, { variantId: var2, quantity: 1 }]
  }, crypto.randomBytes(32).toString('hex'));
  assert.equal(rT15.status, 409);
  assert.equal(rT15.body.code, 'PRICE_CHANGED');
  assert.equal(momoGatewayCalls, 0);
  assert.deepEqual(await snapshotDb(), beforeAll, 'T15: combo change 409 MUST leave DB untouched');

  // T16: Subtotal / shipping fee changed -> 409 PRICE_CHANGED + UI requires reload (not silent confirm)
  const rT16Sub = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'cod',
    expectedSubtotalVnd: 250000,
    expectedShippingFeeVnd: 0,
    expectedTotalVnd: 250000,
    items: [{ variantId: var1, quantity: 1 }]
  }, crypto.randomBytes(32).toString('hex'));
  assert.equal(rT16Sub.status, 409);
  assert.equal(rT16Sub.body.code, 'PRICE_CHANGED');
  assert.equal(rT16Sub.body.pricing.current.subtotalVnd, 300000);

  const rT16Ship = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'cod',
    expectedSubtotalVnd: 300000,
    expectedShippingFeeVnd: 25000,
    expectedTotalVnd: 325000,
    items: [{ variantId: var1, quantity: 1 }]
  }, crypto.randomBytes(32).toString('hex'));
  assert.equal(rT16Ship.status, 409);
  assert.equal(rT16Ship.body.code, 'PRICE_CHANGED');
  assert.equal(rT16Ship.body.pricing.current.shippingFeeVnd, 0);
  assert.deepEqual(await snapshotDb(), beforeAll, 'T16: subtotal/shipping 409 MUST leave DB untouched');

  // T17: COD unchanged price -> exactly 1 order, exact total, exact 1 stock/Xu/voucher mutation
  const keyT17 = crypto.randomBytes(32).toString('hex');
  const rT17 = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'cod',
    voucherCode: 'WAVEH30',
    loyaltyPointsToRedeem: 5000,
    expectedSubtotalVnd: 300000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 0,
    expectedVoucherDiscountVnd: 10000,
    expectedLoyaltyDiscountVnd: 5000,
    expectedTotalVnd: 285000,
    items: [{ variantId: var1, quantity: 1 }]
  }, keyT17);
  assert.equal(rT17.status, 201);
  assert.equal(Number(rT17.body.order.totalVnd), 285000);
  const afterT17 = await snapshotDb();
  assert.equal(afterT17.orders, 1);
  assert.equal(afterT17.stock1, 9);
  assert.equal(afterT17.xu, 45000);
  assert.equal(afterT17.redemptions, 1);

  // T20: Lost response after COMMIT -> checkout-attempt reconciliation returns completed order; replay creates NO 2nd order
  const attemptRes = await origFetch(`${baseUrl}/api/orders/checkout-attempt`, {
    headers: { 'X-Idempotency-Key': issuedKeys.get(keyT17) }
  });
  const attemptBody = await attemptRes.json();
  assert.equal(attemptRes.status, 200);
  assert.equal(attemptBody.status, 'completed');
  assert.equal(attemptBody.order.orderNumber, rT17.body.order.orderNumber);

  const replayT20 = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'cod',
    voucherCode: 'WAVEH30',
    loyaltyPointsToRedeem: 5000,
    expectedSubtotalVnd: 300000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 0,
    expectedVoucherDiscountVnd: 10000,
    expectedLoyaltyDiscountVnd: 5000,
    expectedTotalVnd: 285000,
    items: [{ variantId: var1, quantity: 1 }]
  }, keyT17);
  assert.equal(replayT20.status, 201);
  assert.equal(replayT20.body.order.orderNumber, rT17.body.order.orderNumber);
  assert.deepEqual(await snapshotDb(), afterT17, 'T20: replay MUST NOT mutate stock/Xu/voucher a second time');

  // T18: Fake MoMo unchanged price -> gateway + hold exact 1 time
  const keyT18 = crypto.randomBytes(32).toString('hex');
  const rT18 = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'momo',
    loyaltyPointsToRedeem: 5000,
    expectedSubtotalVnd: 300000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 0,
    expectedVoucherDiscountVnd: 0,
    expectedLoyaltyDiscountVnd: 5000,
    expectedTotalVnd: 295000,
    items: [{ variantId: var1, quantity: 1 }]
  }, keyT18);
  assert.equal(rT18.status, 201);
  assert.equal(momoGatewayCalls, 1, 'T18: MoMo gateway called strictly once');
  const afterT18 = await snapshotDb();
  assert.equal(afterT18.intents, 1);
  assert.equal(afterT18.stock1, 8);
  assert.equal(afterT18.xu, 40000);

  // T21: Two tabs concurrently sending the SAME idempotency key -> deduped cleanly, strictly 1 order created!
  const keyT21 = crypto.randomBytes(32).toString('hex');
  const payloadT21 = {
    customer: baseCustomer,
    paymentMethod: 'cod',
    expectedSubtotalVnd: 200000,
    expectedShippingFeeVnd: 0,
    expectedBundleDiscountVnd: 0,
    expectedVoucherDiscountVnd: 0,
    expectedLoyaltyDiscountVnd: 0,
    expectedTotalVnd: 200000,
    items: [{ variantId: var2, quantity: 1 }]
  };
  const [resTab1, resTab2] = await Promise.all([
    postOrder(payloadT21, keyT21),
    postOrder(payloadT21, keyT21)
  ]);
  const statusesT21 = [resTab1.status, resTab2.status].sort((a, b) => a - b);
  assert.ok(
    statusesT21.includes(201) && statusesT21.every((s) => [200, 201, 409].includes(s)),
    `T21 concurrent same-key expected 201 + (200|201|409), got ${JSON.stringify(statusesT21)} (nativePg=${isNativePg})`
  );
  const afterT21 = await snapshotDb();
  assert.equal(afterT21.orders, afterT18.orders + 1, 'T21: strictly +1 order created despite concurrent same-key tabs');
  assert.equal(afterT21.stock2, 9, 'T21: stock2 decremented strictly once');

  // T16 browser UI check: subtotal/shipping change shows reload notice & keeps button label (no silent confirm)
  const hT16 = createCheckoutHarness({
    productsData: [{
      id: 'prod-1',
      name: 'Micro WaveH',
      active: true,
      variants: [{ id: 'v1', name: 'USB-C', sku: 'WH-V1', active: true, stockQuantity: 10, priceVnd: 250000 }]
    }],
    fetchImpl: async (url) => {
      if (url === '/api/csrf') return jsonResponse({ csrfToken: 'csrf-t16' });
      if (url === '/api/settings/public') return jsonResponse({ ordersEnabled: true, paymentMethods: ['cod'], shippingRates: { 'Toàn quốc': 0 } });
      if (url === '/api/customer/loyalty') return jsonResponse({ loyalty: { pointsBalance: 0 } });
      if (url === '/api/orders') return jsonResponse(rT16Sub.body, 409);
      return jsonResponse({});
    }
  });
  await hT16.ctx.renderCheckout();
  const formT16 = hT16.root.querySelector('#checkout-form');
  fillCheckoutForm(formT16);
  formT16.dispatchEvent(new hT16.domWindow.Event('submit', { cancelable: true }));
  await waitForCondition(() => hT16.root.querySelector('[data-price-change-notice]').hidden === false, { label: 'T16 reload notice' });
  assert.match(hT16.root.querySelector('[data-price-change-notice]').textContent, /tải lại trang/i);
  assert.equal(formT16.querySelector('button[type="submit"]').textContent, 'Đặt hàng');

  // T22: Legacy client omitting expected discount/total fields -> backward-compatible 201
  const rT22 = await postOrder({
    customer: baseCustomer,
    paymentMethod: 'cod',
    voucherCode: 'WAVEH30',
    items: [{ variantId: var2, quantity: 1 }]
  }, crypto.randomBytes(32).toString('hex'));
  assert.equal(rT22.status, 201, 'T22: legacy client without expected fields remains compatible');
  assert.equal(Number(rT22.body.order.totalVnd), 190000);
});
