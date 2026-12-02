'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { parseHTML } = require('linkedom');

const { migrateDatabase } = require('../src/migrate');
const { createStoreApi } = require('../src/store-api');
const { adminSessionPolicy, stampAdminSession, ADMIN_IDLE_MS } = require('../src/admin-session-policy');
const { publishChatEvent, defaultHub } = require('../src/realtime-sse');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const nativeFetch = globalThis.fetch;

test('1. GAERUNotify password prompt isolates input inside a <form> with hidden username anchor (prevents #customer-search autofill wipe)', async (t) => {
  const { document, window } = parseHTML(read('admin/index.html'));
  const origAdd = window.EventTarget.prototype.addEventListener;
  const origRem = window.EventTarget.prototype.removeEventListener;
  const origClick = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'onclick');
  const origSubmit = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'onsubmit');
  t.after(() => {
    globalThis.fetch = nativeFetch;
    window.EventTarget.prototype.addEventListener = origAdd;
    window.EventTarget.prototype.removeEventListener = origRem;
    if (origClick) Object.defineProperty(window.HTMLElement.prototype, 'onclick', origClick);
    if (origSubmit) Object.defineProperty(window.HTMLElement.prototype, 'onsubmit', origSubmit);
  });
  const customerSearch = document.getElementById('customer-search');
  const orderSearch = document.getElementById('order-search');
  const productSearch = document.getElementById('product-search');

  assert.equal(customerSearch.getAttribute('autocomplete'), 'off');
  assert.equal(orderSearch.getAttribute('autocomplete'), 'off');
  assert.equal(productSearch.getAttribute('autocomplete'), 'off');
  assert.equal(customerSearch.closest('form'), null, '#customer-search is unowned');

  const sandbox = {
    window,
    document,
    EventTarget: window.EventTarget,
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    URL,
    Request,
    Promise,
    location: { href: 'https://gaeru.com/gaeru_ceo#customers', origin: 'https://gaeru.com', pathname: '/gaeru_ceo' },
    queueMicrotask,
    setTimeout,
    clearTimeout,
    fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    console: { error() {} }
  };
  window.fetch = sandbox.fetch;
  vm.runInNewContext(read('action-feedback.js'), sandbox);

  const promptPromise = window.GAERUNotify.prompt(
    'Nhập mật khẩu quản trị viên để xác thực.',
    '',
    { danger: true, isPassword: true, usernameHint: 'ceo@gaeru.com', keepBackgroundVisible: true }
  );

  const backdrop = document.querySelector('.gaeru-modal-backdrop');
  assert.ok(backdrop, 'Modal backdrop rendered');
  const modalForm = backdrop.querySelector('form.gaeru-modal-card');
  assert.ok(modalForm, 'Modal card is an isolated <form> so browser FormCache never pairs it with #customer-search');

  const pwdInput = modalForm.querySelector('.gaeru-modal-input[type="password"]');
  const userAnchor = modalForm.querySelector('input[autocomplete="username"]');
  assert.ok(pwdInput, 'Password input rendered inside modal form');
  assert.ok(userAnchor, 'Hidden username anchor rendered inside modal form');
  assert.equal(userAnchor.getAttribute('value'), 'ceo@gaeru.com');
  assert.equal(pwdInput.closest('form'), modalForm, 'Password input belongs strictly to modal <form>');

  const cancelBtn = modalForm.querySelector('.gaeru-modal-btn-cancel');
  cancelBtn.onclick();
  const res = await promptPromise;
  assert.equal(res, null);
});

test('2. Cancelling GAERUNotify modal never emits spurious toast from background status updates and keeps button unspun while reading modal', async (t) => {
  const { document, window } = parseHTML('<!doctype html><html><body><p id="bg-status" role="status">Ban đầu</p><button id="act-btn" type="button">Xóa vĩnh viễn</button></body></html>');
  const origAdd = window.EventTarget.prototype.addEventListener;
  const origRem = window.EventTarget.prototype.removeEventListener;
  const origClick = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'onclick');
  const origSubmit = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'onsubmit');
  t.after(() => {
    globalThis.fetch = nativeFetch;
    window.EventTarget.prototype.addEventListener = origAdd;
    window.EventTarget.prototype.removeEventListener = origRem;
    if (origClick) Object.defineProperty(window.HTMLElement.prototype, 'onclick', origClick);
    if (origSubmit) Object.defineProperty(window.HTMLElement.prototype, 'onsubmit', origSubmit);
  });
  const bgStatus = document.getElementById('bg-status');
  const actBtn = document.getElementById('act-btn');

  const sandbox = {
    window,
    document,
    EventTarget: window.EventTarget,
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    URL,
    Request,
    Promise,
    location: { href: 'https://gaeru.com/gaeru_ceo', origin: 'https://gaeru.com', pathname: '/gaeru_ceo' },
    queueMicrotask,
    setTimeout,
    clearTimeout,
    fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    console: { error() {} }
  };
  window.fetch = sandbox.fetch;
  vm.runInNewContext(read('action-feedback.js'), sandbox);

  let modalDone = false;
  actBtn.addEventListener('click', async () => {
    const ok = await window.GAERUNotify.confirm('Xác nhận xóa?');
    modalDone = ok;
  });

  actBtn.dispatchEvent(new window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(actBtn.classList.contains('gaeru-action-busy'), false, 'Button must NOT show busy spinner while waiting on modal confirmation');

  // Simulate background poll updating a [role="status"] element while modal is open
  bgStatus.textContent = 'Đã đo lưu lượng · 12 lượt xem hôm nay';

  // User clicks Cancel
  const cancelBtn = document.querySelector('.gaeru-modal-btn-cancel');
  assert.ok(cancelBtn);
  cancelBtn.onclick();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(modalDone, false);
  const notices = document.querySelectorAll('.gaeru-action-notice');
  assert.equal(notices.length, 0, 'Cancelling modal must never emit spurious toast from background status updates');
});

test('3. Order permanent delete dialog isolates form & permanentDeletionProof falls back to backup code on SMTP 503', async () => {
  const adminJs = read('admin/admin.js');
  const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
  window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };

  const prompts = [];
  const context = {
    document,
    window: {
      ...window,
      GAERUNotify: {
        async prompt(msg, _def, opts) {
          prompts.push({ msg, opts });
          return 'BACKUP-9988';
        }
      }
    },
    state: { session: { username: 'owner@gaeru.com' } },
    formatPrice: (n) => `${n} ₫`,
    escapeHtml: (s) => String(s ?? ''),
    Boolean,
    Error,
    async request(url) {
      if (url.endsWith('/settings')) return { method: 'email' };
      if (url.endsWith('/authorize')) {
        throw Object.assign(new Error('Không thể gửi email xác thực lúc này.'), { status: 503, code: 'SMTP_UNAVAILABLE' });
      }
      return {};
    }
  };
  vm.createContext(context);
  const start = adminJs.indexOf('function confirmOrderPermanentDeletion(');
  const end = adminJs.indexOf('async function handleOrderPermanentDeleteUI(', start);
  vm.runInContext(adminJs.slice(start, end) + '\nthis.confirmOrder = confirmOrderPermanentDeletion; this.proof = permanentDeletionProof;', context);

  const p = context.confirmOrder({ id: 'o1', orderNumber: 'GR-20261202-AAA', totalVnd: 100000 });
  const dialog = document.querySelector('dialog.enterprise-confirm-dialog');
  const innerForm = dialog.querySelector('form');
  assert.ok(innerForm, 'Order delete dialog wraps fields in isolated <form>');
  assert.ok(innerForm.querySelector('input[autocomplete="username"]'), 'Order delete dialog has hidden username anchor');
  dialog.querySelector('[data-order-delete-cancel]').onclick();
  assert.equal(await p, false);

  // Verify SMTP 503 still allows backup recovery code entry without challengeId
  const proofRes = JSON.parse(JSON.stringify(await context.proof('owner-secret')));
  assert.deepEqual(proofRes, { password: 'owner-secret', factorCode: 'BACKUP-9988' });
  assert.match(prompts[0].msg, /mã khôi phục dự phòng/i);
});

test('4. Admin customer filter SQL partitions active, warning (<12h & >12h unswept), locked, and trash with zero overlap or orphans', async (t) => {
  const db = await PGlite.create();
  const pool = {
    async query(sql, values) {
      return !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : db.query(sql, values);
    },
    async connect() {
      return { query: pool.query, release() {} };
    }
  };
  t.after(() => db.close());
  await migrateDatabase(pool);

  // Seed 5 distinct lifecycle states:
  // 1) Normal active verified customer (plus Google OAuth with stale reg_email_failed_at -> must still be active, not warning!)
  await pool.query(`
    INSERT INTO customers (email, full_name, phone, active, email_verified_at, google_id, reg_email_failed_at)
    VALUES ('active-google@gaeru.com', 'Active Google', '0901111222', true, now(), 'google-sub-1', now() - interval '2 hours')
  `);
  // 2) Active customer in <12h phone warning
  await pool.query(`
    INSERT INTO customers (email, full_name, phone, active, phone_invalid_at)
    VALUES ('warn-fresh@gaeru.com', 'Fresh Warning', '000111', true, now() - interval '3 hours')
  `);
  // 3) Active customer whose 12h warning expired (>12h) but startRetentionWorker hasn't swept yet
  await pool.query(`
    INSERT INTO customers (email, full_name, phone, active, phone_invalid_at)
    VALUES ('warn-expired-unswept@gaeru.com', 'Expired Unswept Warning', '000222', true, now() - interval '14 hours')
  `);
  // 4) Locked spam customer
  await pool.query(`
    INSERT INTO customers (email, full_name, phone, active, lock_reason, locked_at)
    VALUES ('locked@gaeru.com', 'Locked User', '0903333444', false, 'spam_email', now())
  `);
  // 5) Soft-deleted (trash) customer
  await pool.query(`
    INSERT INTO customers (email, full_name, phone, active, deleted_at, deletion_recoverable)
    VALUES ('trash@gaeru.com', 'Trash User', '0905555666', false, now(), true)
  `);

  const app = express();
  app.use((req, _res, next) => {
    req.admin = { username: 'ceo', role: 'owner', source: 'bootstrap', permissions: ['customers.read'] };
    req.session = { admin: req.admin };
    next();
  });
  app.use('/api', createStoreApi(pool, { ordersEnabled: true, requireAdmin: (_req, _res, next) => next(), config: {} }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const getStatus = async (st) => {
    const res = await fetch(`${base}/api/gaeru_ceo/customers?status=${st}`);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  };
  const allRes = await getStatus('all');
  const activeRes = await getStatus('active');
  const warnRes = await getStatus('warning');
  const lockedRes = await getStatus('locked');
  const trashRes = await getStatus('trash');

  const sc = allRes.statusCounts;
  assert.equal(sc.all, 5, 'statusCounts.all=' + JSON.stringify(allRes));
  assert.equal(sc.active, 1, 'Active must NOT double-count warning accounts and must include Google OAuth account');
  assert.equal(sc.warning, 2, 'Warning must include both <12h and >12h unswept active warning accounts');
  assert.equal(sc.locked, 1);
  assert.equal(sc.trash, 1);
  assert.equal(sc.active + sc.warning + sc.locked + sc.trash, sc.all, 'Status counts must partition all customers cleanly');

  assert.equal(activeRes.customers.length, 1);
  assert.equal(activeRes.customers[0].email, 'active-google@gaeru.com');
  assert.equal(warnRes.customers.length, 2);
  assert.ok(warnRes.customers.every((c) => c.phoneWarning === true), 'Both fresh and >12h unswept accounts show phoneWarning');
  assert.equal(lockedRes.customers.length, 1);
  assert.ok(lockedRes.customers.every((c) => !c.active));
  assert.equal(trashRes.customers.length, 1);
});

test('5. Realtime SSE debounce accumulates burst events (order:new + notification:refresh), preserves rapid chat messages, silences chat:update false toast, and keeps passive GETs from prolonging idle sessions', async () => {
  // 5a. publishChatEvent('chat:update') must NOT emit fake chat:message on admin channel
  const adminBroadcasts = [];
  const unsub = defaultHub.subscribe('admin', (evt) => adminBroadcasts.push(evt));
  try {
    publishChatEvent('thread-status-1', 'chat:update', { status: 'closed' });
    assert.equal(adminBroadcasts.length, 1);
    assert.equal(adminBroadcasts[0].event, 'chat:update');
    assert.equal(adminBroadcasts[0].data.type, 'chat:update');

    adminBroadcasts.length = 0;
    publishChatEvent('thread-msg-1', 'chat:message', { sender: 'customer', messageId: 'm-1' });
    assert.deepEqual(adminBroadcasts.map((e) => e.event), ['chat:message', 'shopping_chat:message']);
  } finally {
    unsub();
  }

  // 5b. adminSessionPolicy treats system-health and X-GAERU-Passive: 1 GETs as passive
  const session = { admin: { source: 'bootstrap' } };
  const initialSeen = Date.now() - 60000;
  stampAdminSession(session, initialSeen);

  for (const req of [
    { session, path: '/api/gaeru_ceo/system-health', method: 'GET', get: () => null },
    { session, path: '/api/gaeru_ceo/inventory', method: 'GET', get: (h) => (h.toLowerCase() === 'x-gaeru-passive' ? '1' : null) },
    { session, path: '/api/gaeru_ceo/products', method: 'GET', get: (h) => (h.toLowerCase() === 'x-gaeru-passive' ? '1' : null) }
  ]) {
    adminSessionPolicy(req, {}, () => {});
    assert.equal(session.adminLastSeenAt, initialSeen, `${req.path} passive refresh must not reset adminLastSeenAt`);
  }

  // POST with X-GAERU-Passive: 1 must NEVER be treated as passive
  adminSessionPolicy({
    session,
    path: '/api/gaeru_ceo/products',
    method: 'POST',
    get: () => '1'
  }, {}, () => {});
  assert.ok(session.adminLastSeenAt > initialSeen, 'Mutating POST must still count as active');

  // Expired session still expires on passive GET
  const staleSession = {
    admin: { source: 'bootstrap' },
    adminAuthenticatedAt: Date.now() - ADMIN_IDLE_MS - 5000,
    adminLastSeenAt: Date.now() - ADMIN_IDLE_MS - 1000
  };
  adminSessionPolicy({ session: staleSession, path: '/api/gaeru_ceo/system-health', method: 'GET', get: () => '1' }, {}, () => {});
  assert.equal(staleSession.admin, undefined);

  // 5c. handleRealtimeEvent burst debounce preserves order:new when followed immediately by notification:refresh
  const adminJs = read('admin/admin.js');
  const rtStart = adminJs.indexOf('// --- GAERU Admin Realtime & 100% Popup Notification System ---');
  const rtEnd = adminJs.indexOf('function scheduleRealtimeReconnect(', rtStart);

  let ordersReloaded = 0;
  let chatToasts = 0;
  let passiveDuringOrdersReload = false;
  let syncFlag = false;

  const rtContext = {
    state: { session: { username: 'ceo' }, orderPage: 1, orders: [] },
    labels: { pending: 'Chờ xác nhận' },
    Date,
    Set,
    Map,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: {
      getElementById: () => null,
      dispatchEvent: () => {},
      querySelector: (sel) => (sel === '[data-view].is-active' ? { dataset: { view: 'orders' } } : null)
    },
    window: {
      GAERUNotify: {
        toast(msg) {
          if (msg.includes('Chat ngay')) chatToasts++;
        }
      },
      GAERUNotifications: { load: async () => {} }
    },
    callPassively(fn) {
      syncFlag = true;
      try { return fn(); }
      finally { syncFlag = false; }
    },
    loadSummary: async () => {},
    loadSystemHealth: async () => {},
    loadOrders: async () => {
      ordersReloaded++;
      passiveDuringOrdersReload = syncFlag;
    },
    loadProducts: async () => {},
    loadCustomers: async () => {},
    loadLoyaltyPolicy: async () => {},
    renderOrders: () => {},
    setTimeout,
    clearTimeout
  };
  vm.createContext(rtContext);
  vm.runInContext(adminJs.slice(rtStart, rtEnd) + '\nthis.emitRt = handleRealtimeEvent;', rtContext);

  // Simulate real backend checkout burst: order:new followed 1ms later by notification:refresh
  rtContext.emitRt('order:new', { orderNumber: 'GR-BURST-01', totalVnd: 350000 });
  rtContext.emitRt('notification:refresh', {});

  // Simulate two distinct rapid customer chat messages in the same thread + duplicate shopping_chat:message echo
  rtContext.emitRt('chat:message', { threadId: 'th-1', messageId: 'msg-1', sender: 'customer' });
  rtContext.emitRt('shopping_chat:message', { threadId: 'th-1', messageId: 'msg-1', sender: 'customer' });
  rtContext.emitRt('chat:message', { threadId: 'th-1', messageId: 'msg-2', sender: 'customer' });

  assert.equal(chatToasts, 2, 'Two distinct rapid chat messages must both surface while shopping_chat:message duplicate is suppressed');

  await new Promise((r) => setTimeout(r, 320));
  assert.equal(ordersReloaded, 1, 'order:new must NOT be overwritten by trailing notification:refresh inside 250ms debounce window');
  assert.equal(passiveDuringOrdersReload, true, 'Realtime refresh must execute inside callPassively');
});
