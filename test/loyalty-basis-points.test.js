'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createPglitePool } = require('./helpers/pglite-pool');
const { withTransaction } = require('../src/db');
const { earnPoints, redeemPoints, refundPoints, DEFAULT_POLICY, policySchema } = require('../src/loyalty-api');

// Independent oracle: each product stays below 2^53 for a schema-valid order.
function exactPoints(amount, basisPoints) {
  return Math.floor(amount / 10000) * basisPoints
    + Math.floor((amount % 10000) * basisPoints / 10000);
}

test('integer policy basis points remain exact in the persisted loyalty ledger', { timeout: 120000 }, async t => {
  const pool = await createPglitePool({ t });
  let fixtureNumber = 0;
  async function customer({ balance = 0, lifetime = 0, tier = 'bronze' } = {}) {
    const email = `basis-points-${++fixtureNumber}@example.invalid`;
    const id = (await pool.query(
      `INSERT INTO customers(full_name,email,phone,password_hash)
       VALUES('Basis points fixture',$1,'0000000000','synthetic') RETURNING id`, [email]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO customer_loyalty(customer_id,points_balance,lifetime_earned,tier)
       VALUES($1,$2,$3,$4)`, [id, balance, lifetime, tier]
    );
    return id;
  }
  async function order(customerId, amount = 10000) {
    return (await pool.query(
      `INSERT INTO orders(order_number,customer_id,customer_name,email,phone,address,city,
                          payment_method,status,payment_status,subtotal_vnd,total_vnd)
       VALUES($1,$2,'Basis points fixture','basis-points@example.invalid','0000000000',
              'Synthetic','Synthetic','cod','completed','paid',$3,$3) RETURNING id,order_number`,
      [randomUUID(), customerId, amount]
    )).rows[0];
  }
  async function policy(basisPoints) {
    const value = { version: 1, tiers: DEFAULT_POLICY.tiers.map(tier => ({ ...tier, earnBasisPoints: basisPoints })) };
    assert.equal(policySchema.safeParse(value).success, true);
    await pool.query(
      `INSERT INTO store_settings(setting_key,setting_value) VALUES('loyalty_policy',$1::jsonb)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value`, [JSON.stringify(value)]
    );
  }
  const earn = args => withTransaction(pool, client => earnPoints(client, args));
  const state = async customerId => (await pool.query(
    'SELECT points_balance,lifetime_earned,clawback_debt_points FROM customer_loyalty WHERE customer_id=$1', [customerId]
  )).rows[0];
  const entries = async orderId => (await pool.query(
    "SELECT points,balance_after,reason FROM customer_loyalty_ledger WHERE event_key=$1", [`earn:${orderId}`]
  )).rows;

  await t.test('valid 3 bps policy awards 3 Xu for 10000 VND and replays the same ledger entry', async () => {
    await policy(3);
    const customerId = await customer(), purchase = await order(customerId);
    const result = await earn({ customerId, orderId: purchase.id, orderTotalVnd: 10000, actor: { username: 'basis-points-fixture' } });
    assert.equal(result.earnedPoints, 3);
    assert.equal(result.balanceAfter, 3);
    assert.equal((await state(customerId)).lifetime_earned, 3);
    assert.deepEqual((await entries(purchase.id)).map(row => row.points), [3]);
    const audit = (await pool.query(
      "SELECT metadata FROM audit_events WHERE action='loyalty.earn' AND entity_id=$1", [customerId]
    )).rows[0].metadata;
    assert.equal(audit.earnBasisPoints, 3);
    assert.equal(audit.points, 3);
    // A later policy change cannot rewrite an already persisted earning event.
    await policy(10000);
    const replay = await earn({ customerId, orderId: purchase.id, orderTotalVnd: 10000 });
    assert.equal(replay.existing, true);
    assert.equal(replay.earnedPoints, 3);
    assert.equal(replay.balanceAfter, 3);
    assert.equal((await entries(purchase.id)).length, 1);
  });

  await t.test('historical earning entries replay without rewriting an immutable ledger', async () => {
    await policy(3);
    const customerId = await customer({ balance: 2, lifetime: 2 }), purchase = await order(customerId);
    await pool.query(
      `INSERT INTO customer_loyalty_ledger(customer_id,order_id,type,points,balance_after,reason,event_key)
       VALUES($1,$2,'earn',2,2,'Historical fixture',$3)`, [customerId, purchase.id, `earn:${purchase.id}`]
    );
    const replay = await earn({ customerId, orderId: purchase.id, orderTotalVnd: 10000 });
    assert.equal(replay.existing, true);
    assert.equal(replay.earnedPoints, 2);
    assert.deepEqual((await entries(purchase.id)).map(row => row.points), [2]);
    assert.equal((await state(customerId)).points_balance, 2);
  });

  await t.test('all four default tiers retain their advertised earning rates', async () => {
    await pool.query("DELETE FROM store_settings WHERE setting_key='loyalty_policy'");
    for (const tier of DEFAULT_POLICY.tiers) {
      const customerId = await customer({ lifetime: tier.minPoints, tier: tier.id });
      const amount = 1234567, purchase = await order(customerId, amount);
      const expected = exactPoints(amount, tier.earnBasisPoints);
      const result = await earn({ customerId, orderId: purchase.id, orderTotalVnd: amount });
      assert.equal(result.earnedPoints, expected, tier.id);
      assert.equal((await entries(purchase.id))[0].points, expected, tier.id);
      assert.equal((await state(customerId)).lifetime_earned, tier.minPoints + expected, tier.id);
    }
  });

  await t.test('zero rates, zero amounts, and sub-point amounts do not create earning ledger entries', async () => {
    for (const [basisPoints, amount] of [[0, 2000000000], [10000, 0], [3, 1]]) {
      await policy(basisPoints);
      const customerId = await customer(), purchase = await order(customerId, amount);
      const result = await earn({ customerId, orderId: purchase.id, orderTotalVnd: amount });
      assert.equal(result.earnedPoints, 0);
      assert.equal((await entries(purchase.id)).length, 0);
      assert.equal((await state(customerId)).points_balance, 0);
    }
  });

  await t.test('large valid earnings persist, while balance and lifetime overflow roll back atomically', async () => {
    await policy(10000);
    const customerId = await customer(), purchase = await order(customerId, 2000000000);
    assert.equal((await earn({ customerId, orderId: purchase.id, orderTotalVnd: 2000000000 })).earnedPoints, 2000000000);
    assert.equal((await entries(purchase.id))[0].points, 2000000000);
    for (const seed of [{ balance: 2147483647 }, { lifetime: 2147483647 }]) {
      const id = await customer(seed), other = await order(id, 1), before = await state(id);
      await assert.rejects(earn({ customerId: id, orderId: other.id, orderTotalVnd: 1 }), error => error.status === 409);
      assert.deepEqual(await state(id), before);
      assert.equal((await entries(other.id)).length, 0);
    }
    const id = await customer();
    await assert.rejects(earn({ customerId: id, orderTotalVnd: Number.MAX_SAFE_INTEGER }), error => error.status === 409);
    assert.equal((await state(id)).points_balance, 0);
    await policy(0);
    assert.equal((await earn({ customerId: id, orderTotalVnd: Number.MAX_SAFE_INTEGER })).earnedPoints, 0);
  });

  await t.test('partial successful refunds reduce the exact earning base', async () => {
    await policy(3);
    const customerId = await customer(), purchase = await order(customerId, 20000);
    await pool.query(
      `INSERT INTO momo_refunds(order_id,order_number,refund_order_id,request_id,original_trans_id,
                                amount_vnd,status,environment,created_by)
       VALUES($1,$2,$3,$4,123456789,10000,'succeeded','sandbox','synthetic')`,
      [purchase.id, purchase.order_number, randomUUID(), randomUUID()]
    );
    assert.equal((await earn({ customerId, orderId: purchase.id, orderTotalVnd: 20000 })).earnedPoints, 3);
    assert.equal((await entries(purchase.id))[0].points, 3);
  });

  await t.test('exact earnings retain cash clawback and debt settlement replay invariants', async () => {
    await policy(3);
    for (const cashRecoveredEarnVnd of [0, 3]) {
      const customerId = await customer(), purchase = await order(customerId), spendOrder = await order(customerId);
      assert.equal((await earn({ customerId, orderId: purchase.id, orderTotalVnd: 10000 })).earnedPoints, 3);
      await withTransaction(pool, client => redeemPoints(client, {
        customerId, orderId: spendOrder.id, pointsToRedeem: 3, orderTotalVnd: 10000
      }));
      const refund = await withTransaction(pool, client => refundPoints(client, {
        customerId, orderId: purchase.id, cashRecoveredEarnVnd
      }));
      assert.equal(refund.unrecoveredEarn, 3);
      assert.equal(refund.cashRecoveredEarn, cashRecoveredEarnVnd);
      assert.equal(refund.debtAdded, 3 - cashRecoveredEarnVnd);
      const afterRefund = await state(customerId);
      const replay = await withTransaction(pool, client => refundPoints(client, {
        customerId, orderId: purchase.id, cashRecoveredEarnVnd
      }));
      assert.equal(replay.debtAdded, 0);
      assert.equal(replay.cashRecoveredEarn, 0);
      assert.deepEqual(await state(customerId), afterRefund);
      const next = await order(customerId);
      const nextEarn = await earn({ customerId, orderId: next.id, orderTotalVnd: 10000 });
      assert.equal(nextEarn.earnedPoints, 3);
      assert.equal(nextEarn.debtSettled, 3 - cashRecoveredEarnVnd);
      assert.equal(nextEarn.balanceAfter, cashRecoveredEarnVnd);
      assert.equal(nextEarn.clawbackDebtAfter, 0);
      const replayEarn = await earn({ customerId, orderId: next.id, orderTotalVnd: 10000 });
      assert.equal(replayEarn.earnedPoints, 3);
      assert.equal(replayEarn.balanceAfter, cashRecoveredEarnVnd);
      assert.equal((await entries(next.id)).length, 1);
    }
  });

  await t.test('explicit legacy pointsRatio overrides retain rounding and reject invalid values', async () => {
    await policy(3);
    for (const [pointsRatio, expected] of [[0.0003, 2], [1, 10000], [0, 0]]) {
      const customerId = await customer(), purchase = await order(customerId);
      const result = await earn({ customerId, orderId: purchase.id, orderTotalVnd: 10000, pointsRatio });
      assert.equal(result.earnedPoints, expected);
    }
    for (const pointsRatio of [NaN, Infinity, -0.001, 1.001, null, '0.01']) {
      const customerId = await customer(), purchase = await order(customerId);
      await assert.rejects(earn({ customerId, orderId: purchase.id, orderTotalVnd: 10000, pointsRatio }), error => error.status === 400);
      assert.equal((await entries(purchase.id)).length, 0);
      assert.equal((await state(customerId)).points_balance, 0);
    }
    const customerId = await customer(), purchase = await order(customerId, 1);
    await assert.rejects(earn({ customerId, orderId: purchase.id, orderTotalVnd: Number.MAX_SAFE_INTEGER, pointsRatio: 1 }), error => error.status === 409);
    for (const orderTotalVnd of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(earn({ customerId, orderTotalVnd }), error => error.status === 400);
    }
  });

  await t.test('1000 persisted cases match an independent integer oracle across rates and amount boundaries', async () => {
    const directed = [0, 1, 3, 6, 12, 24, 29, 48, 58, 93, 96, 113, 9999, 10000];
    const cases = directed.flatMap(bps => [0, 1, 9999, 10000, 10001, 19999, 2000000000].map(amount => [bps, amount]));
    let randomState = 0x6a09e667;
    function nextRandom() {
      randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
      return randomState;
    }
    while (cases.length < 1000) cases.push([nextRandom() % 10001, nextRandom() % 2000000001]);
    for (const [basisPoints, amount] of cases) {
      await policy(basisPoints);
      const customerId = await customer(), purchase = await order(customerId, amount);
      const expected = exactPoints(amount, basisPoints), label = `${basisPoints} bps on ${amount} VND`;
      const result = await earn({ customerId, orderId: purchase.id, orderTotalVnd: amount });
      assert.equal(result.earnedPoints, expected, label);
      const persisted = await entries(purchase.id), balance = await state(customerId);
      assert.deepEqual(persisted.map(row => row.points), expected > 0 ? [expected] : [], label);
      assert.equal(balance.points_balance, expected, label);
      assert.equal(balance.lifetime_earned, expected, label);
    }
    t.diagnostic('1000 schema-valid policy/amount cases checked against quotient-and-remainder integer oracle');
  });
});
