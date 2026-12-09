const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { randomUUID, webcrypto } = crypto;
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase } = require('../src/migrate');
const { withTransaction } = require('../src/db');
const { createStoreApi } = require('../src/store-api');
const { createShippingManagementApi, handleCarrierWebhook, processNextCarrierWebhookInboxBatch } = require('../src/shipping-management');
const { seal } = require('../src/totp');

async function createTestPool(t) {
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
  return pool;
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

function createCheckoutBrowserHarness({ baseUrl, session = { customer: null }, sharedStorage, tabStorage, fetchInterceptor, search = '?variant=fixture', watchSpy }) {
  const { parseHTML } = require('linkedom');
  const { document, window: domWindow } = parseHTML('<html><head></head><body><main><section id="checkout-content"></section></main></body></html>');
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
  const watchedTransfers = [];
  const redirects = [];
  const windowObj = {
    GAERUCustomerSession: { ...session, async refresh() {} },
    addEventListener() {},
    GAERUCheckout: {
      ...checkoutFlow,
      hydrateContact() {},
      bindRecoveryConsent() {},
      watchBankTransfer(node, orderNumber, token, request, onPaid) {
        watchedTransfers.push({ orderNumber, token });
        watchSpy?.({ orderNumber, token, node, request, onPaid });
      }
    }
  };
  const fetcher = async (url, opts = {}) => {
    if (fetchInterceptor) {
      const intercepted = await fetchInterceptor(url, opts, () => fetch(baseUrl + url, opts));
      if (intercepted !== undefined) return intercepted;
    }
    return fetch(baseUrl + url, opts);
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
    CustomEvent: domWindow.CustomEvent,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    fetch: fetcher
  });
  vm.runInContext(commerce.replace(/bindGlobalControls\(\);\s*initializeStore\(\);\s*$/, ''), ctx);
  return { ctx, root, document, domWindow, watchedTransfers, redirects };
}

test('CHECKOUT-DUP-01: uncertain order attempt blocks duplicate order on edited retry, recovers full VietQR card + live watch, and allows definite rejections & independent orders', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const prodId = (await pool.query(
    "INSERT INTO products(name,slug,category,active) VALUES ('Micro K9 WaveE','k9-wave-e','audio',true) RETURNING id"
  )).rows[0].id;
  const variantId = (await pool.query(
    "INSERT INTO product_variants(product_id,name,sku,price_vnd,stock_quantity,active) VALUES ($1,'USB-C','K9-WE',350000,20,true) RETURNING id",
    [prodId]
  )).rows[0].id;
  await pool.query(
    "INSERT INTO store_settings(setting_key,setting_value) VALUES('shipping_rates',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=$1",
    [JSON.stringify({ 'Toàn quốc': 25000 })]
  );

  const bankConfig = {
    bankName: 'MB Bank',
    bankId: 'MB',
    accountNumber: '0987654321',
    accountHolder: 'GAERU STORE',
    transferSyntax: 'GAERU {MA_DON}',
    qrTemplate: 'compact2'
  };
  const paymentChannels = {
    methods: ['cod', 'bank_transfer'],
    bankTransfer: {
      bankName: bankConfig.bankName,
      accountNumber: bankConfig.accountNumber,
      accountHolder: bankConfig.accountHolder,
      transferSyntax: bankConfig.transferSyntax
    },
    configs: { bank_transfer: bankConfig }
  };

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.sessionID = 'guest-session-wave-e';
    req.session = { csrfToken: 'csrf-wave-e', customer: null };
    req.paymentChannels = paymentChannels;
    next();
  });
  app.get('/api/csrf', (_req, res) => res.json({ csrfToken: 'csrf-wave-e' }));
  app.get('/api/settings/public', (_req, res) => res.json({
    ordersEnabled: true,
    paymentMethods: ['cod', 'bank_transfer'],
    bankTransfer: paymentChannels.bankTransfer,
    shippingRates: { 'Toàn quốc': 25000 }
  }));
  app.use('/api', createStoreApi(pool, {
    ordersEnabled: true,
    getPaymentChannels: async () => paymentChannels,
    config: { SESSION_SECRET: 'wave-e-test-secret-key-32-chars-minimum!' }
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // --- Scenario 1: Server commits VietQR order #1, client drops response -> user edits note & address and resubmits on SAME page ---
  const shared = deviceStorage();
  const tab = deviceStorage();
  let dropNextPost = true;
  let postOrderCalls = 0;
  let attemptChecks = 0;

  let lastPostStatus = null;
  let lastPostBody = '';
  const h1 = createCheckoutBrowserHarness({
    baseUrl,
    sharedStorage: shared,
    tabStorage: tab,
    search: `?variant=${variantId}`,
    fetchInterceptor: async (url, opts, pass) => {
      if (url === '/api/orders/checkout-attempt') {
        attemptChecks++;
        return pass();
      }
      if (url === '/api/orders' && opts.method === 'POST') {
        postOrderCalls++;
        const res = await pass();
        if (dropNextPost) {
          dropNextPost = false;
          lastPostStatus = res.status;
          lastPostBody = await res.text();
          throw new Error('Mất kết nối mạng sau khi máy chủ đã lưu đơn');
        }
        return res;
      }
      return undefined;
    }
  });
  vm.runInContext(
    `products=[{id:'${prodId}',name:'Micro K9 WaveE',active:true,variants:[{id:'${variantId}',name:'USB-C',sku:'K9-WE',active:true,stockQuantity:20,priceVnd:350000}]}]`,
    h1.ctx
  );
  await h1.ctx.renderCheckout();
  const form1 = h1.root.querySelector('form');
  form1.elements.name.value = 'Nguyen Van A';
  form1.elements.email.value = 'buyer@example.invalid';
  form1.elements.phone.value = '0901234567';
  form1.elements.address.value = '12 Le Loi, Hoan Kiem';
  form1.elements.city.value = 'Hà Nội';
  form1.elements.note.value = 'Giao giờ hành chính';
  form1.elements.paymentMethod.value = 'bank_transfer';

  form1.dispatchEvent(new h1.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 250));

  // Verify Order #1 committed on server, pending record preserved WITHOUT PII
  assert.equal(postOrderCalls, 1, 'feedback=' + h1.root.querySelector('#checkout-feedback')?.textContent);
  const countAfterDrop = Number((await pool.query('SELECT count(*)::int AS c FROM orders')).rows[0].c);
  assert.equal(countAfterDrop, 1, `POST /api/orders status=${lastPostStatus} body=${lastPostBody}`);
  const rawPending = tab.getItem('gaeru-pending-checkout:guest');
  assert.ok(rawPending, 'pending checkout record must stay in sessionStorage after dropped response');
  assert.doesNotMatch(rawPending, /12 Le Loi|0901234567|buyer@example\.invalid/, 'pending record must NOT store PII');

  // Now customer edits note & address on the SAME page and submits again!
  form1.elements.note.value = 'Giao buổi tối sau 18h';
  form1.elements.address.value = '99 Nguyen Hue';
  form1.dispatchEvent(new h1.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 150));

  // Must reconcile via /api/orders/checkout-attempt, NEVER send a 2nd POST /api/orders, and render full VietQR card + live watch!
  assert.equal(postOrderCalls, 1, 'edited retry MUST NOT send a second POST /api/orders when prior attempt completed');
  assert.equal(attemptChecks >= 1, true);
  assert.equal(Number((await pool.query('SELECT count(*)::int AS c FROM orders')).rows[0].c), 1, 'total orders must remain 1');
  const order1Number = (await pool.query('SELECT order_number FROM orders LIMIT 1')).rows[0].order_number;
  assert.match(h1.root.innerHTML, new RegExp(order1Number));
  assert.ok(h1.root.querySelector('[data-vietqr-card]'), 'recovered VietQR order must render full VietQR card');
  assert.match(h1.root.innerHTML, /img\.vietqr\.io/, 'recovered VietQR card must include QR image URL');
  assert.equal(h1.watchedTransfers.length, 1, 'recovered VietQR order must start live watchBankTransfer');
  assert.equal(h1.watchedTransfers[0].orderNumber, order1Number);
  assert.ok(h1.watchedTransfers[0].token, 'checkout-attempt recovery must provide trackingToken for live polling');
  assert.equal(tab.getItem('gaeru-pending-checkout:guest'), null, 'pending record cleared after showing confirmed order');

  // --- Scenario 2: Reload recovery when checkout-attempt is in_progress or unavailable -> keeps pending, no duplicate ---
  const tab2 = deviceStorage();
  const fakeKey = crypto.createHash('sha256').update('pending-in-progress-test').digest('hex');
  const fakeStorageKey = 'gaeru-checkout-v1:' + crypto.createHash('sha256').update('s').digest('hex');
  tab2.setItem('gaeru-pending-checkout:guest', JSON.stringify({
    key: fakeKey,
    storageKey: fakeStorageKey,
    generation: 'initial',
    at: Date.now(),
    direct: true,
    items: [{ variantId, quantity: 1 }]
  }));
  let forcedStatus = 'in_progress';
  const h2 = createCheckoutBrowserHarness({
    baseUrl,
    sharedStorage: deviceStorage(),
    tabStorage: tab2,
    search: `?variant=${variantId}`,
    fetchInterceptor: async (url) => {
      if (url === '/api/orders/checkout-attempt') {
        if (forcedStatus === 'unavailable') throw new Error('offline');
        return { ok: true, status: 200, json: async () => ({ status: forcedStatus }) };
      }
      return undefined;
    }
  });
  vm.runInContext(
    `products=[{id:'${prodId}',name:'Micro K9 WaveE',active:true,variants:[{id:'${variantId}',name:'USB-C',sku:'K9-WE',active:true,stockQuantity:20,priceVnd:350000}]}]`,
    h2.ctx
  );
  await h2.ctx.renderCheckout();
  assert.ok(h2.root.querySelector('[data-pending-recheck]'), 'in_progress must render recheck button');
  assert.ok(tab2.getItem('gaeru-pending-checkout:guest'), 'in_progress must keep pending record');
  forcedStatus = 'unavailable';
  await h2.ctx.renderCheckout();
  assert.ok(h2.root.querySelector('[data-pending-recheck]'), 'unavailable must render recheck button');
  assert.ok(tab2.getItem('gaeru-pending-checkout:guest'), 'unavailable must keep pending record');

  // --- Scenario 3: unknown status on modified payload blocks silent overwrite until explicit user confirmation ---
  const tab3 = deviceStorage();
  const issued = await fetch(baseUrl + '/api/orders/checkout-attempt/open', {
    method: 'POST',
    headers: { 'X-CSRF-Token': 'csrf-wave-e', 'X-Checkout-Customer': 'guest',
      'X-Idempotency-Key': crypto.createHash('sha256').update('unclaimed-draft').digest('hex') }
  });
  assert.equal(issued.status, 200);
  const { key: pendingUnknownKey } = await issued.json();
  tab3.setItem('gaeru-pending-checkout:guest', JSON.stringify({
    key: pendingUnknownKey,
    storageKey: fakeStorageKey,
    generation: 'initial',
    at: Date.now(),
    direct: true,
    items: [{ variantId, quantity: 1 }]
  }));
  let postCount3 = 0;
  const h3 = createCheckoutBrowserHarness({
    baseUrl,
    sharedStorage: deviceStorage(),
    tabStorage: tab3,
    search: `?variant=${variantId}`,
    fetchInterceptor: async (url, opts, pass) => {
      if (url === '/api/orders' && opts.method === 'POST') {
        postCount3++;
        return pass();
      }
      return undefined;
    }
  });
  vm.runInContext(
    `products=[{id:'${prodId}',name:'Micro K9 WaveE',active:true,variants:[{id:'${variantId}',name:'USB-C',sku:'K9-WE',active:true,stockQuantity:20,priceVnd:350000}]}]`,
    h3.ctx
  );
  await h3.ctx.renderCheckout();
  const form3 = h3.root.querySelector('form');
  form3.elements.name.value = 'Nguyen Van B';
  form3.elements.email.value = 'buyer2@example.invalid';
  form3.elements.phone.value = '0909876543';
  form3.elements.address.value = '45 Tran Phu';
  form3.elements.city.value = 'Hà Nội';
  form3.elements.note.value = 'Ghi chú mới';
  form3.elements.paymentMethod.value = 'cod';

  // Submitting edited payload while unknown pending exists MUST block silently creating a new order
  form3.dispatchEvent(new h3.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(postCount3, 0, 'must NOT silently overwrite unknown pending key when payload differs');
  assert.equal(JSON.parse(tab3.getItem('gaeru-pending-checkout:guest')).key, pendingUnknownKey);
  const startNewBtn = h3.root.querySelector('[data-pending-start-new]');
  assert.ok(startNewBtn, 'must offer explicit button to start a new attempt');

  // The server confirms closure of the issued, unclaimed attempt before allowing an independent order.
  await startNewBtn.onclick();
  assert.equal(tab3.getItem('gaeru-pending-checkout:guest'), null);
  form3.dispatchEvent(new h3.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(postCount3, 1);
  assert.equal(Number((await pool.query('SELECT count(*)::int AS c FROM orders')).rows[0].c), 2, 'independent purchase creates second order');

  // --- Scenario 4: Definite pre-creation rejection (400 invalid phone) clears pending so customer can immediately edit & resubmit ---
  const tab4 = deviceStorage();
  const h4 = createCheckoutBrowserHarness({
    baseUrl,
    sharedStorage: deviceStorage(),
    tabStorage: tab4,
    search: `?variant=${variantId}`
  });
  vm.runInContext(
    `products=[{id:'${prodId}',name:'Micro K9 WaveE',active:true,variants:[{id:'${variantId}',name:'USB-C',sku:'K9-WE',active:true,stockQuantity:20,priceVnd:350000}]}]`,
    h4.ctx
  );
  await h4.ctx.renderCheckout();
  const form4 = h4.root.querySelector('form');
  form4.elements.name.value = 'Nguyen Van C';
  form4.elements.email.value = 'not-an-email';
  form4.elements.phone.value = '0901112222';
  form4.elements.address.value = '10 Hai Ba Trung';
  form4.elements.city.value = 'Hà Nội';
  form4.elements.paymentMethod.value = 'cod';
  form4.dispatchEvent(new h4.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(tab4.getItem('gaeru-pending-checkout:guest'), null, 'definite 400 rejection must clear pending');
  form4.elements.email.value = 'buyer3@example.invalid';
  form4.dispatchEvent(new h4.domWindow.Event('submit', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(Number((await pool.query('SELECT count(*)::int AS c FROM orders')).rows[0].c), 3);
});

test('CHAT-RESUME-02: handoff_offered jobs requeue cleanly with bounded retries, answered/unknown jobs never replay, stale workers are fenced, and SSE never fires on rollback', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { handoff, resumeAI, resumeTimedOutHumanThreads, processAIChat } = require('../src/shopping-chat-ai-first');
  const sseMod = require('../src/realtime-sse');
  const origPublish = sseMod.publishChatEvent;
  const publishedEvents = [];
  sseMod.publishChatEvent = (threadId, eventName, payload) => {
    publishedEvents.push({ threadId, eventName, payload });
  };
  t.after(() => { sseMod.publishChatEvent = origPublish; });

  const prodId = (await pool.query(
    "INSERT INTO products(slug,name,category,descriptor,description,image_url,image_alt,active) VALUES('k9-cr02','Micro K9','audio','','Micro','/assets/k9.png','K9',true) RETURNING id"
  )).rows[0].id;

  // --- CR-01: AI returns handoff:true (offerHandoff) -> job done/handoff_offered -> customer clicks handoff (no new message) -> timeout -> resumeAI requeues & AI answers ---
  const t1 = (await pool.query(
    "INSERT INTO shopping_chat_threads(owner_key,product_id,product_name,request_key,status,handling_mode,awaiting_admin) VALUES('guest:cr01',$1,'Micro K9',$2,'open','ai',false) RETURNING id",
    [prodId, randomUUID()]
  )).rows[0].id;
  const q1 = (await pool.query(
    "INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'customer','Micro K9 có lọc ồn gió ngoài trời không?',$2) RETURNING id",
    [t1, randomUUID()]
  )).rows[0].id;

  // 1st AI pass returns handoff:true -> offerHandoff + outcome='handoff_offered'
  assert.equal(await processAIChat(pool, {}, {
    decisionFn: async () => ({ handoff: true, answer: 'Cần nhân viên kiểm tra thêm trường hợp ngoài trời.' })
  }), true);
  const jobAfterOffer = (await pool.query('SELECT id, status, outcome, retry_count, attempt_generation FROM shopping_chat_ai_jobs WHERE message_id=$1', [q1])).rows[0];
  assert.equal(jobAfterOffer.status, 'done');
  assert.equal(jobAfterOffer.outcome, 'handoff_offered');
  assert.equal(jobAfterOffer.retry_count, 0);

  // Customer clicks "Gặp nhân viên" on existing thread (no new customer message!)
  const handoffCommit = [];
  await withTransaction(pool, (c) => handoff(c, t1, 'customer_request', undefined, { onCommit: handoffCommit }));
  handoffCommit.forEach((fn) => fn());
  await pool.query("UPDATE shopping_chat_threads SET handoff_started_at = now() - interval '305 seconds' WHERE id=$1", [t1]);

  // Timeout triggers resumeTimedOutHumanThreads -> MUST requeue q1 to pending!
  assert.equal(await resumeTimedOutHumanThreads(pool), 1);
  const jobAfterResume = (await pool.query('SELECT status, outcome, retry_count, attempt_generation FROM shopping_chat_ai_jobs WHERE message_id=$1', [q1])).rows[0];
  assert.equal(jobAfterResume.status, 'pending', 'CR-01: handoff_offered job MUST be requeued to pending');
  assert.equal(jobAfterResume.retry_count, 1);
  assert.ok(jobAfterResume.attempt_generation > jobAfterOffer.attempt_generation);
  const resumeNotice1 = (await pool.query("SELECT body FROM shopping_chat_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT 1", [t1])).rows[0].body;
  assert.match(resumeNotice1, /đang xử lý câu hỏi đang chờ/);

  // Worker now answers q1 -> status='done', outcome='answered'
  assert.equal(await processAIChat(pool, {}, {
    decisionFn: async () => ({ handoff: false, answer: 'Dạ Micro K9 có chip lọc ồn chủ động 3 mức dùng tốt ngoài trời ạ.' })
  }), true);
  const jobAnswered = (await pool.query('SELECT status, outcome FROM shopping_chat_ai_jobs WHERE message_id=$1', [q1])).rows[0];
  assert.equal(jobAnswered.status, 'done');
  assert.equal(jobAnswered.outcome, 'answered');

  // --- CR-02: Already answered job MUST NEVER be requeued on a later handoff + timeout ---
  await withTransaction(pool, (c) => handoff(c, t1, 'customer_request'));
  await pool.query("UPDATE shopping_chat_threads SET handoff_started_at = now() - interval '305 seconds' WHERE id=$1", [t1]);
  assert.equal(await resumeTimedOutHumanThreads(pool), 1);
  const jobStillAnswered = (await pool.query('SELECT status, outcome, retry_count FROM shopping_chat_ai_jobs WHERE message_id=$1', [q1])).rows[0];
  assert.equal(jobStillAnswered.status, 'done');
  assert.equal(jobStillAnswered.outcome, 'answered');
  assert.equal(jobStillAnswered.retry_count, 1);
  const noticeAfterAnswered = (await pool.query("SELECT body FROM shopping_chat_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT 1", [t1])).rows[0].body;
  assert.doesNotMatch(noticeAfterAnswered, /đang xử lý câu hỏi đang chờ/, 'CR-02: must NOT falsely claim processing when answered');
  assert.match(noticeAfterAnswered, /hãy gửi câu hỏi/);

  // --- CR-10 & Unknown legacy backfill fail-closed: bounded retries stop after MAX_RESUME_RETRIES (2) and truthful notice is sent ---
  const t2 = (await pool.query(
    "INSERT INTO shopping_chat_threads(owner_key,product_id,product_name,request_key,status,handling_mode,awaiting_admin) VALUES('guest:cr10',$1,'Micro K9',$2,'open','ai',false) RETURNING id",
    [prodId, randomUUID()]
  )).rows[0].id;
  const q2 = (await pool.query(
    "INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'customer','Cho hỏi phụ kiện đặc biệt XYZ?',$2) RETURNING id",
    [t2, randomUUID()]
  )).rows[0].id;

  // Pass 0 -> handoff_offered; retry 1 -> handoff_offered; retry 2 -> handoff_offered; 3rd resume -> budget exhausted -> NO requeue, truthful notice!
  for (let round = 0; round < 3; round++) {
    assert.equal(await processAIChat(pool, {}, { decisionFn: async () => ({ handoff: true, answer: `Offer #${round}` }) }), true);
    await withTransaction(pool, (c) => handoff(c, t2, 'customer_request'));
    await pool.query("UPDATE shopping_chat_threads SET handoff_started_at = now() - interval '305 seconds' WHERE id=$1", [t2]);
    assert.equal(await resumeTimedOutHumanThreads(pool), 1);
  }
  const exhaustedJob = (await pool.query('SELECT status, outcome, retry_count FROM shopping_chat_ai_jobs WHERE message_id=$1', [q2])).rows[0];
  assert.equal(exhaustedJob.status, 'done', 'CR-10: exhausted retry budget must NOT requeue');
  assert.equal(exhaustedJob.retry_count, 2);
  const exhaustedNotice = (await pool.query("SELECT body FROM shopping_chat_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT 1", [t2])).rows[0].body;
  assert.doesNotMatch(exhaustedNotice, /đang xử lý câu hỏi đang chờ/, 'CR-10: truthful notice when retry budget is exhausted');

  // Legacy ambiguous outcome='unknown' must also fail closed
  const t3 = (await pool.query(
    "INSERT INTO shopping_chat_threads(owner_key,product_id,product_name,request_key,status,handling_mode,awaiting_admin,handoff_started_at) VALUES('guest:unknown',$1,'Micro K9',$2,'open','human',true,now()-interval '305 seconds') RETURNING id",
    [prodId, randomUUID()]
  )).rows[0].id;
  const q3 = (await pool.query(
    "INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'customer','Câu hỏi lịch sử mơ hồ',$2) RETURNING id",
    [t3, randomUUID()]
  )).rows[0].id;
  await pool.query(
    "INSERT INTO shopping_chat_ai_jobs(thread_id,message_id,status,outcome,retry_count) VALUES($1,$2,'done','unknown',0)",
    [t3, q3]
  );
  assert.equal(await resumeTimedOutHumanThreads(pool), 1);
  assert.equal((await pool.query('SELECT status FROM shopping_chat_ai_jobs WHERE message_id=$1', [q3])).rows[0].status, 'done');
  const unknownNotice = (await pool.query("SELECT body FROM shopping_chat_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT 1", [t3])).rows[0].body;
  assert.doesNotMatch(unknownNotice, /đang xử lý câu hỏi đang chờ/);

  // --- CR-09: Stale worker completion after attempt_generation bump MUST NOT write duplicate reply or overwrite newer job ---
  const t4 = (await pool.query(
    "INSERT INTO shopping_chat_threads(owner_key,product_id,product_name,request_key,status,handling_mode,awaiting_admin) VALUES('guest:cr09',$1,'Micro K9',$2,'open','ai',false) RETURNING id",
    [prodId, randomUUID()]
  )).rows[0].id;
  const q4 = (await pool.query(
    "INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'customer','Pin dùng được bao lâu?',$2) RETURNING id",
    [t4, randomUUID()]
  )).rows[0].id;
  await processAIChat(pool, {}, {
    decisionFn: async () => {
      // Simulate worker 1 stalling while another recovery bumps status & attempt_generation
      await pool.query("UPDATE shopping_chat_ai_jobs SET status='pending', started_at=NULL, attempt_generation=attempt_generation+1 WHERE message_id=$1", [q4]);
      return { handoff: false, answer: 'STALE WORKER REPLY MUST BE FENCED' };
    }
  });
  const staleJobRow = (await pool.query('SELECT status, outcome FROM shopping_chat_ai_jobs WHERE message_id=$1', [q4])).rows[0];
  assert.equal(staleJobRow.status, 'pending', 'CR-09: stale worker must NOT mark requeued job done');
  const staleReplies = (await pool.query("SELECT body FROM shopping_chat_messages WHERE thread_id=$1 AND body LIKE '%STALE WORKER%'", [t4])).rows;
  assert.equal(staleReplies.length, 0, 'CR-09: stale worker must NOT insert reply');

  // --- CR-11: Transaction rollback emits ZERO SSE events ---
  const beforeRollbackEvents = publishedEvents.length;
  const t5 = (await pool.query(
    "INSERT INTO shopping_chat_threads(owner_key,product_id,product_name,request_key,status,handling_mode,awaiting_admin,handoff_started_at) VALUES('guest:cr11',$1,'Micro K9',$2,'open','human',true,now()-interval '305 seconds') RETURNING id",
    [prodId, randomUUID()]
  )).rows[0].id;
  const rollbackOnCommit = [];
  await assert.rejects(withTransaction(pool, async (c) => {
    await resumeAI(c, t5, 'staff_timeout', { onCommit: rollbackOnCommit });
    throw new Error('simulated_tx_rollback');
  }), /simulated_tx_rollback/);
  assert.equal(publishedEvents.length, beforeRollbackEvents, 'CR-11: rollback must emit zero SSE events');
  assert.equal((await pool.query('SELECT handling_mode FROM shopping_chat_threads WHERE id=$1', [t5])).rows[0].handling_mode, 'human');
});

test('VT-04-INBOX: unmatched same-event_id evidence upgrade is preserved, tracking-scoped (VT-I06), order-independent (VT-I10), immutable once verified (VT-I07), and executes side effects once', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const config = { NODE_ENV: 'test', SESSION_SECRET: 'vt04-inbox-secret-key-32-chars-minimum!' };
  const secret = 'spx-wave-e-secret-99999';
  await pool.query(
    `INSERT INTO store_settings (setting_key, setting_value)
     VALUES ('private_admin:shipping_spx', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [JSON.stringify({ version: 1, cipher: seal(JSON.stringify({ enabled: true, accountId: 'SHOP-VTI', secret: 'tok', webhookAuthMode: 'static_secret', webhookSecret: secret }), config.SESSION_SECRET) })]
  );

  const prodId = (await pool.query(
    "INSERT INTO products(name,slug,category,active) VALUES('Gimbal WaveE','gimbal-we','audio',true) RETURNING id"
  )).rows[0].id;
  const varId = (await pool.query(
    "INSERT INTO product_variants(product_id,name,sku,price_vnd,stock_quantity,active) VALUES($1,'Std','GIM-WE',1000000,10,true) RETURNING id",
    [prodId]
  )).rows[0].id;

  async function seedOrder(orderNum) {
    const o = (await pool.query(
      `INSERT INTO orders(order_number,customer_name,email,phone,address,city,payment_method,payment_status,status,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at)
       VALUES($1,'Khach Hang','kh@example.invalid','0901234567','123 Duong A','Hà Nội','cod','pending','processing',1000000,0,1000000,'2026-12-01T08:00:00Z') RETURNING id`,
      [orderNum]
    )).rows[0];
    await pool.query(
      "INSERT INTO order_items(order_id,variant_id,sku,product_name,variant_name,quantity,unit_price_vnd,line_total_vnd) VALUES($1,$2,'GIM-WE','Gimbal WaveE','Std',1,1000000,1000000)",
      [o.id, varId]
    );
    return o;
  }

  const spxHeaders = { 'x-webhook-secret': secret };

  // --- VT-I01 & VT-I02: Both A (weak, no delivered_time) and B (same event_id + valid delivered_time) arrive BEFORE shipment exists ---
  const track1 = 'SPX-VTI01-0001';
  const rA = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track1,
    event_id: 'EVT-SHARED-01',
    status: 'Delivered',
    timestamp: '2026-12-05T10:00:00Z'
  }, { headers: spxHeaders });
  assert.equal(rA.queued, true);
  assert.equal(rA.duplicate, false);
  // Ensure deterministic A-before-B replay order even when PGlite inserts both rows in the same millisecond
  await pool.query("UPDATE carrier_webhook_inbox SET received_at = now() - interval '2 seconds' WHERE id = $1", [rA.inboxId]);

  const rB = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track1,
    event_id: 'EVT-SHARED-01',
    status: 'Delivered',
    timestamp: '2026-12-05T10:00:00Z',
    delivered_time: '2026-12-05T09:30:00Z'
  }, { headers: spxHeaders });
  assert.equal(rB.queued, true);
  assert.equal(rB.duplicate, false, 'VT-I01: evidence variant B must be durably stored instead of dropped');
  assert.equal(rB.evidenceVariantQueued, true);

  // VT-I02: Repeating identical B is strictly deduplicated
  const rB2 = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track1,
    event_id: 'EVT-SHARED-01',
    status: 'Delivered',
    timestamp: '2026-12-05T10:00:00Z',
    delivered_time: '2026-12-05T09:30:00Z'
  }, { headers: spxHeaders });
  assert.equal(rB2.duplicate, true, 'VT-I02: identical evidence variant retry must dedupe');

  // VT-I05: Future delivered_time must NOT queue an evidence variant
  const rFuture = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track1,
    event_id: 'EVT-SHARED-01',
    status: 'Delivered',
    timestamp: '2026-12-05T10:00:00Z',
    delivered_time: '2099-01-01T00:00:00Z'
  }, { headers: spxHeaders });
  assert.equal(rFuture.duplicate, true, 'VT-I05: future delivered_time must not create evidence variant');

  // VT-I06: Distinct tracking #2 reusing the SAME providerEventId 'EVT-SHARED-01' must NOT collide!
  const track2 = 'SPX-VTI06-0002';
  const rOtherShip = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track2,
    event_id: 'EVT-SHARED-01',
    status: 'Delivered',
    timestamp: '2026-12-05T11:00:00Z',
    delivered_time: '2026-12-05T10:45:00Z'
  }, { headers: spxHeaders });
  assert.equal(rOtherShip.queued, true);
  assert.equal(rOtherShip.duplicate, false, 'VT-I06: different tracking number with same event_id must NOT collide');

  // Now create both shipments and replay via Wave D inbox worker!
  const order1 = await seedOrder('GR-VTI01-001');
  const order2 = await seedOrder('GR-VTI06-002');
  const ship1 = (await pool.query(
    `INSERT INTO carrier_shipments(order_id,carrier_id,tracking_number,carrier_order_id,status,cod_amount_vnd,cod_settlement_status,created_at)
     VALUES($1,'spx',$2,$2,'created',1000000,'unsettled','2026-12-01T08:05:00Z') RETURNING id`,
    [order1.id, track1]
  )).rows[0];
  const ship2 = (await pool.query(
    `INSERT INTO carrier_shipments(order_id,carrier_id,tracking_number,carrier_order_id,status,cod_amount_vnd,cod_settlement_status,created_at)
     VALUES($1,'spx',$2,$2,'created',1000000,'unsettled','2026-12-01T08:05:00Z') RETURNING id`,
    [order2.id, track2]
  )).rows[0];

  const batch = await processNextCarrierWebhookInboxBatch(pool, { limit: 10 });
  assert.equal(batch.replayed, 3, 'all 3 pending inbox rows (A, B for track1 + event for track2) must replay');

  const s1After = (await pool.query('SELECT status, delivered_at, delivered_at_source, cod_settlement_status FROM carrier_shipments WHERE id=$1', [ship1.id])).rows[0];
  assert.equal(s1After.status, 'delivered');
  assert.equal(s1After.delivered_at_source, 'carrier_event', 'VT-I01: evidence B must upgrade track1 to verified carrier_event');
  assert.equal(new Date(s1After.delivered_at).toISOString(), '2026-12-05T09:30:00.000Z');
  const o1After = (await pool.query('SELECT status, delivered_at, delivered_at_source FROM orders WHERE id=$1', [order1.id])).rows[0];
  assert.equal(o1After.delivered_at_source, 'carrier_event');
  assert.equal(new Date(o1After.delivered_at).toISOString(), '2026-12-05T09:30:00.000Z');

  // Verify transition audit happened ONCE and evidence upgrade recorded separately (never replayed transition/COD side effects on B)
  const webhookAuditCount = Number((await pool.query(
    "SELECT count(*)::int AS c FROM audit_events WHERE entity_id=$1 AND action='shipping.webhook.receive'",
    [String(order1.id)]
  )).rows[0].c);
  assert.equal(webhookAuditCount, 1, 'VT-I09: transition side effects must execute strictly once');
  const upgradeAuditCount = Number((await pool.query(
    "SELECT count(*)::int AS c FROM audit_events WHERE entity_id=$1 AND action='shipping.delivery_evidence.upgraded'",
    [String(order1.id)]
  )).rows[0].c);
  assert.equal(upgradeAuditCount, 1, 'VT-I09: evidence upgrade must be audited separately');

  const s2After = (await pool.query('SELECT status, delivered_at, delivered_at_source FROM carrier_shipments WHERE id=$1', [ship2.id])).rows[0];
  assert.equal(s2After.delivered_at_source, 'carrier_event', 'VT-I06: track2 must receive its own verified evidence');
  assert.equal(new Date(s2After.delivered_at).toISOString(), '2026-12-05T10:45:00.000Z');

  // VT-I07: Once verified, sending another timestamp under same event_id MUST NOT overwrite verified delivered_at
  await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track1,
    event_id: 'EVT-SHARED-01',
    status: 'Delivered',
    timestamp: '2026-12-05T10:00:00Z',
    delivered_time: '2026-12-05T09:59:00Z'
  }, { headers: spxHeaders });
  assert.equal(
    new Date((await pool.query('SELECT delivered_at FROM carrier_shipments WHERE id=$1', [ship1.id])).rows[0].delivered_at).toISOString(),
    '2026-12-05T09:30:00.000Z',
    'VT-I07: immutable verified delivered_at must never be overwritten'
  );

  // VT-I10: Valid evidence B arriving BEFORE weak A (both unmatched) -> never downgraded, and repeating B dedupes
  const track3 = 'SPX-VTI10-0003';
  const rFirstB = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track3,
    event_id: 'EVT-ORDER-10',
    status: 'Delivered',
    timestamp: '2026-12-05T12:00:00Z',
    delivered_time: '2026-12-05T11:40:00Z'
  }, { headers: spxHeaders });
  assert.equal(rFirstB.duplicate, false);
  const rExactDupB = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track3,
    event_id: 'EVT-ORDER-10',
    status: 'Delivered',
    timestamp: '2026-12-05T12:00:00Z',
    delivered_time: '2026-12-05T11:40:00Z'
  }, { headers: spxHeaders });
  assert.equal(rExactDupB.duplicate, true, 'VT-I02/I10: exact duplicate when B arrives first must dedupe without extra variant row');
  const rLateWeakA = await handleCarrierWebhook(pool, config, 'spx', {
    tracking_number: track3,
    event_id: 'EVT-ORDER-10',
    status: 'Delivered',
    timestamp: '2026-12-05T12:00:00Z'
  }, { headers: spxHeaders });
  assert.equal(rLateWeakA.duplicate, true, 'VT-I10: weak A after valid B must not overwrite or create row');
  const order3 = await seedOrder('GR-VTI10-003');
  const ship3 = (await pool.query(
    `INSERT INTO carrier_shipments(order_id,carrier_id,tracking_number,carrier_order_id,status,cod_amount_vnd,cod_settlement_status,created_at)
     VALUES($1,'spx',$2,$2,'created',1000000,'unsettled','2026-12-01T08:05:00Z') RETURNING id`,
    [order3.id, track3]
  )).rows[0];
  await processNextCarrierWebhookInboxBatch(pool, { limit: 10 });
  const s3After = (await pool.query('SELECT delivered_at, delivered_at_source FROM carrier_shipments WHERE id=$1', [ship3.id])).rows[0];
  assert.equal(s3After.delivered_at_source, 'carrier_event');
  assert.equal(new Date(s3After.delivered_at).toISOString(), '2026-12-05T11:40:00.000Z');
});
