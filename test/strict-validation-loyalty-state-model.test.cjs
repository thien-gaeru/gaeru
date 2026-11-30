'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createPglitePool } = require('./helpers/pglite-pool');
const { withTransaction } = require('../src/db');
const { DEFAULT_POLICY, policySchema, earnPoints, redeemPoints, refundPoints } = require('../src/loyalty-api');

test('1000 seeded loyalty state models reconcile committed and rejected money operations', { timeout: 120000 }, async t => {
  const pool = await createPglitePool({ t });
  let operations = 0;
  const distributions = { seeds: 1000, operationCounts: {}, amountMin: Infinity, amountMax: 0, rateMin: Infinity, rateMax: 0, rateBuckets: [0, 0, 0, 0] };
  for (let seed = 1; seed <= 1000; seed++) {
    let state = (Math.imul(seed, 0x9e3779b1) ^ 0x243f6a88) >>> 0;
    const random = max => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % max; };
    const bps = 1 + random(10000), amount = 10000 + random(990001);
    distributions.amountMin = Math.min(distributions.amountMin, amount); distributions.amountMax = Math.max(distributions.amountMax, amount);
    distributions.rateMin = Math.min(distributions.rateMin, bps); distributions.rateMax = Math.max(distributions.rateMax, bps); distributions.rateBuckets[Math.min(3, Math.floor(bps / 2500))]++;
    // Quotient/remainder oracle does not share production's BigInt expression.
    const credits = Math.floor(amount / 10000) * bps + Math.floor((amount % 10000) * bps / 10000);
    const policy = { version: 1, tiers: DEFAULT_POLICY.tiers.map(tier => ({ ...tier, earnBasisPoints: bps })) };
    assert.equal(policySchema.safeParse(policy).success, true);
    await pool.query("INSERT INTO store_settings(setting_key,setting_value) VALUES('loyalty_policy',$1::jsonb) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value", [JSON.stringify(policy)]);
    const customer = (await pool.query("INSERT INTO customers(full_name,email,phone,password_hash) VALUES('Seeded model',$1,'0900000000','synthetic') RETURNING id", ['strict-state-' + seed + '@example.invalid'])).rows[0];
    await pool.query('INSERT INTO customer_loyalty(customer_id,points_balance,lifetime_earned,lifetime_spent) VALUES($1,0,0,0)', [customer.id]);
    const model = { points_balance: 0, lifetime_earned: 0, lifetime_spent: 0, clawback_debt_points: 0 };
    const order = async total => (await pool.query(`INSERT INTO orders(order_number,customer_id,customer_name,email,phone,address,city,payment_method,status,payment_status,subtotal_vnd,total_vnd)
      VALUES($1,$2,'Seeded model','fixture@example.invalid','0900000000','Synthetic','Synthetic','cod','completed','paid',$3,$3) RETURNING id`, [randomUUID(), customer.id, total])).rows[0];
    async function reconcile(label) {
      const actual = (await pool.query('SELECT points_balance,lifetime_earned,lifetime_spent,clawback_debt_points FROM customer_loyalty WHERE customer_id=$1', [customer.id])).rows[0];
      assert.deepEqual(actual, model, 'seed=' + seed + ' step=' + label);
      const ledger = (await pool.query('SELECT COALESCE(SUM(points),0)::int AS net,COUNT(DISTINCT event_key)::int AS unique_events,COUNT(*)::int AS events FROM customer_loyalty_ledger WHERE customer_id=$1', [customer.id])).rows[0];
      assert.equal(ledger.net, model.points_balance, 'ledger conservation seed=' + seed + ' step=' + label);
      assert.equal(ledger.unique_events, ledger.events, 'no duplicate event keys seed=' + seed);
      operations++;
      distributions.operationCounts[label] = (distributions.operationCounts[label] || 0) + 1;
    }
    const earnedOrder = await order(amount), spendOrder = await order(2000000);
    const earnArgs = { customerId: customer.id, orderId: earnedOrder.id, orderTotalVnd: amount };
    const earned = await withTransaction(pool, c => earnPoints(c, earnArgs));
    assert.equal(earned.earnedPoints, credits); model.points_balance += credits; model.lifetime_earned += credits; await reconcile('earn');
    const earnReplay = await withTransaction(pool, c => earnPoints(c, earnArgs));
    assert.equal(earnReplay.existing, true); assert.equal(earnReplay.earnedPoints, credits); await reconcile('earn replay');
    const spent = 1 + random(credits), redeemArgs = { customerId: customer.id, orderId: spendOrder.id, pointsToRedeem: spent, orderTotalVnd: 2000000 };
    const redeemed = await withTransaction(pool, c => redeemPoints(c, redeemArgs));
    assert.equal(redeemed.redeemedPoints, spent); model.points_balance -= spent; model.lifetime_spent += spent; await reconcile('redeem');
    const redeemReplay = await withTransaction(pool, c => redeemPoints(c, redeemArgs));
    assert.equal(redeemReplay.existing, true); assert.equal(redeemReplay.redeemedPoints, spent); await reconcile('redeem replay');
    const rejectedOrder = await order(2000000000);
    await assert.rejects(withTransaction(pool, c => redeemPoints(c, { customerId: customer.id, orderId: rejectedOrder.id, pointsToRedeem: model.points_balance + 1, orderTotalVnd: 2000000000 })), error => error.status === 409);
    await reconcile('insufficient balance rollback');
    const refunded = await withTransaction(pool, c => refundPoints(c, { customerId: customer.id, orderId: spendOrder.id }));
    assert.equal(refunded.refundedRedeem, spent); model.points_balance += spent; model.lifetime_spent -= spent; await reconcile('refund redeemed points');
    const refundReplay = await withTransaction(pool, c => refundPoints(c, { customerId: customer.id, orderId: spendOrder.id }));
    assert.equal(refundReplay.refundedRedeem, 0); await reconcile('refund replay');
    const noop = await withTransaction(pool, c => redeemPoints(c, { customerId: customer.id, orderId: rejectedOrder.id, pointsToRedeem: 0, orderTotalVnd: 2000000000 }));
    assert.equal(noop.redeemedPoints, 0); await reconcile('zero redeem');
    // A real transaction abort after a successful mutation must restore both
    // balances and ledger rows; the rejection is deliberately outside product code.
    const abortedOrder = await order(2000000);
    await assert.rejects(withTransaction(pool, async c => {
      await redeemPoints(c, { customerId: customer.id, orderId: abortedOrder.id, pointsToRedeem: 1, orderTotalVnd: 2000000 });
      throw Object.assign(Error('Synthetic transaction cancellation'), { code: 'STRICT_SYNTHETIC_ABORT' });
    }), error => error.code === 'STRICT_SYNTHETIC_ABORT');
    await reconcile('transaction cancellation rollback');
  }
  assert.equal(operations, 9000);
  assert.equal(Object.keys(distributions.operationCounts).length, 9);
  assert.ok(Object.values(distributions.operationCounts).every(count => count === 1000));
  t.diagnostic('Seeds 1..1000; each of9 operation/model/ledger invariants executes1000 cases; actual production functions and PGlite SQL; no external services. Bounded deterministic state models, not exhaustive proof.');
  t.diagnostic(JSON.stringify(distributions));
});
