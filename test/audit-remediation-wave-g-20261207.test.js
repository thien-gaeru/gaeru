const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const { PGlite } = require('@electric-sql/pglite');
const { createApp } = require('../src/app');
const { migrateDatabase } = require('../src/migrate');
const { processEmailQueue, audience } = require('../src/email-marketing');

async function createTestPool(t) {
  const db = await PGlite.create();
  let queue = Promise.resolve();
  const rawQuery = async (sql, values) => {
    const res = !values && typeof sql === 'string' && sql.includes(';')
      ? (await db.exec(sql)).at(-1)
      : await db.query(sql, values);
    const rows = res?.rows || [];
    return { ...res, rows, rowCount: res?.affectedRows ?? rows.length };
  };
  const pool = {
    query: (sql, values) => {
      const next = queue.then(() => rawQuery(sql, values));
      queue = next.catch(() => {});
      return next;
    },
    connect: async () => {
      let release;
      const myTurn = queue;
      queue = queue.then(() => new Promise((r) => { release = r; }));
      await myTurn;
      let released = false;
      return {
        query: (sql, values) => rawQuery(sql, values),
        release: () => {
          if (!released) {
            released = true;
            release();
          }
        }
      };
    },
    end: () => db.close()
  };
  await migrateDatabase(pool);
  t.after(() => db.close());
  return pool;
}

test('EMAIL-UNSUB-01 & EMAIL-CONSENT-01: durable unsubscribe survives archiving/cascade delete, GET confirm never auto-subscribes, unsubscribe invalidates stale confirm tokens, and non-unsub suppressions stay protected', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const messages = [];
  const mailer = {
    sendMail: async (msg) => {
      messages.push(msg);
      return { accepted: [msg.to], rejected: [] };
    }
  };
  const config = {
    NODE_ENV: 'test',
    SESSION_SECRET: randomBytes(48).toString('hex'),
    ADMIN_USERNAME: 'waveg-owner',
    ADMIN_PASSWORD_HASH: bcrypt.hashSync('WaveG-Owner-2026!', 4),
    PUBLIC_BASE_URL: 'https://gaeru.test',
    smtp: {
      host: 'smtp.invalid',
      port: 465,
      secure: true,
      user: 'test',
      password: 'not-real',
      from: 'marketing@gaeru.test',
      publicBaseUrl: 'https://gaeru.test',
      dailyLimit: 2
    }
  };
  const app = createApp({ config, pool, customerMailer: mailer, sessionStore: new session.MemoryStore() });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';
  let csrf = '';
  async function api(urlPath, method = 'GET', body, withCsrf = true) {
    const r = await fetch(base + urlPath, {
      method,
      headers: {
        Cookie: cookie,
        ...(withCsrf ? { 'X-CSRF-Token': csrf } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (data.csrfToken) csrf = data.csrfToken;
    return { status: r.status, data };
  }

  // Login admin
  await api('/api/csrf');
  assert.equal((await api('/api/auth/login', 'POST', { username: 'waveg-owner', password: 'WaveG-Owner-2026!' })).status, 200);

  // Seed two subscribed recipients
  await pool.query(`
    INSERT INTO marketing_email_subscriptions(email, status, consent_source, consent_version, consent_at, confirmed_at)
    VALUES
      ('alice-waveg@example.test', 'subscribed', 'web_footer', 'v2026.11', now() - interval '1 hour', now() - interval '1 hour'),
      ('bob-waveg@example.test', 'subscribed', 'web_footer', 'v2026.11', now() - interval '1 hour', now() - interval '1 hour')
  `);

  // Create, schedule, and send campaign #1 to Alice & Bob (exactly hitting dailyLimit = 2!)
  const draft = {
    title: 'Wave G Campaign #1',
    subject: 'Ưu đãi tháng 12 GAERU',
    body: 'Nội dung bản tin thử nghiệm Wave G cho khách đã xác nhận.',
    sources: ['subscribers'],
    scheduledAt: new Date(Date.now() + 3600000).toISOString(),
    ratePerMinute: 12
  };
  const camp = (await api('/api/gaeru_ceo/marketing/emails', 'POST', { data: draft })).data.item;
  assert.equal((await api(`/api/gaeru_ceo/marketing/emails/${camp.id}/schedule`, 'POST', {
    version: 1,
    confirmation: 'SCHEDULE_EMAILS',
    expectedCount: 2
  })).status, 200);

  // Send both emails (separating next_send_at to deliver both in 2 ticks)
  await pool.query("UPDATE marketing_email_campaigns SET scheduled_at = now() - interval '1 minute' WHERE id = $1", [camp.id]);
  await processEmailQueue(pool, config, mailer);
  await pool.query("UPDATE marketing_email_campaigns SET next_send_at = now() - interval '1 second' WHERE id = $1", [camp.id]);
  await processEmailQueue(pool, config, mailer);
  assert.equal(messages.length, 2);

  // Bonus check: even though sentToday === dailyLimit (2/2), calling processEmailQueue MUST still close the finished campaign!
  await processEmailQueue(pool, config, mailer);
  assert.equal(
    (await pool.query('SELECT status FROM marketing_email_campaigns WHERE id = $1', [camp.id])).rows[0].status,
    'completed',
    'completed campaign with 0 pending recipients must close even when daily quota is reached'
  );

  const aliceMsg = messages.find((m) => m.to === 'alice-waveg@example.test');
  const bobMsg = messages.find((m) => m.to === 'bob-waveg@example.test');
  const aliceUnsubPath = new URL(aliceMsg.headers['List-Unsubscribe'].slice(1, -1)).pathname;
  const bobUnsubPath = new URL(bobMsg.headers['List-Unsubscribe'].slice(1, -1)).pathname;

  // --- EMAIL-UNSUB-01 (Part A): Admin deletes sent campaign -> archived (hidden from list) AND Alice's old unsubscribe link STILL WORKS! ---
  const archiveRes = await api(`/api/gaeru_ceo/marketing/emails/${camp.id}`, 'DELETE');
  assert.equal(archiveRes.status, 200);
  assert.equal(archiveRes.data.archived, true);
  const listAfterArchive = (await api('/api/gaeru_ceo/marketing/emails')).data.campaigns;
  assert.equal(listAfterArchive.some((c) => c.id === camp.id), false, 'archived campaign hidden from active list');

  assert.equal((await fetch(base + aliceUnsubPath)).status, 200, 'Alice GET unsubscribe link works after archive');
  assert.equal((await fetch(base + aliceUnsubPath, { method: 'POST' })).status, 200, 'Alice POST unsubscribe works after archive');
  assert.deepEqual(await audience(pool, ['subscribers']), ['bob-waveg@example.test']);

  // --- EMAIL-UNSUB-01 (Part B): Even if campaign & recipients are hard-deleted via CASCADE, Bob's durable token STILL WORKS! ---
  await pool.query('DELETE FROM marketing_email_campaigns WHERE id = $1', [camp.id]);
  assert.equal((await pool.query('SELECT count(*)::int AS c FROM marketing_email_recipients WHERE campaign_id = $1', [camp.id])).rows[0].c, 0);
  assert.equal((await fetch(base + bobUnsubPath)).status, 200, 'Bob GET unsubscribe still works via durable token table');
  assert.equal((await fetch(base + bobUnsubPath, { method: 'POST', headers: { 'List-Unsubscribe': 'One-Click' } })).status, 200);
  assert.deepEqual(await audience(pool, ['subscribers']), [], 'Bob is unsubscribed and excluded from future campaigns');

  // --- EMAIL-CONSENT-01: GET /confirm/:token never auto-subscribes, stale token invalidated by unsubscribe, fresh re-opt-in allowed, admin_block preserved ---
  const reOptInRes = await api('/api/marketing-email/subscribe', 'POST', {
    email: 'alice-waveg@example.test',
    consent: true,
    source: 'web_footer'
  });
  assert.equal(reOptInRes.status, 200);
  const confirmMail1 = messages.filter((m) => m.to === 'alice-waveg@example.test' && m.subject.includes('Xác nhận')).at(-1);
  assert.ok(confirmMail1);
  const staleConfirmToken = confirmMail1.text.match(/\/confirm\/([a-f0-9]{64})/)[1];

  // Link scanner opens GET /confirm/:token -> MUST NOT subscribe or delete suppression!
  const scannerGet = await fetch(`${base}/api/marketing-email/confirm/${staleConfirmToken}`);
  assert.equal(scannerGet.status, 200);
  const scannerHtml = await scannerGet.text();
  assert.ok(scannerHtml.includes('<form method="post">'));
  assert.equal(
    (await pool.query("SELECT status FROM marketing_email_subscriptions WHERE email='alice-waveg@example.test'")).rows[0].status,
    'pending',
    'GET /confirm/:token must NOT auto-subscribe'
  );
  assert.equal(
    (await pool.query("SELECT count(*)::int AS c FROM marketing_email_suppressions WHERE email='alice-waveg@example.test'")).rows[0].c,
    1,
    'GET /confirm/:token must NOT remove suppression'
  );

  // Alice clicks unsubscribe again BEFORE confirming -> invalidates staleConfirmToken!
  assert.equal((await fetch(base + aliceUnsubPath, { method: 'POST' })).status, 200);
  assert.equal(
    (await pool.query("SELECT confirmation_token_hash FROM marketing_email_subscriptions WHERE email='alice-waveg@example.test'")).rows[0].confirmation_token_hash,
    null,
    'unsubscribe MUST clear pending confirmation_token_hash'
  );

  // Stale confirmation link is now rejected on BOTH GET and POST!
  assert.equal((await fetch(`${base}/api/marketing-email/confirm/${staleConfirmToken}`)).status, 400);
  assert.equal((await fetch(`${base}/api/marketing-email/confirm/${staleConfirmToken}`, { method: 'POST' })).status, 400);
  assert.equal(
    (await pool.query("SELECT status FROM marketing_email_subscriptions WHERE email='alice-waveg@example.test'")).rows[0].status,
    'unsubscribed',
    'stale confirmation token MUST NOT override newer unsubscribe'
  );

  // Brand-new confirmed re-subscription AFTER unsubscribe IS allowed!
  // Age the previous opt_in_requested event > 5 minutes to bypass mail-bombing cooldown
  await pool.query("UPDATE marketing_email_consent_events SET created_at = now() - interval '10 minutes' WHERE email='alice-waveg@example.test'");
  const freshSubRes = await api('/api/marketing-email/subscribe', 'POST', {
    email: 'alice-waveg@example.test',
    consent: true,
    source: 'web_footer'
  });
  assert.equal(freshSubRes.status, 200);
  const confirmMail2 = messages.filter((m) => m.to === 'alice-waveg@example.test' && m.subject.includes('Xác nhận')).at(-1);
  const freshToken = confirmMail2.text.match(/\/confirm\/([a-f0-9]{64})/)[1];
  assert.notEqual(freshToken, staleConfirmToken);

  const postConfirm = await fetch(`${base}/api/marketing-email/confirm/${freshToken}`, { method: 'POST' });
  assert.equal(postConfirm.status, 200);
  assert.deepEqual(await audience(pool, ['subscribers']), ['alice-waveg@example.test']);
  // Single-use: repeating POST with the same consumed token returns 400
  assert.equal((await fetch(`${base}/api/marketing-email/confirm/${freshToken}`, { method: 'POST' })).status, 400);

  // Non-self-unsubscribe suppression (admin_block / hard_bounce) is NEVER cleared by public subscribe/confirm!
  await pool.query("INSERT INTO marketing_email_suppressions(email, reason) VALUES('blocked-admin@example.test', 'admin_block') ON CONFLICT(email) DO UPDATE SET reason='admin_block'");
  const msgCountBeforeBlocked = messages.length;
  const blockedSub = await api('/api/marketing-email/subscribe', 'POST', {
    email: 'blocked-admin@example.test',
    consent: true,
    source: 'web_footer'
  });
  assert.equal(blockedSub.status, 200);
  assert.equal(messages.length, msgCountBeforeBlocked, 'admin_block suppressed email must not receive opt-in confirmation');
  assert.equal(
    (await pool.query("SELECT reason FROM marketing_email_suppressions WHERE email='blocked-admin@example.test'")).rows[0].reason,
    'admin_block'
  );
});
