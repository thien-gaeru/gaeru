'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { once } = require('node:events');
const { parseHTML } = require('linkedom');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase } = require('../src/migrate');
const { prepareCustomer } = require('../src/checkout-account');
const { createTrackingApi } = require('../src/tracking-api');

function mountTracking(fetch, hash = '') {
  const { window, document } = parseHTML(fs.readFileSync(require.resolve('../tracking.html'), 'utf8'));
  const focused = [];
  Object.defineProperty(window.HTMLElement.prototype, 'elements', {
    configurable: true,
    get() { return Object.fromEntries([...this.querySelectorAll('[name]')].map((input) => [input.name, input])); }
  });
  window.HTMLElement.prototype.focus = function () { focused.push(this); };
  window.location = { search: '', hash };
  vm.runInNewContext(fs.readFileSync(require.resolve('../tracking.js'), 'utf8'), { window, document, URLSearchParams, fetch, console });
  return { window, document, focused };
}

function rmaResponse() {
  return {
    ok: true,
    json: async () => ({
      rma: {
        rmaNumber: 'RMA-261206-AB12', status: 'resolved', reason: 'Đã tiếp nhận',
        inbound: { carrier: '', trackingNumber: '', warehouseAddress: { facility: 'GAERU', address: 'Kho kiểm thử', contactPhone: '0900000000' } },
        outbound: {}
      }
    })
  };
}

test('after-sales entry explains new requests, account setup, assisted guests and existing RMA without issuing a request', () => {
  const calls = [];
  const { document, focused } = mountTracking((url) => { calls.push(url); }, '#rma-section');
  const portal = document.querySelector('[data-rma-portal]');
  assert.ok(portal);
  const newRequest = portal.querySelector('[data-rma-new-request]');
  assert.ok(newRequest.querySelector('a[href="/tai-khoan#orders"]'));
  assert.ok(newRequest.querySelector('a[href="/tai-khoan#password-reset"]'));
  assert.ok(newRequest.querySelector('a[href="tel:0829191080"]'));
  assert.ok(newRequest.querySelector('a[href="mailto:business@gaeru.com"]'));
  assert.match(newRequest.textContent, /chưa cần mã hồ sơ RMA/);
  assert.match(newRequest.textContent, /email đặt hàng/);
  assert.match(portal.querySelector('#rma-lookup-help').textContent, /Mã RMA khác mã đơn hàng/);
  assert.equal(portal.querySelectorAll('form').length, 1);
  assert.equal(portal.querySelector('form').getAttribute('method'), 'post');
  assert.equal(focused[0], portal.querySelector('#rma-heading'));
  assert.deepEqual(calls, []);
  assert.match(document.querySelector('#orderNumber').getAttribute('placeholder'), /GR-\d{8}-[A-F0-9]{10}/);
  assert.equal(document.querySelector('#orderNumber').getAttribute('aria-describedby'), 'order-number-help');

  for (const name of ['care.html', 'delivery-returns.html']) {
    const policy = parseHTML(fs.readFileSync(require.resolve('../' + name), 'utf8')).document;
    const link = policy.querySelector('a[href="/tra-cuu-don-hang#rma-section"]');
    assert.match(link.textContent, /[Tt]ra cứu đơn & yêu cầu đổi trả/);
  }
});

test('RMA lookup blocks duplicate submits, hides the key after success and keeps it out of URLs and stored markup', async () => {
  const calls = [];
  let resolveResponse;
  const response = new Promise((resolve) => { resolveResponse = resolve; });
  const { document, focused } = mountTracking((url, options) => { calls.push({ url, options }); return response; });
  const form = document.querySelector('[data-rma-lookup]');
  const token = form.elements.token;
  form.elements.rma.value = 'rma-261206-ab12';
  token.value = 'private-rma-capability';
  const toggle = form.querySelector('[data-rma-toggle-token]');
  toggle.click();
  assert.equal(token.type, 'text');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  const first = form.onsubmit({ preventDefault() {}, currentTarget: form });
  const duplicate = form.onsubmit({ preventDefault() {}, currentTarget: form });
  assert.equal(calls.length, 1);
  assert.equal(form.getAttribute('aria-busy'), 'true');
  resolveResponse(rmaResponse());
  await Promise.all([first, duplicate]);
  assert.equal(calls[0].url, '/api/rma/RMA-261206-AB12');
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.headers['X-RMA-Token'], 'private-rma-capability');
  assert.equal(token.value, '');
  assert.equal(token.type, 'password');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(form.hasAttribute('aria-busy'), false);
  assert.equal(form.querySelector('button[type="submit"]').disabled, false);
  assert.equal(focused.at(-1), document.querySelector('[data-rma-status]'));
  assert.equal(document.documentElement.outerHTML.includes('private-rma-capability'), false);
});

test('RMA lookup error remains retryable and moves focus to a readable status without rendering server markup', async () => {
  const { document, focused } = mountTracking(async () => ({ ok: false, json: async () => ({ error: '<img src=x onerror=alert(1)> Không tìm thấy hồ sơ.' }) }));
  const form = document.querySelector('[data-rma-lookup]');
  form.elements.rma.value = 'RMA-261206-AB12';
  form.elements.token.value = 'incorrect-key';
  await form.onsubmit({ preventDefault() {}, currentTarget: form });
  assert.match(document.querySelector('[data-rma-status]').textContent, /Không tìm thấy hồ sơ/);
  assert.equal(document.querySelectorAll('[onerror]').length, 0);
  assert.equal(form.querySelector('button[type="submit"]').disabled, false);
  assert.equal(form.hasAttribute('aria-busy'), false);
  assert.equal(focused.at(-1), document.querySelector('[data-rma-status]'));
});

test('HTTP: an order linked by guest checkout cannot create an anonymous return even with the correct challenge', async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const pool = {
    query(sql, values) { return !values && sql.includes(';') ? db.exec(sql).then((results) => results.at(-1)) : db.query(sql, values); },
    async connect() { return {query: pool.query, release() {}}; }
  };
  await migrateDatabase(pool);
  const customer = { name: 'Khách kiểm thử', email: 'after-sales-guest@example.test', phone: '0900000123', address: 'Địa chỉ kiểm thử', city: 'Hà Nội' };
  const prepared = await prepareCustomer(pool, customer, null);
  assert.equal(prepared.created, true);
  assert.equal((await pool.query('SELECT checkout_pending FROM customers WHERE id=$1', [prepared.customerId])).rows[0].checkout_pending, true);
  await pool.query(`INSERT INTO orders(order_number,customer_id,customer_name,email,phone,address,city,payment_method,payment_status,status,subtotal_vnd,total_vnd)
    VALUES('GR-20261206-ABCDEF0123',$1,$2,$3,$4,$5,$6,'cod','paid','completed',100000,100000)`,
  [prepared.customerId, customer.name, customer.email, customer.phone, customer.address, customer.city]);
  const app = express();
  app.use(express.json());
  app.use('/api', createTrackingApi(pool));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/tracking/return-request`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderNumber: 'GR-20261206-ABCDEF0123', challenge: customer.phone, reason: 'Sản phẩm giao sai cần đổi trả', reasonCategory: 'wrong_item' })
  });
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /đăng nhập đúng tài khoản/);
  assert.equal(Number((await pool.query('SELECT count(*) AS count FROM order_after_sales')).rows[0].count), 0);
});
