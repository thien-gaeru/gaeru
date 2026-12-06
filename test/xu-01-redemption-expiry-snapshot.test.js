'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase } = require('../src/migrate');
const {
  earnPoints,
  redeemPoints,
  refundPoints,
  previewEarnClawback,
  resolveRedemptionExpiry,
  classifyRedemptionRefundExpiry
} = require('../src/loyalty-api');
const { withTransaction } = require('../src/db');

async function createPool(t) {
  const db = await PGlite.create();
  t.after(() => db.close());
  async function rawQuery(sql, values) {
    const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
  }
  const pool = {
    query: rawQuery,
    async connect() {
      return { query: rawQuery, release() {} };
    }
  };
  await migrateDatabase(pool);
  return pool;
}

test('XU-01: resolveRedemptionExpiry and classifyRedemptionRefundExpiry handle active, expired, boundary, invalid, and missing snapshots', () => {
  const nowMs = Date.parse('2026-12-07T00:00:00.000Z');
  assert.deepEqual(
    resolveRedemptionExpiry([{ calculation_snapshot: { version: 2, kind: 'redeem', expiryAtRedemption: '2026-12-06T23:59:59.999Z' } }], nowMs),
    { state: 'expired', expiryAt: '2026-12-06T23:59:59.999Z', source: 'redemption_snapshot' }
  );
  assert.deepEqual(
    resolveRedemptionExpiry([{ calculation_snapshot: { version: 2, kind: 'redeem', expiryAtRedemption: '2026-12-07T00:00:00.000Z' } }], nowMs),
    { state: 'expired', expiryAt: '2026-12-07T00:00:00.000Z', source: 'redemption_snapshot' }
  );
  assert.deepEqual(
    resolveRedemptionExpiry([{ calculation_snapshot: { version: 2, kind: 'redeem', expiryAtRedemption: '2026-12-07T00:00:00.001Z' } }], nowMs),
    { state: 'active', expiryAt: '2026-12-07T00:00:00.001Z', source: 'redemption_snapshot' }
  );
  assert.deepEqual(
    resolveRedemptionExpiry([{ calculation_snapshot: { version: 2, kind: 'redeem', expiryAtRedemption: 'not-a-date' } }], nowMs),
    { state: 'unknown', expiryAt: null, source: 'invalid_snapshot' }
  );
  assert.deepEqual(
    resolveRedemptionExpiry([{ calculation_snapshot: null }], nowMs),
    { state: 'unknown', expiryAt: null, source: 'missing_snapshot' }
  );

  // Snapshot MUST win even when current account expiry was pushed +12m by a newer earn!
  const snapshotExpired = resolveRedemptionExpiry([{ calculation_snapshot: { version: 2, kind: 'redeem', expiryAtRedemption: '2026-12-01T00:00:00.000Z' } }], nowMs);
  const decision = classifyRedemptionRefundExpiry({
    redeemResolution: snapshotExpired,
    originalExpiresAt: '2027-12-05T00:00:00.000Z',
    nowMs
  });
  assert.equal(decision.pastOriginalExpiry, true);
  assert.equal(decision.state, 'expired');
  assert.equal(decision.source, 'redemption_snapshot');
});

test('XU-01 (XU-T01/T03/T04/T14): redeemPoints captures immutable expiryAtRedemption snapshot; newer earn does not mask expired original redemption or shorten wallet expiry', async (t) => {
  const pool = await createPool(t);
  const cust = (await pool.query(
    "INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at) VALUES('xu01@example.test','Khách XU01','0907778899','x',true,now()) RETURNING id"
  )).rows[0];

  // Wallet has 100,000 Xu expiring in 20 days
  const initialExpiry = new Date(Date.now() + 20 * 86400000);
  await pool.query(
    'INSERT INTO customer_loyalty(customer_id, points_balance, lifetime_earned, expires_at) VALUES($1, 100000, 100000, $2)',
    [cust.id, initialExpiry.toISOString()]
  );

  const ordA = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-XU01-A', $1, 'Khách XU01', 'xu01@example.test', '0907778899', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 300000, 0, 200000) RETURNING id`,
    [cust.id]
  )).rows[0];

  // Redeem 100,000 Xu on Order A -> snapshot MUST capture initialExpiry
  await withTransaction(pool, async (client) => {
    const res = await redeemPoints(client, {
      customerId: cust.id,
      orderId: ordA.id,
      pointsToRedeem: 100000,
      orderTotalVnd: 300000,
      actor: { username: 'customer' }
    });
    assert.equal(res.redeemedPoints, 100000);
  });

  const redeemLedger = (await pool.query(
    "SELECT calculation_snapshot FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'redeem'",
    [ordA.id]
  )).rows[0];
  assert.equal(redeemLedger.calculation_snapshot.version, 2);
  assert.equal(redeemLedger.calculation_snapshot.kind, 'redeem');
  assert.equal(redeemLedger.calculation_snapshot.redeemedPoints, 100000);
  assert.ok(Math.abs(Date.parse(redeemLedger.calculation_snapshot.expiryAtRedemption) - initialExpiry.getTime()) < 2000);

  // Now test a historical order whose redemption snapshot recorded an expiry that has already passed (5 days ago),
  // while the customer subsequently earned fresh Xu on Order B pushing wallet expiry to +12 months!
  const ordExpired = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-XU01-PAST', $1, 'Khách XU01', 'xu01@example.test', '0907778899', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 300000, 0, 200000) RETURNING id`,
    [cust.id]
  )).rows[0];
  const pastExpiryIso = new Date(Date.now() - 5 * 86400000).toISOString();
  await pool.query(
    `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key, calculation_snapshot)
     VALUES($1, $2, 'redeem', -80000, 0, 'Past-expiry redemption', $3, $4::jsonb)`,
    [cust.id, ordExpired.id, `redeem:${ordExpired.id}`, JSON.stringify({
      version: 2, kind: 'redeem', redeemedPoints: 80000, expiryAtRedemption: pastExpiryIso,
      redeemedAt: new Date(Date.now() - 30 * 86400000).toISOString(), policyVersion: 'gaeru-xu-1b-2a-3a-20261207'
    })]
  );

  const ordB = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-XU01-B', $1, 'Khách XU01', 'xu01@example.test', '0907778899', '12 Le Loi', 'Hà Nội', 'cod', 'paid', 'completed', 1000000, 0, 1000000) RETURNING id`,
    [cust.id]
  )).rows[0];

  await withTransaction(pool, async (client) => {
    await earnPoints(client, { customerId: cust.id, orderId: ordB.id, orderTotalVnd: 1000000, actor: { username: 'sys' } });
  });

  // Verify ordExpired's snapshot was NEVER mutated by Order B's earn
  const snapAfterEarn = (await pool.query(
    "SELECT calculation_snapshot FROM customer_loyalty_ledger WHERE order_id = $1 AND type = 'redeem'",
    [ordExpired.id]
  )).rows[0].calculation_snapshot;
  assert.equal(snapAfterEarn.expiryAtRedemption, pastExpiryIso);

  const walletBeforeRefund = (await pool.query('SELECT points_balance, expires_at FROM customer_loyalty WHERE customer_id = $1', [cust.id])).rows[0];
  const longExpiryMs = Date.parse(walletBeforeRefund.expires_at);
  assert.ok(longExpiryMs > Date.now() + 300 * 86400000, 'Wallet should have ~12m expiry from Order B earn');

  // Preview MUST accurately detect original redemption expiry already passed via redemption_snapshot
  const preview = await previewEarnClawback(pool, { customerId: cust.id, orderId: ordExpired.id, lock: false });
  assert.equal(preview.redeemRefundPastExpiry, true);
  assert.equal(preview.redeemRefundExpiryState, 'expired');
  assert.equal(preview.redeemRefundExpirySource, 'redemption_snapshot');

  // Refund ordExpired -> MUST flag graceExtended30Days=true from snapshot AND NEVER shorten wallet's longer 12m expiry!
  const refundRes = await withTransaction(pool, async (client) => {
    return await refundPoints(client, { customerId: cust.id, orderId: ordExpired.id, actor: { username: 'owner' } });
  });
  assert.equal(refundRes.refundedRedeem, 80000);
  assert.equal(refundRes.graceExtended30Days, true);
  assert.equal(refundRes.redeemRefundExpiryState, 'expired');
  assert.equal(refundRes.redeemRefundExpirySource, 'redemption_snapshot');

  const walletAfterRefund = (await pool.query('SELECT points_balance, expires_at FROM customer_loyalty WHERE customer_id = $1', [cust.id])).rows[0];
  assert.equal(walletAfterRefund.points_balance, Number(walletBeforeRefund.points_balance) + 80000);
  assert.ok(Date.parse(walletAfterRefund.expires_at) >= longExpiryMs - 1000, 'Active longer wallet expiry must NEVER be shortened');
});

test('XU-01 (XU-T01/T04): active snapshot expiry does not resurrect +12m; expired snapshot with <30d wallet expiry bumps to >=30 days', async (t) => {
  const pool = await createPool(t);
  const cust = (await pool.query(
    "INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at) VALUES('xu01b@example.test','Khách XU01B','0907778800','x',true,now()) RETURNING id"
  )).rows[0];

  // Case 1: Active original expiry 45 days from now, wallet currently has NULL expiry (0 balance)
  const active45d = new Date(Date.now() + 45 * 86400000);
  await pool.query(
    'INSERT INTO customer_loyalty(customer_id, points_balance, lifetime_earned, expires_at) VALUES($1, 50000, 50000, $2)',
    [cust.id, active45d.toISOString()]
  );
  const ord1 = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-XU01B-1', $1, 'Khách XU01B', 'xu01b@example.test', '0907778800', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 200000, 0, 150000) RETURNING id`,
    [cust.id]
  )).rows[0];
  await withTransaction(pool, (client) => redeemPoints(client, { customerId: cust.id, orderId: ord1.id, pointsToRedeem: 50000, orderTotalVnd: 200000 }));
  await pool.query('UPDATE customer_loyalty SET expires_at = NULL WHERE customer_id = $1', [cust.id]);

  const ref1 = await withTransaction(pool, (client) => refundPoints(client, { customerId: cust.id, orderId: ord1.id }));
  assert.equal(ref1.graceExtended30Days, false);
  assert.equal(ref1.redeemRefundExpiryState, 'active');
  const w1 = (await pool.query('SELECT expires_at FROM customer_loyalty WHERE customer_id = $1', [cust.id])).rows[0];
  const diffDays1 = (Date.parse(w1.expires_at) - Date.now()) / 86400000;
  assert.ok(diffDays1 >= 44 && diffDays1 <= 46, `Expected ~45d preserved expiry (not +12m), got ${diffDays1.toFixed(1)}d`);

  // Case 2: Expired snapshot + wallet currently has shorter 10-day expiry -> MUST bump to >= 30 days
  const ord2 = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd)
     VALUES('GR-XU01B-2', $1, 'Khách XU01B', 'xu01b@example.test', '0907778800', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 200000, 0, 150000) RETURNING id`,
    [cust.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key, calculation_snapshot)
     VALUES($1, $2, 'redeem', -20000, 30000, 'Expired redemption', $3, $4::jsonb)`,
    [cust.id, ord2.id, `redeem:${ord2.id}`, JSON.stringify({
      version: 2, kind: 'redeem', redeemedPoints: 20000,
      expiryAtRedemption: new Date(Date.now() - 2 * 86400000).toISOString(),
      redeemedAt: new Date(Date.now() - 40 * 86400000).toISOString(), policyVersion: 'gaeru-xu-1b-2a-3a-20261207'
    })]
  );
  await pool.query("UPDATE customer_loyalty SET points_balance = 30000, expires_at = now() + interval '10 days' WHERE customer_id = $1", [cust.id]);

  const ref2 = await withTransaction(pool, (client) => refundPoints(client, { customerId: cust.id, orderId: ord2.id }));
  assert.equal(ref2.graceExtended30Days, true);
  const w2 = (await pool.query('SELECT expires_at FROM customer_loyalty WHERE customer_id = $1', [cust.id])).rows[0];
  const diffDays2 = (Date.parse(w2.expires_at) - Date.now()) / 86400000;
  assert.ok(diffDays2 >= 29.5 && diffDays2 <= 30.5, `Expected >=30d grace window, got ${diffDays2.toFixed(1)}d`);
});
