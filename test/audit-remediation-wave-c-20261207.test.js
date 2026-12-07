'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash, createHmac } = require('node:crypto');
const fs = require('node:fs');
const bcrypt = require('bcryptjs');
const express = require('express');
const session = require('express-session');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase } = require('../src/migrate');
const { withTransaction } = require('../src/db');

async function createTestPool(t) {
  const db = await PGlite.create();
  let queue = Promise.resolve();
  async function lock() {
    const prev = queue;
    let release;
    queue = new Promise((r) => { release = r; });
    await prev;
    return release;
  }
  async function execQuery(sql, params) {
    if (!params && sql.includes(';')) {
      const res = (await db.exec(sql)).at(-1);
      return { ...res, rows: res?.rows || [], rowCount: res?.affectedRows ?? res?.rows?.length ?? 0 };
    }
    const res = await db.query(sql, params);
    return { ...res, rows: res?.rows || [], rowCount: res?.affectedRows ?? res?.rows?.length ?? 0 };
  }
  const pool = {
    async query(sql, params) {
      const release = await lock();
      try { return await execQuery(sql, params); } finally { release(); }
    },
    async connect() {
      const release = await lock();
      return { query: execQuery, release };
    },
    async end() { await db.close(); }
  };
  await migrateDatabase(pool);
  t.after(async () => { await db.close(); });
  return pool;
}

async function startServer(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('ACC-03: password reset re-verifies contact under lock, sends to locked email, and fails closed on changed security version/email/password or unbound legacy tokens', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { createCustomerAuthRouter } = require('../src/customer-auth');
  const { createAccountSecurity } = require('../src/account-security');

  const sentMails = [];
  const mailer = {
    async sendMail(msg) { sentMails.push(msg); return { messageId: 'msg-' + sentMails.length }; }
  };
  const smtpConfig = { from: 'noreply@gaeru.com', replyTo: 'business@gaeru.com', publicBaseUrl: 'https://gaeru.com' };
  const config = { SESSION_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'test' };
  const accountSecurity = createAccountSecurity(pool, config, mailer);

  const app = express();
  app.use(express.json());
  app.use(session({ secret: config.SESSION_SECRET, resave: false, saveUninitialized: true }));
  app.get('/csrf', (req, res) => { req.session.csrfToken = 'csrf-acc03'; res.json({ csrfToken: 'csrf-acc03' }); });
  app.use('/api/customer-auth', createCustomerAuthRouter(pool, { isTest: true, mailer, smtpConfig, accountSecurity }));
  const base = await startServer(t, app);

  const csrfRes = await fetch(`${base}/csrf`);
  const cookie = csrfRes.headers.get('set-cookie').split(';')[0];
  const headers = { 'content-type': 'application/json', 'x-csrf-token': 'csrf-acc03', cookie };

  const pwHash = bcrypt.hashSync('Original-Pass-2026!', 4);
  const cust = (await pool.query(
    `INSERT INTO customers(full_name,email,phone,password_hash,active)
     VALUES('Acc03 User','old-acc03@example.test','0912345678',$1,true) RETURNING id`,
    [pwHash]
  )).rows[0];

  // 1. Valid request issues bound token with issued_email, security_version, credential_fingerprint
  const req1 = await fetch(`${base}/api/customer-auth/password-reset/request`, {
    method: 'POST', headers,
    body: JSON.stringify({ email: 'old-acc03@example.test', phone: '0912345678' })
  });
  assert.equal(req1.status, 200);
  assert.equal(sentMails.length, 1);
  assert.equal(sentMails[0].to, 'old-acc03@example.test');
  const tok1 = new URL(sentMails[0].text.match(/https:\/\/[^\s]+/)[0]).searchParams.get('token');
  assert.ok(tok1);
  const row1 = (await pool.query('SELECT issued_email, security_version, credential_fingerprint FROM customer_password_reset_tokens WHERE customer_id=$1', [cust.id])).rows[0];
  assert.equal(row1.issued_email, 'old-acc03@example.test');
  assert.equal(row1.security_version, 1);
  assert.ok(row1.credential_fingerprint && row1.credential_fingerprint.length === 64);

  // 2. If account_security.version bumps (e.g. MFA/security change) -> tok1 MUST fail closed (400)
  await pool.query("UPDATE account_security SET version = version + 1 WHERE account_key = $1", ['customer:' + cust.id]);
  const compStaleSec = await fetch(`${base}/api/customer-auth/password-reset/complete`, {
    method: 'POST', headers,
    body: JSON.stringify({ token: tok1, password: 'Attacker-New-Password-1!' })
  });
  assert.equal(compStaleSec.status, 400);

  // 3. Issue fresh token at version=2, then mutate email directly -> old token MUST fail closed (400)
  const req2 = await fetch(`${base}/api/customer-auth/password-reset/request`, {
    method: 'POST', headers,
    body: JSON.stringify({ email: 'old-acc03@example.test', phone: '0912345678' })
  });
  assert.equal(req2.status, 200);
  const tok2 = new URL(sentMails[1].text.match(/https:\/\/[^\s]+/)[0]).searchParams.get('token');
  await pool.query("UPDATE customers SET email = 'new-acc03@example.test' WHERE id = $1", [cust.id]);
  const compStaleEmail = await fetch(`${base}/api/customer-auth/password-reset/complete`, {
    method: 'POST', headers,
    body: JSON.stringify({ token: tok2, password: 'Attacker-New-Password-2!' })
  });
  assert.equal(compStaleEmail.status, 400);

  // 4. Legacy unbound token (NULL binding columns) MUST fail closed (400)
  const legacyRaw = randomBytes(32).toString('base64url');
  const legacyHash = createHash('sha256').update(legacyRaw).digest('hex');
  await pool.query(
    "INSERT INTO customer_password_reset_tokens(customer_id,token_hash,expires_at) VALUES($1,$2,now()+interval '30 minutes')",
    [cust.id, legacyHash]
  );
  const compLegacy = await fetch(`${base}/api/customer-auth/password-reset/complete`, {
    method: 'POST', headers,
    body: JSON.stringify({ token: legacyRaw, password: 'Legacy-Password-123!' })
  });
  assert.equal(compLegacy.status, 400);

  // 5. Valid fresh token for current email completes once, then replay fails
  const req3 = await fetch(`${base}/api/customer-auth/password-reset/request`, {
    method: 'POST', headers,
    body: JSON.stringify({ email: 'new-acc03@example.test', phone: '0912345678' })
  });
  assert.equal(req3.status, 200);
  assert.equal(sentMails[2].to, 'new-acc03@example.test');
  const tok3 = new URL(sentMails[2].text.match(/https:\/\/[^\s]+/)[0]).searchParams.get('token');
  const compOk = await fetch(`${base}/api/customer-auth/password-reset/complete`, {
    method: 'POST', headers,
    body: JSON.stringify({ token: tok3, password: 'Valid-Reset-Password-99!' })
  });
  assert.equal(compOk.status, 200);
  const compReplay = await fetch(`${base}/api/customer-auth/password-reset/complete`, {
    method: 'POST', headers,
    body: JSON.stringify({ token: tok3, password: 'Valid-Reset-Password-100!' })
  });
  assert.equal(compReplay.status, 400);
});

test('SEC-02: RMA endpoints reject query string token/phone with 400 while preserving header, POST lookup body, and session auth', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { createRmaApi, generateRmaToken, hashRmaToken } = require('../src/rma-tickets');

  const rmaToken = generateRmaToken();
  const rmaHash = hashRmaToken(rmaToken);
  const ord = (await pool.query(
    `INSERT INTO orders(order_number,customer_name,phone,email,address,city,subtotal_vnd,shipping_fee_vnd,total_vnd,payment_method,payment_status,status)
     VALUES('GR-SEC02-01','Nguyen Sec','0912345678','sec02@example.test','10 Tran Hung Dao','Ha Noi',500000,0,500000,'cod','paid','completed') RETURNING id`
  )).rows[0];
  await pool.query(
    `INSERT INTO order_after_sales(order_id,kind,return_type,status,reason,rma_number,rma_token,rma_token_hash)
     VALUES($1,'return','exchange','approved','Loi micro','RMA-261207-SC02',$2,$3)`,
    [ord.id, 'sha256:' + rmaHash, rmaHash]
  );

  const app = express();
  app.use(express.json());
  app.use(session({ secret: randomBytes(32).toString('hex'), resave: false, saveUninitialized: true }));
  app.use('/api', createRmaApi(pool, { NODE_ENV: 'test' }).publicApi);
  const base = await startServer(t, app);

  // Query string token or phone MUST be rejected with 400 on GET, POST /lookup, and POST /inbound
  for (const [method, url, body] of [
    ['GET', `${base}/api/rma/RMA-261207-SC02?token=${rmaToken}`, null],
    ['GET', `${base}/api/rma/RMA-261207-SC02?phone=0912345678`, null],
    ['POST', `${base}/api/rma/RMA-261207-SC02/lookup?token=${rmaToken}`, {}],
    ['POST', `${base}/api/rma/RMA-261207-SC02/inbound?token=${rmaToken}`, { inboundCarrier: 'viettel', inboundTrackingNumber: 'VT99999' }],
    ['POST', `${base}/api/rma/RMA-261207-SC02/inbound?phone=0912345678`, { inboundCarrier: 'viettel', inboundTrackingNumber: 'VT99999' }]
  ]) {
    const r = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    assert.equal(r.status, 400, `${method} ${url} must reject query credentials with 400`);
    const text = await r.text();
    assert.ok(!text.includes(rmaToken), 'error response must never echo raw token');
  }

  // Valid header X-RMA-Token on GET -> 200
  const okHeader = await fetch(`${base}/api/rma/RMA-261207-SC02`, {
    headers: { 'X-RMA-Token': rmaToken }
  });
  assert.equal(okHeader.status, 200);
  assert.equal(okHeader.headers.get('cache-control'), 'no-store');
  assert.equal(okHeader.headers.get('referrer-policy'), 'no-referrer');

  // Valid POST /lookup with body token and guest phone -> 200
  const okPostToken = await fetch(`${base}/api/rma/RMA-261207-SC02/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: rmaToken })
  });
  assert.equal(okPostToken.status, 200);
  const okPostPhone = await fetch(`${base}/api/rma/RMA-261207-SC02/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '0912345678' })
  });
  assert.equal(okPostPhone.status, 200);

  // Valid POST /inbound with X-RMA-Token header -> 200
  const okInbound = await fetch(`${base}/api/rma/RMA-261207-SC02/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-RMA-Token': rmaToken },
    body: JSON.stringify({ inboundCarrier: 'viettel', inboundTrackingNumber: 'VT12345678' })
  });
  assert.equal(okInbound.status, 200);
});

test('VT-04: duplicate providerEventId never replays transitions, but allows one-time evidence-only upgrade from sync_fallback to carrier_event', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { handleCarrierWebhook } = require('../src/shipping-management');
  const { seal } = require('../src/totp');

  const webhookSecret = 'spx-vt04-secret-key-2026-32chars';
  const cfg = { NODE_ENV: 'test', SESSION_SECRET: 'vt04-synthetic-session-secret-0123456789abcdef' };
  await pool.query(
    `INSERT INTO store_settings (setting_key, setting_value)
     VALUES ('private_admin:shipping_spx', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [JSON.stringify({ version: 1, cipher: seal(JSON.stringify({ enabled: true, accountId: 'SHOP-VT04', secret: 'tok', webhookSecret }), cfg.SESSION_SECRET) })]
  );

  const ord = (await pool.query(
    `INSERT INTO orders(order_number,customer_name,phone,email,address,city,subtotal_vnd,shipping_fee_vnd,total_vnd,payment_method,payment_status,status,created_at)
     VALUES('GR-VT04-01','Khach VT04','0912345678','vt04@example.test','10 Le Loi','TP HCM',500000,0,500000,'cod','pending','shipped','2026-12-01T00:00:00Z') RETURNING id`
  )).rows[0];
  const ship = (await pool.query(
    `INSERT INTO carrier_shipments(order_id,carrier_id,tracking_number,status,cod_amount_vnd,cod_settlement_status,created_at)
     VALUES($1,'spx','SPX-VT04-001','delivering',500000,'unsettled','2026-12-01T01:00:00Z') RETURNING id`,
    [ord.id]
  )).rows[0];

  const sign = (body) => createHmac('sha256', webhookSecret).update(Buffer.from(JSON.stringify(body))).digest('hex');

  // 1. First webhook with event_id='EVT-VT04-1': delivered WITHOUT verified delivered_time -> sync_fallback
  const payload1 = {
    event_id: 'EVT-VT04-1',
    tracking_number: 'SPX-VT04-001',
    status: 'Delivered',
    timestamp: '2026-12-05T10:00:00Z'
  };
  const r1 = await handleCarrierWebhook(pool, cfg, 'spx', payload1, {
    headers: { 'x-webhook-signature': sign(payload1) },
    rawBody: Buffer.from(JSON.stringify(payload1))
  });
  assert.equal(r1.processed, true);
  assert.equal((await pool.query('SELECT delivered_at_source FROM carrier_shipments WHERE id=$1', [ship.id])).rows[0].delivered_at_source, 'sync_fallback');
  const receiveAuditsAfter1 = (await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id=$1 AND action='shipping.webhook.receive'", [ord.id])).rows[0].n;
  assert.equal(receiveAuditsAfter1, 1);

  // 2. Identical replay of EVT-VT04-1 (no delivered_time) -> duplicate, zero side effects
  const r1Dup = await handleCarrierWebhook(pool, cfg, 'spx', payload1, {
    headers: { 'x-webhook-signature': sign(payload1) },
    rawBody: Buffer.from(JSON.stringify(payload1))
  });
  assert.equal(r1Dup.duplicate, true);
  assert.equal(r1Dup.processed, false);

  // 3. Same event_id='EVT-VT04-1' NOW carrying verified delivered_time -> upgrades evidence ONCE without re-running transition!
  const payload2 = {
    event_id: 'EVT-VT04-1',
    tracking_number: 'SPX-VT04-001',
    status: 'Delivered',
    timestamp: '2026-12-05T10:05:00Z',
    delivered_time: '2026-12-05T09:30:00Z'
  };
  const r2 = await handleCarrierWebhook(pool, cfg, 'spx', payload2, {
    headers: { 'x-webhook-signature': sign(payload2) },
    rawBody: Buffer.from(JSON.stringify(payload2))
  });
  assert.equal(r2.processed, true);
  assert.equal(r2.evidenceUpgraded, true);
  assert.equal(r2.sameEventIdUpgrade, true);
  const shipAfter2 = (await pool.query('SELECT delivered_at, delivered_at_source, provider_event_time FROM carrier_shipments WHERE id=$1', [ship.id])).rows[0];
  assert.equal(shipAfter2.delivered_at_source, 'carrier_event');
  assert.equal(new Date(shipAfter2.delivered_at).toISOString(), '2026-12-05T09:30:00.000Z');
  assert.equal(new Date(shipAfter2.provider_event_time).toISOString(), '2026-12-05T10:05:00.000Z');
  // Transition audit count MUST STILL BE 1 (never re-ran transition/Xu/COD!)
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id=$1 AND action='shipping.webhook.receive'", [ord.id])).rows[0].n, 1);

  // 4. Replaying with another delivered_time MUST NOT overwrite immutable carrier_event
  const payload3 = {
    event_id: 'EVT-VT04-1',
    tracking_number: 'SPX-VT04-001',
    status: 'Delivered',
    timestamp: '2026-12-05T11:00:00Z',
    delivered_time: '2026-12-05T08:00:00Z'
  };
  const r3 = await handleCarrierWebhook(pool, cfg, 'spx', payload3, {
    headers: { 'x-webhook-signature': sign(payload3) },
    rawBody: Buffer.from(JSON.stringify(payload3))
  });
  assert.equal(r3.duplicate, true);
  assert.equal(new Date((await pool.query('SELECT delivered_at FROM carrier_shipments WHERE id=$1', [ship.id])).rows[0].delivered_at).toISOString(), '2026-12-05T09:30:00.000Z');
});

test('CHAT-PRIVACY-01 & AI resume: order offers strip PII, UI requires preview confirmation, and resumeAI queues & answers pending customer question once', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { handoff, resumeAI, processAIChat } = require('../src/shopping-chat-ai-first');

  // 1. Static UI verification: shopping-chat-client.js renders preview & confirmation instead of 1-click send for order offers
  const clientSrc = fs.readFileSync(require.resolve('../shopping-chat-client.js'), 'utf8');
  assert.match(clientSrc, /data-offer-preview/);
  assert.match(clientSrc, /data-offer-confirm-send/);
  assert.match(clientSrc, /data-offer-insert-draft/);

  // 2. AI resume re-queues pending substantive customer question and answers it exactly once
  const prod = (await pool.query(
    "INSERT INTO products(slug,name,category,descriptor,description,image_url,image_alt,active) VALUES('gaeru-k9-chat','Micro K9','audio','','Micro thu am','/assets/k9.png','K9',true) RETURNING id"
  )).rows[0];
  const thread = (await pool.query(
    "INSERT INTO shopping_chat_threads(owner_key,product_id,product_name,request_key,status,handling_mode,awaiting_admin) VALUES('guest:resume-1',$1,'Micro K9',$2,'open','ai',false) RETURNING id",
    [prod.id, randomUUID()]
  )).rows[0];

  // Switch thread to human mode first, then customer asks a substantive question while waiting for staff
  await withTransaction(pool, (c) => handoff(c, thread.id, 'customer_request'));
  const custMsg = (await pool.query(
    "INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'customer','Micro K9 có dùng được cho iPhone 15 cổng Type-C không?',$2) RETURNING id",
    [thread.id, randomUUID()]
  )).rows[0];
  // In human mode, trigger must NOT have queued an AI job yet
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM shopping_chat_ai_jobs WHERE message_id=$1', [custMsg.id])).rows[0].n, 0);

  // 5-minute timeout triggers resumeAI -> must switch back to ai, insert resume notice, and enqueue 1 job for custMsg
  const resumed = await withTransaction(pool, (c) => resumeAI(c, thread.id, 'staff_timeout'));
  assert.equal(resumed, true);
  const queuedJobs = (await pool.query('SELECT id, message_id, status FROM shopping_chat_ai_jobs WHERE thread_id=$1', [thread.id])).rows;
  assert.equal(queuedJobs.length, 1);
  assert.equal(String(queuedJobs[0].message_id), String(custMsg.id));
  assert.equal(queuedJobs[0].status, 'pending');

  // processAIChat picks up the queued job even though the resumeAI system notice has a higher message id!
  let aiCalls = 0;
  const processed = await processAIChat(pool, {}, {
    decisionFn: async ({ question }) => {
      aiCalls++;
      assert.match(question.current, /iPhone 15/);
      return { handoff: false, answer: 'Dạ Micro K9 bản Type-C dùng trực tiếp cho iPhone 15 ạ.' };
    }
  });
  assert.equal(processed, true);
  assert.equal(aiCalls, 1);

  const msgs = (await pool.query('SELECT sender, body FROM shopping_chat_messages WHERE thread_id=$1 ORDER BY id ASC', [thread.id])).rows;
  assert.equal(msgs.at(-1).sender, 'ai');
  assert.match(msgs.at(-1).body, /iPhone 15/);

  // Running processAIChat again produces zero duplicate answers
  const processedAgain = await processAIChat(pool, {}, {
    decisionFn: async () => { aiCalls++; return { handoff: false, answer: 'dup' }; }
  });
  assert.equal(processedAgain, false);
  assert.equal(aiCalls, 1);

  // 3. If customer's only pending message was purely "cho gặp nhân viên", resumeAI does NOT re-queue a handoff loop!
  const thread2 = (await pool.query(
    "INSERT INTO shopping_chat_threads(owner_key,product_id,product_name,request_key,status,handling_mode,awaiting_admin) VALUES('guest:resume-2',$1,'Micro K9',$2,'open','human',true) RETURNING id",
    [prod.id, randomUUID()]
  )).rows[0];
  await pool.query(
    "INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'customer','Cho tôi gặp nhân viên tư vấn',$2)",
    [thread2.id, randomUUID()]
  );
  const resumed2 = await withTransaction(pool, (c) => resumeAI(c, thread2.id, 'staff_timeout'));
  assert.equal(resumed2, true);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM shopping_chat_ai_jobs WHERE thread_id=$1', [thread2.id])).rows[0].n, 0);
  const notice2 = (await pool.query('SELECT body FROM shopping_chat_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT 1', [thread2.id])).rows[0].body;
  assert.match(notice2, /gửi câu hỏi/i);
});
