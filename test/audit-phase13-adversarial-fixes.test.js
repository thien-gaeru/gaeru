'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const { createPglitePool } = require('./helpers/pglite-pool');
const { earnPoints } = require('../src/loyalty-api');
const { createReadinessMiddleware } = require('../src/lib/readiness-gate');

const ROOT = path.resolve(__dirname, '..');

test('Adversarial Fix #1 & MoMo transId=0: order DELETE with loyalty ledger row succeeds while tampering fails; duplicate transId=0 allowed while non-zero duplicate blocked', async (t) => {
  const pool = await createPglitePool({ migrate: true, t });

  const cust = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, password_hash)
     VALUES ('Adv Loyalty', 'adv-loyalty@example.com', '0912340001', 'hash') RETURNING id`
  )).rows[0];
  const ord = (await pool.query(
    `INSERT INTO orders (order_number, customer_id, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES ('GR-ADV-LOY-1', $1, 'Adv Loyalty', 'adv-loyalty@example.com', '0912340001', '1 Le Loi', 'Hà Nội', 500000, 0, 500000, 'cod', 'paid', 'completed') RETURNING id`,
    [cust.id]
  )).rows[0];

  const earned = await earnPoints(pool, { customerId: cust.id, orderId: ord.id, orderTotalVnd: 500000 });
  assert.ok(earned.earnedPoints > 0, 'Completed paid non-returned order earns points');

  // Direct tampering UPDATE on customer_loyalty_ledger MUST still fail
  await assert.rejects(
    () => pool.query("UPDATE customer_loyalty_ledger SET points = 999999 WHERE order_id = $1", [ord.id]),
    /append-only/i
  );

  // Deleting the order triggers FK ON DELETE SET NULL on customer_loyalty_ledger.order_id — MUST succeed!
  await pool.query("DELETE FROM orders WHERE id = $1", [ord.id]);
  const ledRow = (await pool.query("SELECT order_id, points FROM customer_loyalty_ledger WHERE customer_id = $1", [cust.id])).rows[0];
  assert.equal(ledRow.order_id, null, 'Ledger row preserved with order_id = NULL after order deletion');
  assert.equal(Number(ledRow.points), earned.earnedPoints);

  // MoMo failed/cancelled sentinel transId = '0' MUST be allowed across multiple orders
  const ordA = (await pool.query(
    `INSERT INTO orders (order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES ('GR-ADV-MOMO-A', 'A', 'a@example.com', '0912340002', 'HN', 'Hà Nội', 200000, 0, 200000, 'momo', 'pending', 'cancelled') RETURNING id`
  )).rows[0];
  const ordB = (await pool.query(
    `INSERT INTO orders (order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES ('GR-ADV-MOMO-B', 'B', 'b@example.com', '0912340003', 'HN', 'Hà Nội', 200000, 0, 200000, 'momo', 'pending', 'cancelled') RETURNING id`
  )).rows[0];

  await pool.query(
    `INSERT INTO payment_attempts (order_id, provider, transaction_ref, amount_vnd, status, provider_transaction_id, expires_at)
     VALUES ($1, 'momo', 'REF-MOMO-A', 200000, 'failed', '0', now() + interval '1 hour')`,
    [ordA.id]
  );
  await pool.query(
    `INSERT INTO payment_attempts (order_id, provider, transaction_ref, amount_vnd, status, provider_transaction_id, expires_at)
     VALUES ($1, 'momo', 'REF-MOMO-B', 200000, 'failed', '0', now() + interval '1 hour')`,
    [ordB.id]
  );
  // Real duplicate non-zero provider_transaction_id MUST still be blocked with 23505
  await pool.query(
    `INSERT INTO payment_attempts (order_id, provider, transaction_ref, amount_vnd, status, provider_transaction_id, expires_at)
     VALUES ($1, 'momo', 'REF-MOMO-A2', 200000, 'failed', '9876543210', now() + interval '1 hour')`,
    [ordA.id]
  );
  await assert.rejects(
    () => pool.query(
      `INSERT INTO payment_attempts (order_id, provider, transaction_ref, amount_vnd, status, provider_transaction_id, expires_at)
       VALUES ($1, 'momo', 'REF-MOMO-B2', 200000, 'failed', '9876543210', now() + interval '1 hour')`,
      [ordB.id]
    ),
    (err) => err.code === '23505'
  );
});

test('Adversarial Fix #6: earnPoints refuses to mint loyalty points for returned or cancelled orders', async (t) => {
  const pool = await createPglitePool({ migrate: true, t });
  const cust = (await pool.query(
    `INSERT INTO customers (full_name, email, phone, password_hash)
     VALUES ('Returned Buyer', 'ret-buyer@example.com', '0912340009', 'hash') RETURNING id`
  )).rows[0];
  const ord = (await pool.query(
    `INSERT INTO orders (order_number, customer_id, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status, return_completed_at)
     VALUES ('GR-ADV-RET-1', $1, 'Returned Buyer', 'ret-buyer@example.com', '0912340009', '1 Le Loi', 'Hà Nội', 1000000, 0, 1000000, 'cod', 'paid', 'completed', now()) RETURNING id`,
    [cust.id]
  )).rows[0];

  const res = await earnPoints(pool, { customerId: cust.id, orderId: ord.id, orderTotalVnd: 1000000 });
  assert.equal(res.earnedPoints, 0, 'Returned order must never earn loyalty points');
  const cnt = (await pool.query("SELECT count(*)::int AS c FROM customer_loyalty_ledger WHERE order_id = $1", [ord.id])).rows[0].c;
  assert.equal(cnt, 0);
});

test('Adversarial Fix #4: /readyz?fresh=1 ignores remote/proxied bypass attempts and coalesces concurrent probes', async (t) => {
  let probeCalls = 0;
  const app = express();
  app.use(createReadinessMiddleware({
    dbProbe: async () => {
      probeCalls++;
      await new Promise((r) => setTimeout(r, 40));
      return true;
    },
    dbProbeCacheMs: 5000
  }));
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // 10 concurrent /readyz calls coalesce into exactly 1 DB probe
  const batch = await Promise.all(Array.from({ length: 10 }, () => fetch(`${base}/readyz`)));
  assert.ok(batch.every((r) => r.status === 200));
  assert.equal(probeCalls, 1, `Expected 1 coalesced DB probe, got ${probeCalls}`);

  // Proxied caller (CF-Connecting-IP) attempting ?fresh=1 MUST hit cache (0 extra DB probes)
  const proxiedFresh = await fetch(`${base}/readyz?fresh=1`, {
    headers: { 'CF-Connecting-IP': '203.0.113.9', 'X-GAERU-Probe-Fresh': '1' }
  });
  assert.equal(proxiedFresh.status, 200);
  assert.equal(probeCalls, 1, 'Proxied ?fresh=1 must not bypass readiness DB cache');

  // Direct loopback caller without forwarding headers CAN force fresh probe
  const localFresh = await fetch(`${base}/readyz?fresh=1`);
  assert.equal(localFresh.status, 200);
  assert.equal(probeCalls, 2);
});

test('Adversarial Fix #2, #5 & #7: LF line endings on Python/Shell/Cron/Logrotate/Mi6 HTML & hardened backup/deploy invariants', () => {
  for (const rel of [
    'scripts/pty_helper.py',
    'infra/mi6/admin/public/index.html',
    'infra/mi6/cron/gaeru-backups',
    'infra/mi6/logrotate/gaeru-custom',
    'scripts/mi6-backup/gaeru-gpg-common.sh',
    'scripts/mi6-backup/gaeru-pg-backup.sh',
    'scripts/mi6-backup/gaeru-full-restore.sh'
  ]) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(content.includes('\r'), false, `${rel} must use pure LF line endings`);
  }

  const cronTxt = fs.readFileSync(path.join(ROOT, 'infra/mi6/cron/gaeru-backups'), 'utf8');
  assert.match(cronTxt, /gaeru-full-restore\.sh --verify\b/);
  assert.doesNotMatch(cronTxt, /--verify-only/);

  const pgSh = fs.readFileSync(path.join(ROOT, 'scripts/mi6-backup/gaeru-pg-backup.sh'), 'utf8');
  assert.match(pgSh, /GAERU_GPG_STAGE_ONLY=1 gaeru_gpg_encrypt_stream "\$OUT_GPG"/);
  assert.match(pgSh, /gaeru_gpg_commit_staged "\$OUT_GPG"/);

  const syncPs1 = fs.readFileSync(path.join(ROOT, 'scripts/sync-to-mi6.ps1'), 'utf8');
  assert.match(syncPs1, /tar -tzf "\$CODE_TAR"/);
  assert.match(syncPs1, /tar -tzf "\$GIT_TAR"/);
  const releaseLifecycle = fs.readFileSync(path.join(ROOT, 'scripts/mi6-release-lifecycle.sh'), 'utf8');
  assert.match(syncPs1, /Replace\("__LIFECYCLE_HELPERS__", \$lifecycle\)/);
  assert.match(releaseLifecycle, /--unlink-first/);
  assert.match(syncPs1, /sync_host_file "\$RELEASE_DIR\/infra\/mi6\/admin\/server\.js"/);
  assert.doesNotMatch(syncPs1, /chown www-data:www-data "\$\{f\}\.lf\.\$\$"/);
});
