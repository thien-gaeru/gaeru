'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase } = require('../src/migrate');
const { withTransaction } = require('../src/db');
const { createFinanceApi } = require('../src/finance-api');
const { checkReturnEligibility, afterSalesRouter } = require('../src/order-after-sales');
const { createOrderWorkflow } = require('../src/order-workflow');
const { deleteOrderPermanently } = require('../src/order-deletion');
const { createLoyaltyApi } = require('../src/loyalty-api');
const { verifyGatewayPayload } = require('../src/payment-channels');
const { listAbandonedCarts } = require('../src/abandoned-cart');
const { retryPendingInvoices, startMisaRetryScheduler } = require('../src/misa-einvoice');
const { FailoverSyncManager } = require('../src/failover-sync');
const { createCodReturnIntake } = require('../src/cod-return-intake');

function makePool(db) {
  let queue = Promise.resolve();
  async function lock() {
    let release;
    const prev = queue;
    queue = new Promise((r) => { release = r; });
    await prev;
    return release;
  }
  async function rawQuery(sql, values) {
    const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
  }
  return {
    async query(sql, values) {
      const release = await lock();
      try { return await rawQuery(sql, values); } finally { release(); }
    },
    async connect() {
      const release = await lock();
      return { query: rawQuery, release };
    }
  };
}

test('Phase 13 Wave 4: DB constraints, immutability triggers, finance/RMA/COD/loyalty/workflow/MISA/failover integrity', async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const pool = makePool(db);
  await migrateDatabase(pool);

  // Seed base fixtures
  const wh = (await pool.query("INSERT INTO warehouses(code, name, address, active) VALUES('MAIN', 'Kho chính', 'Hà Nội', true) ON CONFLICT (code) DO UPDATE SET active = true RETURNING id")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug, name, category, active) VALUES('gaeru-w4', 'Micro GAERU W4', 'audio', true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id, sku, name, price_vnd, stock_quantity, active) VALUES($1, 'W4-SKU', 'Black', 500000, 20, true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id, variant_id, quantity) VALUES($1, $2, 20)", [wh.id, variant.id]);
  const cust = (await pool.query("INSERT INTO customers(full_name, email, phone, active) VALUES('Khách W4', 'w4@example.com', '0912345678', true) RETURNING id")).rows[0];
  const supplier = (await pool.query("INSERT INTO suppliers(code, name) VALUES('SUP-W4', 'NCC W4') RETURNING id")).rows[0];

  // 1. REM-044: payment_attempts partial unique indexes & customer_loyalty_ledger immutability + ON DELETE RESTRICT
  const ord1 = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES('GR-W4-001', $1, 'Khách W4', 'w4@example.com', '0912345678', 'HN', 'Hà Nội', 500000, 0, 500000, 'momo', 'pending', 'pending') RETURNING id`,
    [cust.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO payment_attempts(order_id, provider, transaction_ref, amount_vnd, provider_transaction_id, status, expires_at)
     VALUES($1, 'momo', 'GR-W4-001', 500000, 'MOMO-TX-UNIQ-1', 'paid', now() + interval '15 minutes')`,
    [ord1.id]
  );
  // Duplicate (provider, provider_transaction_id) rejected
  await assert.rejects(
    () => pool.query(
      `INSERT INTO payment_attempts(order_id, provider, transaction_ref, amount_vnd, provider_transaction_id, status, expires_at)
       VALUES($1, 'momo', 'GR-W4-001-B', 500000, 'MOMO-TX-UNIQ-1', 'pending', now() + interval '15 minutes')`,
      [ord1.id]
    ),
    /unique|duplicate/i
  );
  // Second status='paid' attempt for same order_id rejected
  await assert.rejects(
    () => pool.query(
      `INSERT INTO payment_attempts(order_id, provider, transaction_ref, amount_vnd, provider_transaction_id, status, expires_at)
       VALUES($1, 'momo', 'GR-W4-001-C', 500000, 'MOMO-TX-UNIQ-2', 'paid', now() + interval '15 minutes')`,
      [ord1.id]
    ),
    /unique|duplicate/i
  );

  // Loyalty ledger immutability & ON DELETE RESTRICT
  await pool.query("INSERT INTO customer_loyalty(customer_id, points_balance, lifetime_earned) VALUES($1, 5000, 5000)", [cust.id]);
  await pool.query(
    `INSERT INTO customer_loyalty_ledger(customer_id, order_id, type, points, balance_after, reason, event_key)
     VALUES($1, $2, 'earn', 5000, 5000, 'Tích Xu test', 'earn:w4:1')`,
    [cust.id, ord1.id]
  );
  await assert.rejects(() => pool.query("UPDATE customer_loyalty_ledger SET points = 9999 WHERE event_key = 'earn:w4:1'"), /append-only/i);
  await assert.rejects(() => pool.query("DELETE FROM customer_loyalty_ledger WHERE event_key = 'earn:w4:1'"), /append-only/i);
  await assert.rejects(() => pool.query("TRUNCATE customer_loyalty_ledger"), /cannot be truncated/i);
  await assert.rejects(() => pool.query("DELETE FROM customers WHERE id = $1", [cust.id]), /foreign key|append-only|restrict/i);

  // 2. REM-045: BEFORE TRUNCATE on immutable ledgers & misa_einvoices ON DELETE RESTRICT
  for (const tbl of ['sales_receipts', 'inventory_movements', 'cod_settlement_allocations', 'carrier_webhook_events', 'supplier_payments', 'expense_requests']) {
    await assert.rejects(() => pool.query(`TRUNCATE ${tbl} CASCADE`), /cannot be truncated/i, `TRUNCATE ${tbl} CASCADE must be blocked`);
  }
  await pool.query(
    `INSERT INTO misa_einvoices(order_id, order_number, invoice_number, invoice_series, template_code, transaction_id, view_url, total_vnd, buyer_name, status)
     VALUES($1, 'GR-W4-001', '000001', '1C26', '1/001', 'tx-w4-1', 'https://misa.vn/1', 500000, 'Khách W4', 'issued')`,
    [ord1.id]
  );
  await assert.rejects(() => pool.query("DELETE FROM orders WHERE id = $1", [ord1.id]), /foreign key/i);

  // 3. REM-059: Cancelled finance rows immutable & order_items line_total CHECK
  const expRow = (await pool.query(
    `INSERT INTO expense_requests(category, payee, amount_vnd, method, status, request_key, request_hash, created_by)
     VALUES('operations', 'Vendor', 100000, 'cash', 'cancelled', 'exp-w4-cancel-1', 'hash1', 'admin') RETURNING id`
  )).rows[0];
  await assert.rejects(() => pool.query("UPDATE expense_requests SET amount_vnd = 200000 WHERE id = $1", [expRow.id]), /immutable/i);
  const supPay = (await pool.query(
    `INSERT INTO supplier_payments(supplier_id, amount_vnd, method, status, request_key, request_hash, created_by)
     VALUES($1, 100000, 'bank_transfer', 'cancelled', 'sp-w4-cancel-1', 'hash2', 'admin') RETURNING id`,
    [supplier.id]
  )).rows[0];
  await assert.rejects(() => pool.query("UPDATE supplier_payments SET amount_vnd = 200000 WHERE id = $1", [supPay.id]), /immutable/i);
  await assert.rejects(
    () => pool.query(
      `INSERT INTO order_items(order_id, variant_id, product_name, variant_name, sku, unit_price_vnd, quantity, line_total_vnd)
       VALUES($1, $2, 'Micro', 'Black', 'W4-SKU', 500000, 2, 999999)`,
      [ord1.id, variant.id]
    ),
    /order_items_line_total_consistent|check/i
  );

  // 4. REM-047: Owner fiscal purge blocked when enforceFiscalImmutability: true
  await withTransaction(pool, async (client) => {
    await assert.rejects(
      () => deleteOrderPermanently(client, ord1.id, {
        actor: { username: 'owner', role: 'owner', isOwner: true },
        enforceFiscalImmutability: true
      }),
      (err) => err && err.status === 409 && /hóa đơn điện tử/i.test(err.message)
    );
  });

  // 5. REM-046: Non-MoMo prepaid cancellation with manualRefund proof & owner COD shortcut state-machine guard
  const { updateOrder } = createOrderWorkflow({ config: { NODE_ENV: 'test' } });
  const prepaidOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_id, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES('GR-W4-PREPAID', $1, 'Khách W4', 'w4@example.com', '0912345678', 'HN', 'Hà Nội', 500000, 0, 500000, 'bank_transfer', 'paid', 'processing') RETURNING id`,
    [cust.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO order_items(order_id, variant_id, product_name, variant_name, sku, unit_price_vnd, quantity, line_total_vnd)
     VALUES($1, $2, 'Micro', 'Black', 'W4-SKU', 500000, 1, 500000)`,
    [prepaidOrd.id, variant.id]
  );
  await pool.query(
    `INSERT INTO sales_receipts(order_id, amount_vnd, method, reference, request_key, request_hash, created_by)
     VALUES($1, 500000, 'bank_transfer', 'BANK-W4-1', 'rcpt-w4-prepaid-1', 'h-prepaid', 'admin')`,
    [prepaidOrd.id]
  );
  // Without refund proof -> 409
  await assert.rejects(
    () => updateOrder(pool, prepaidOrd.id, { status: 'cancelled' }, { username: 'owner', role: 'owner', isOwner: true }),
    (err) => err && err.status === 409
  );
  // With attested manualRefund proof -> succeeds cleanly!
  const cancelledPrepaid = await updateOrder(pool, prepaidOrd.id, {
    status: 'cancelled',
    manualRefund: { amountVnd: 500000, method: 'bank_transfer', reference: 'REFUND-W4-001', confirmedSent: true }
  }, { username: 'owner', role: 'owner', isOwner: true });
  assert.equal(cancelledPrepaid.status, 'cancelled');

  // Owner COD shortcut cannot teleport pending COD order to completed without confirmDelivered
  const pendingCod = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES('GR-W4-COD-PEND', 'Khách COD', 'cod@example.com', '0911111111', 'HN', 'Hà Nội', 500000, 0, 500000, 'cod', 'pending', 'pending') RETURNING id`
  )).rows[0];
  await assert.rejects(
    () => updateOrder(pool, pendingCod.id, { paymentStatus: 'paid' }, { username: 'owner', role: 'owner', isOwner: true }),
    (err) => err && err.status === 409
  );

  // 6. REM-048: Unsettled carrier COD receivable remains visible & settleable after post-delivery RMA return
  const codRetOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status, delivered_at, return_completed_at)
     VALUES('GR-W4-COD-RMA', 'Khách COD RMA', 'codrma@example.com', '0922222222', 'HN', 'Hà Nội', 600000, 0, 600000, 'cod', 'paid', 'completed', now() - interval '2 days', now()) RETURNING id`
  )).rows[0];
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, status, cod_amount_vnd, cod_settlement_status, delivered_at)
     VALUES($1, 'viettel', 'VT-W4-COD-RMA', 'delivered', 600000, 'unsettled', now() - interval '2 days')`,
    [codRetOrd.id]
  );

  const finApp = express();
  finApp.use(express.json());
  finApp.use((req, _res, next) => {
    req.session = { csrfToken: 't' };
    req.admin = { username: 'accountant', role: 'owner', isOwner: true, permissions: ['finance.read', 'payments.write', 'orders.read', 'orders.write', 'inventory.read', 'inventory.write'] };
    next();
  });
  finApp.use('/api/gaeru_ceo', createFinanceApi(pool));
  finApp.use('/api/gaeru_ceo', afterSalesRouter(pool));
  finApp.use('/api/gaeru_ceo', createCodReturnIntake(pool));
  const finServer = finApp.listen(0, '127.0.0.1');
  await new Promise((r) => finServer.once('listening', r));
  t.after(() => { finServer.closeAllConnections?.(); return new Promise((r) => finServer.close(r)); });
  const finBase = `http://127.0.0.1:${finServer.address().port}/api/gaeru_ceo`;

  const recRes = await (await fetch(`${finBase}/finance/receivables?q=GR-W4-COD-RMA`)).json();
  assert.equal(recRes.receivables.length, 1, 'Unsettled carrier COD receivable must stay visible after RMA return');
  assert.equal(recRes.receivables[0].outstandingVnd, 600000);

  const payRes = await fetch(`${finBase}/finance/customer-payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 't' },
    body: JSON.stringify({
      orderId: codRetOrd.id,
      amountVnd: 600000,
      method: 'bank_transfer',
      reference: 'VTP-STATEMENT-W4',
      note: 'Đối soát tiền COD hãng đã thu dù khách trả hàng sau đó',
      requestKey: 'w4-cod-rma-settle-1'
    })
  });
  assert.equal(payRes.status, 201, 'Accounting must be able to settle unsettled carrier COD after post-delivery RMA');

  // 7. REM-049: In-transit ('shipped' without delivery) order rejected for return RMA; delivered_at anchors 7-day clock
  const inTransitCheck = checkReturnEligibility({ status: 'shipped', updated_at: new Date().toISOString() }, null, null, { status: 'delivering' });
  assert.equal(inTransitCheck.eligible, false);
  assert.equal(inTransitCheck.code, 'ORDER_NOT_DELIVERED');

  const oldDeliveredCheck = checkReturnEligibility({
    status: 'completed',
    delivered_at: new Date(Date.now() - 10 * 86400000).toISOString(),
    updated_at: new Date().toISOString()
  });
  assert.equal(oldDeliveredCheck.eligible, false);
  assert.equal(oldDeliveredCheck.code, 'RETURN_WINDOW_EXPIRED');

  const inTransitOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES('GR-W4-TRANSIT', 'Khách Transit', 'tr@example.com', '0933333333', 'HN', 'Hà Nội', 500000, 0, 500000, 'cod', 'pending', 'shipped') RETURNING id`
  )).rows[0];
  const rmaInTransitRes = await fetch(`${finBase}/orders/${inTransitOrd.id}/after-sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 't' },
    body: JSON.stringify({ kind: 'return', reason: 'Cố tạo trả hàng khi đơn còn đang giao' })
  });
  assert.equal(rmaInTransitRes.status, 409);

  // 8. REM-050: Loyalty balance & quote subtract pending MoMo refund earn-point locks
  await pool.query(
    `INSERT INTO momo_refunds(order_id, payment_attempt_id, order_number, refund_order_id, request_id, original_trans_id, amount_vnd, status, environment, created_by)
     VALUES($1, (SELECT id FROM payment_attempts WHERE order_id = $1 LIMIT 1), 'GR-W4-001', 'ref-w4-1', 'req-w4-1', 9988776655, 500000, 'pending_provider', 'sandbox', 'admin')`,
    [ord1.id]
  );
  const loyApp = express();
  loyApp.use(express.json());
  loyApp.use((req, _res, next) => { req.session = { csrfToken: 't', customer: { id: cust.id } }; next(); });
  loyApp.use('/api/customer', createLoyaltyApi(pool).customer);
  const loyServer = loyApp.listen(0, '127.0.0.1');
  await new Promise((r) => loyServer.once('listening', r));
  t.after(() => { loyServer.closeAllConnections?.(); return new Promise((r) => loyServer.close(r)); });
  const loyBase = `http://127.0.0.1:${loyServer.address().port}/api/customer`;

  const loyData = await (await fetch(`${loyBase}/loyalty`)).json();
  assert.equal(loyData.loyalty.pointsBalance, 5000);
  assert.equal(loyData.loyalty.lockedPoints, 5000);
  assert.equal(loyData.loyalty.availableBalance, 0);

  const quoteData = await (await fetch(`${loyBase}/loyalty/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 't' },
    body: JSON.stringify({ subtotalVnd: 100000, pointsRequested: 5000 })
  })).json();
  assert.equal(quoteData.availableBalance, 0);
  assert.equal(quoteData.appliedPoints, 0);

  // 9. REM-052: bank_transfer webhook requires HMAC+timestamp when requireHmac=true and caps batch > 50
  const secret = 'bank-secret-at-least-16-chars';
  const payload = { data: [{ description: 'GAERU GR-20261128-ABCD1', amount: 500000 }] };
  const rawBody = JSON.stringify(payload);
  const staticOnly = verifyGatewayPayload('bank_transfer', payload, { webhookSecret: secret }, {
    headers: { 'x-webhook-secret': secret },
    rawBody,
    requireHmac: true
  });
  assert.equal(staticOnly.valid, false);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  const validHmac = verifyGatewayPayload('bank_transfer', payload, { webhookSecret: secret }, {
    headers: { 'x-timestamp': ts, 'x-signature': sig },
    rawBody,
    requireHmac: true
  });
  assert.equal(validHmac.valid, true);
  const bigBatch = { data: Array.from({ length: 51 }, (_, i) => ({ description: `GR-W4-${i}`, amount: 10000 })) };
  const bigBatchRes = verifyGatewayPayload('bank_transfer', bigBatch, { webhookSecret: secret }, {
    headers: { 'x-webhook-secret': secret },
    rawBody: JSON.stringify(bigBatch)
  });
  assert.equal(bigBatchRes.valid, false);
  assert.match(bigBatchRes.reason, /50/);

  // 10. REM-055: listAbandonedCarts returns filtered total matching status
  await pool.query(
    `INSERT INTO abandoned_carts(email, items, subtotal_vnd, recovery_token, recovery_token_hash, status)
     VALUES('a1@example.com', '[]'::jsonb, 100000, 'tok-a1-12345678901234567890', 'h1', 'abandoned'),
           ('a2@example.com', '[]'::jsonb, 200000, 'tok-a2-12345678901234567890', 'h2', 'recovered')`
  );
  const filteredCarts = await listAbandonedCarts(pool, { status: 'recovered' });
  assert.equal(filteredCarts.total, 1);
  assert.equal(filteredCarts.summary.total_count, 2);

  // 11. REM-056: MISA retry excludes returned orders & scheduler inactive by default
  const retPaidOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status, return_completed_at)
     VALUES('GR-W4-MISA-RET', 'Khách Ret', 'ret@example.com', '0944444444', 'HN', 'Hà Nội', 500000, 0, 500000, 'cod', 'paid', 'completed', now()) RETURNING id`
  )).rows[0];
  const retryRes = await retryPendingInvoices(pool, {}, { fetcher: async () => { throw new Error('Should not call MISA for returned order'); } });
  assert.equal(retryRes.results.some((r) => r.orderId === retPaidOrd.id), false);
  const sched = startMisaRetryScheduler(pool, {});
  assert.equal(sched.active, false);
  sched.stop();

  // 12. REM-057: FailoverSyncManager aborts on empty primary catalog & removes stale LG G7 ThinQ copy
  const fsm = new FailoverSyncManager({ SERVER_ROLE: 'standby', PRIMARY_API_BASE: 'https://gaeru.com', PROTECT_EMPTY_CATALOG_SYNC: true }, pool);
  const emptySync = await fsm.syncFromPrimary({
    fetcher: async (u) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => (String(u).includes('/products') ? JSON.stringify({ products: [] }) : JSON.stringify({ shippingNote: 'ok' }))
    })
  });
  assert.equal(emptySync.ok, false);
  assert.match(emptySync.error, /rỗng/);
  const stillActive = (await pool.query("SELECT active FROM products WHERE slug = 'gaeru-w4'")).rows[0];
  assert.equal(stillActive.active, true, 'Standby catalog must remain intact when primary returns empty list');
  assert.doesNotMatch(fsm.promoteToPrimary().message, /LG G7 ThinQ/i);
  assert.doesNotMatch(fsm.demoteToStandby().message, /LG G7 ThinQ/i);

  // 13. REM-058 & REM-059: COD return intake blocks inventory-only staff (403) & writes return_quarantine inventory_movements on damaged intake
  const codDmgOrd = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, payment_status, status)
     VALUES('GR-W4-COD-DMG', 'Khách Dmg', 'dmg@example.com', '0955555555', 'HN', 'Hà Nội', 500000, 0, 500000, 'cod', 'pending', 'shipped') RETURNING id`
  )).rows[0];
  await pool.query(
    `INSERT INTO order_items(order_id, variant_id, product_name, variant_name, sku, unit_price_vnd, quantity, line_total_vnd)
     VALUES($1, $2, 'Micro GAERU W4', 'Black', 'W4-SKU', 500000, 1, 500000)`,
    [codDmgOrd.id, variant.id]
  );
  await pool.query("INSERT INTO order_stock_allocations(order_id, variant_id, warehouse_id, quantity) VALUES($1, $2, $3, 1)", [codDmgOrd.id, variant.id, wh.id]);
  await pool.query(
    `INSERT INTO carrier_shipments(order_id, carrier_id, tracking_number, status, cod_amount_vnd)
     VALUES($1, 'viettel', 'VT-W4-DMG-1', 'returned', 500000)`,
    [codDmgOrd.id]
  );

  // Inventory-only staff (missing orders.write) must be rejected 403
  const rbacApp = express();
  rbacApp.use(express.json());
  rbacApp.use((req, _res, next) => {
    req.session = { csrfToken: 't' };
    req.admin = { username: 'inv_only', permissions: ['inventory.read', 'inventory.write'] };
    next();
  });
  rbacApp.use('/api/gaeru_ceo', createCodReturnIntake(pool));
  const rbacServer = rbacApp.listen(0, '127.0.0.1');
  await new Promise((r) => rbacServer.once('listening', r));
  t.after(() => { rbacServer.closeAllConnections?.(); return new Promise((r) => rbacServer.close(r)); });
  const invOnlyRes = await fetch(`http://127.0.0.1:${rbacServer.address().port}/api/gaeru_ceo/cod-returns/intake`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 't' },
    body: JSON.stringify({ trackingNumber: 'VT-W4-DMG-1', packageCondition: 'damaged' })
  });
  assert.equal(invOnlyRes.status, 403, 'Inventory-only staff without orders.write must be blocked from COD return intake');

  // Authorized staff damaged intake records return_quarantine inventory_movements row with delta=0
  const dmgIntakeRes = await fetch(`${finBase}/cod-returns/intake`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 't' },
    body: JSON.stringify({ trackingNumber: 'VT-W4-DMG-1', packageCondition: 'damaged', carrierFault: true, inspectionNotes: 'Vỡ hộp' })
  });
  assert.equal(dmgIntakeRes.status, 200);
  const movRows = (await pool.query("SELECT movement_type, delta, quantity_before, quantity_after FROM inventory_movements WHERE reference_type = 'cod_return_intake' AND reference_id = $1", [codDmgOrd.id])).rows;
  assert.equal(movRows.length, 1);
  assert.equal(movRows[0].movement_type, 'return_quarantine');
  assert.equal(movRows[0].delta, 0);
  assert.equal(movRows[0].quantity_after, movRows[0].quantity_before);
});
