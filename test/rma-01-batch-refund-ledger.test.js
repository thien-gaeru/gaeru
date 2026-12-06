'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase } = require('../src/migrate');
const { getOrderRefundLedger, getOrderRefundLedgerBatch } = require('../src/momo-refunds');
const { previewEarnClawback, previewEarnClawbackBatch } = require('../src/loyalty-api');
const { afterSalesRouter } = require('../src/order-after-sales');

async function createCountingPool(t) {
  const db = await PGlite.create();
  t.after(() => db.close());
  let queryCount = 0;
  let counting = false;
  async function rawQuery(sql, values) {
    if (counting && !/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/i.test(String(sql || '').trim())) {
      queryCount++;
    }
    const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
  }
  const pool = {
    query: rawQuery,
    async connect() {
      return { query: rawQuery, release() {} };
    },
    startCounting() { queryCount = 0; counting = true; },
    stopCounting() { counting = false; return queryCount; }
  };
  await migrateDatabase(pool);
  return pool;
}

test('RMA-01 (RMA-Q01..Q11): single and batch refund ledger + preview produce identical numbers with O(1) query budget', async (t) => {
  const pool = await createCountingPool(t);

  // Empty list -> 0 DB queries
  pool.startCounting();
  assert.equal((await getOrderRefundLedgerBatch(pool, [])).size, 0);
  assert.equal((await previewEarnClawbackBatch(pool, [])).size, 0);
  assert.equal(pool.stopCounting(), 0);

  const cust = (await pool.query(
    "INSERT INTO customers(email, full_name, phone, password_hash, active, email_verified_at) VALUES('rma01@example.test','Khách RMA01','0901112233','x',true,now()) RETURNING id"
  )).rows[0];
  await pool.query(
    "INSERT INTO customer_loyalty(customer_id, points_balance, lifetime_earned, expires_at) VALUES($1, 5000, 20000, now() + interval '6 months')",
    [cust.id]
  );

  // Create 30 diverse orders (multiple receipts, multiple refunds, pending MoMo, resolved RMA, cancellation refund, legacy audit clawback, legacy ledger clawback, multiple RMA cases on same order)
  const orders = [];
  for (let i = 1; i <= 30; i++) {
    const paymentStatus = i % 3 === 0 ? 'pending' : 'paid';
    const ord = (await pool.query(
      `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, delivered_at)
       VALUES($1, $2, 'Khách RMA01', 'rma01@example.test', '0901112233', '12 Le Loi', 'Hà Nội', 'momo', $3, 'completed', 500000, 0, 500000, now() - interval '1 day')
       RETURNING id, payment_status, total_vnd`,
      [`GR-RMA01-${String(i).padStart(2, '0')}`, cust.id, paymentStatus]
    )).rows[0];
    orders.push(ord);

    // Multiple receipts per order (must never Cartesian-multiply!)
    await pool.query(
      `INSERT INTO sales_receipts(order_id, amount_vnd, method, reference, request_key, request_hash, created_by)
       VALUES($1, 200000, 'cash', $2, $3, 'h1', 'sys'), ($1, 150000, 'bank_transfer', $4, $5, 'h2', 'sys')`,
      [ord.id, `REF-A-${i}`, `key-a-${i}`, `REF-B-${i}`, `key-b-${i}`]
    );

    if (i === 1) {
      // Succeeded MoMo refund + explicit clawback
      await pool.query(
        `INSERT INTO momo_refunds(order_id, order_number, refund_order_id, request_id, original_trans_id, amount_vnd, loyalty_clawback_vnd, description, status, environment, created_by)
         VALUES($1, 'GR-RMA01-01', 'MR-1A', 'REQ-1A', 1001, 100000, 15000, 'partial', 'succeeded', 'sandbox', 'owner'),
               ($1, 'GR-RMA01-01', 'MR-1B', 'REQ-1B', 1001, 50000, 0, 'partial2', 'succeeded', 'sandbox', 'owner')`,
        [ord.id]
      );
    } else if (i === 2) {
      // Pending MoMo refund -> blocks refund preview
      await pool.query(
        `INSERT INTO momo_refunds(order_id, order_number, refund_order_id, request_id, original_trans_id, amount_vnd, description, status, environment, created_by)
         VALUES($1, 'GR-RMA01-02', 'MR-2A', 'REQ-2A', 1002, 200000, 'waiting', 'pending_provider', 'sandbox', 'owner')`,
        [ord.id]
      );
    } else if (i === 3) {
      // Legacy audit clawback only (no momo_refunds.loyalty_clawback_vnd)
      await pool.query(
        `INSERT INTO momo_refunds(order_id, order_number, refund_order_id, request_id, original_trans_id, amount_vnd, loyalty_clawback_vnd, description, status, environment, created_by)
         VALUES($1, 'GR-RMA01-03', 'MR-3A', 'REQ-3A', 1003, 100000, 0, 'legacy', 'succeeded', 'sandbox', 'owner')`,
        [ord.id]
      );
      await pool.query(
        `INSERT INTO audit_events(actor_username, actor_name, actor_role, actor_source, action, entity_type, entity_id, metadata)
         VALUES('owner', 'Owner', 'owner', 'admin', 'loyalty.refund', 'customer', $1, $2::jsonb)`,
        [cust.id, JSON.stringify({ orderId: ord.id, cashRecoveredEarn: 25000 })]
      );
    } else if (i === 4) {
      // Legacy ledger reason clawback only
      await pool.query(
        `INSERT INTO momo_refunds(order_id, order_number, refund_order_id, request_id, original_trans_id, amount_vnd, loyalty_clawback_vnd, description, status, environment, created_by)
         VALUES($1, 'GR-RMA01-04', 'MR-4A', 'REQ-4A', 1004, 100000, 0, 'legacy2', 'succeeded', 'sandbox', 'owner')`,
        [ord.id]
      );
      await pool.query(
        `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key)
         VALUES($1, $2, 'refund', -10000, 5000, 'Thu hồi Xu thưởng (khấu trừ tiền hoàn: 30000 ₫)', $3)`,
        [cust.id, ord.id, `refund-earn:${ord.id}`]
      );
    } else if (i === 5) {
      // Cancellation refund + resolved RMA
      await pool.query(
        `INSERT INTO order_cancellation_refunds(order_id, amount_vnd, method, reference, created_by)
         VALUES($1, 80000, 'bank_transfer', 'CR-5', 'owner')`,
        [ord.id]
      );
      await pool.query(
        `INSERT INTO order_after_sales(order_id, kind, return_type, status, reason, refund_amount_vnd, loyalty_clawback_vnd)
         VALUES($1, 'return', 'refund', 'resolved', 'Prior resolved partial RMA', 120000, 10000)`,
        [ord.id]
      );
    }

    // Loyalty earn + redeem entries for preview parity
    if (i <= 20) {
      await pool.query(
        `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key, calculation_snapshot)
         VALUES($1, $2, 'earn', 15000, 20000, 'Earn', $3, '{"version":1,"kind":"earn","earnBaseVnd":500000,"rateKind":"basis_points","earnBasisPoints":300}'::jsonb),
               ($1, $2, 'redeem', -10000, 10000, 'Redeem', $4, $5::jsonb)`,
        [
          cust.id,
          ord.id,
          `earn:${ord.id}`,
          `redeem:${ord.id}`,
          JSON.stringify({ version: 2, kind: 'redeem', redeemedPoints: 10000, expiryAtRedemption: new Date(Date.now() + 90 * 86400000).toISOString(), policyVersion: 'test' })
        ]
      );
    }

    await pool.query(
      `INSERT INTO order_after_sales(order_id, kind, return_type, status, reason)
       VALUES($1, 'return', 'refund', 'requested', $2)`,
      [ord.id, `RMA request #${i}`]
    );
  }
  // Add a second (closed) RMA case on order 1 to prove order ID deduplication (no double counting)
  await pool.query(
    `INSERT INTO order_after_sales(order_id, kind, return_type, status, reason)
     VALUES($1, 'return', 'refund', 'rejected', 'Prior rejected RMA on order 1')`,
    [orders[0].id]
  );

  // 1. Exact parity check: single getOrderRefundLedger vs getOrderRefundLedgerBatch
  pool.startCounting();
  const batchLedgers = await getOrderRefundLedgerBatch(pool, orders);
  const batchLedgerQueries = pool.stopCounting();
  assert.ok(batchLedgerQueries <= 6, `Expected <=6 batch ledger queries for 30 orders, got ${batchLedgerQueries}`);

  for (const ord of orders) {
    const single = await getOrderRefundLedger(pool, ord, { lock: false });
    const batched = batchLedgers.get(ord.id);
    assert.deepEqual(batched, single, `Mismatch between batch and single ledger for order ${ord.id}`);
  }

  // 2. Exact parity check: single previewEarnClawback vs previewEarnClawbackBatch
  const previewItems = orders.slice(0, 20).map(o => ({ customerId: cust.id, orderId: o.id }));
  pool.startCounting();
  const batchPreviews = await previewEarnClawbackBatch(pool, previewItems);
  const batchPreviewQueries = pool.stopCounting();
  assert.ok(batchPreviewQueries <= 3, `Expected <=3 batch preview queries for 20 orders, got ${batchPreviewQueries}`);

  for (const it of previewItems) {
    const single = await previewEarnClawback(pool, { ...it, lock: false });
    const batched = batchPreviews.get(it.orderId);
    assert.deepEqual(batched, single, `Mismatch between batch and single loyalty preview for order ${it.orderId}`);
  }

  // 3. End-to-end HTTP GET /orders/after-sales with 31 RMA rows stays well within <= 12 total SQL queries (was >200!)
  const app = express();
  app.use((req, _res, next) => {
    req.admin = { id: '00000000-0000-0000-0000-000000000001', username: 'owner', role: 'owner', permissions: ['orders.read', 'orders.write', 'payments.write'] };
    next();
  });
  app.use('/api/gaeru_ceo', afterSalesRouter(pool, {}));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(r => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  pool.startCounting();
  const res = await fetch(base + '/api/gaeru_ceo/orders/after-sales');
  const httpQueries = pool.stopCounting();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.cases.length, 32); // 30 requested + 1 resolved on ord5 + 1 approved on ord1
  assert.ok(httpQueries <= 12, `Expected O(1) <=12 queries for 32 RMA cases, got ${httpQueries}`);

  // Verify specific edge-case values from the HTTP response
  const ord2Case = body.cases.find(c => c.order_id === orders[1].id);
  assert.equal(ord2Case.gross_refundable_amount_vnd, null, 'Pending MoMo refund must keep preview null');
  assert.equal(ord2Case.momo_pending_refund_vnd, '200000');

  const ord3Case = body.cases.find(c => c.order_id === orders[2].id);
  assert.equal(ord3Case.base_collected_vnd, 350000); // payment_status='pending', receipts = 200k + 150k
  assert.equal(ord3Case.gross_refundable_amount_vnd, 225000); // 350k - 100k momo - 25k legacy audit clawback

  const ord4Case = body.cases.find(c => c.order_id === orders[3].id);
  assert.equal(ord4Case.gross_refundable_amount_vnd, 370000); // 500k - 100k momo - 30k legacy ledger clawback
});
