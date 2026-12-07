'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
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
    async end() {
      await db.close();
    }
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

test('WH-RMA-01: warehouse deactivation blocks open RMA/after-sales and restock redirects inactive warehouses to active MAIN', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { createOperationsApi } = require('../src/operations-api');
  const inventory = require('../src/inventory');
  const { issueExchange, voidExchange } = require('../src/rma-exchange');
  const { createCustomerReturnRequest, afterSalesRouter } = require('../src/order-after-sales');

  const actor = { id: null, username: 'owner', role: 'owner', permissions: ['inventory.read', 'inventory.write', 'inventory.approve', 'orders.read', 'orders.write', 'payments.write'] };
  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0];
  const secWh = (await pool.query("INSERT INTO warehouses(code,name,address,active) VALUES('WH-SEC','Kho Phụ','HN',true) RETURNING id")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('mic-wh','Micro WH','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'MIC-WH-01','Std',500000,3,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,1),($3,$2,2)", [mainWh.id, variant.id, secWh.id]);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { csrfToken: 'csrf-wh' };
    req.admin = actor;
    next();
  });
  app.use('/api/gaeru_ceo', createOperationsApi(pool));
  app.use('/api/gaeru_ceo', afterSalesRouter(pool));
  const base = await startServer(t, app);

  // Order 1: completed order originally allocated from WH-SEC (qty 1 -> WH-SEC drops from 2 to 1, total 3 -> 2)
  const ord1 = (await pool.query(
    `INSERT INTO orders(order_number,customer_name,phone,email,address,city,subtotal_vnd,shipping_fee_vnd,total_vnd,payment_method,payment_status,status,delivered_at,delivered_at_source)
     VALUES('GR-WH-001','Khach WH','0912345678','wh@example.com','123 Pho Hue','Ha Noi',500000,0,500000,'cod','paid','completed',now(),'manual_confirmed') RETURNING id`
  )).rows[0];
  const oi1 = (await pool.query(
    `INSERT INTO order_items(order_id,variant_id,sku,product_name,variant_name,unit_price_vnd,quantity,line_total_vnd,warranty_months)
     VALUES($1,$2,'MIC-WH-01','Micro WH','Std',500000,1,500000,12) RETURNING id`,
    [ord1.id, variant.id]
  )).rows[0];
  await pool.query("INSERT INTO order_stock_allocations(order_id,variant_id,warehouse_id,quantity) VALUES($1,$2,$3,1)", [ord1.id, variant.id, secWh.id]);
  await pool.query("UPDATE warehouse_stock SET quantity = 1 WHERE warehouse_id = $1 AND variant_id = $2", [secWh.id, variant.id]);
  await pool.query("UPDATE product_variants SET stock_quantity = 2 WHERE id = $1", [variant.id]);

  // Open an exchange RMA case on ord1 and mark received + inspected
  const rmaCase = await withTransaction(pool, (c) => createCustomerReturnRequest(c, {
    orderId: ord1.id,
    requestedBy: 'admin',
    returnType: 'exchange',
    reasonCategory: 'faulty',
    reason: 'Thiet bi loi micro can doi moi',
    actor
  }));
  await pool.query(
    "UPDATE order_after_sales SET status = 'received', inbound_status = 'delivered_to_warehouse', inspection_notes = 'Da nhan hang va xac nhan loi ky thuat' WHERE id = $1",
    [rmaCase.id]
  );

  // Issue exchange from WH-SEC (consumes WH-SEC's last 1 unit -> WH-SEC quantity becomes 0!)
  const issued = await issueExchange(pool, {
    caseId: rmaCase.id,
    data: {
      version: rmaCase.version,
      requestKey: randomUUID(),
      warehouseId: secWh.id,
      reason: 'Xuat doi moi tu kho phu',
      confirmedReceivedAll: true,
      items: [{ orderItemId: oi1.id, replacementVariantId: variant.id, quantity: 1 }]
    },
    actor
  });
  assert.equal((await pool.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [secWh.id, variant.id])).rows[0].quantity, 0);

  // Even though WH-SEC has quantity = 0, deactivating WH-SEC MUST FAIL 409 because an open RMA exchange issue is posted on it!
  const deactBlocked = await fetch(`${base}/api/gaeru_ceo/warehouses/${secWh.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-wh' },
    body: JSON.stringify({ active: false })
  });
  assert.equal(deactBlocked.status, 409);

  // Complete exchange delivery & resolve case 1, then deactivate WH-SEC (now legitimate: 0 stock, no open orders/RMAs)
  await pool.query("UPDATE order_after_sales SET status = 'resolved', outbound_status = 'delivered', updated_at = now() WHERE id = $1", [rmaCase.id]);
  const deactOk = await fetch(`${base}/api/gaeru_ceo/warehouses/${secWh.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-wh' },
    body: JSON.stringify({ active: false })
  });
  assert.equal(deactOk.status, 200);
  assert.equal((await pool.query('SELECT active FROM warehouses WHERE id=$1', [secWh.id])).rows[0].active, false);

  // Later customer opens a REFUND return for the exchanged unit and admin resolves it with restock -> MUST redirect to MAIN!
  const refundCase = await withTransaction(pool, (c) => createCustomerReturnRequest(c, {
    orderId: ord1.id,
    requestedBy: 'admin',
    returnType: 'refund',
    reasonCategory: 'faulty',
    reason: 'Hang doi van loi can tra hang hoan tien',
    actor
  }));
  await pool.query("UPDATE order_after_sales SET status = 'received', restock_eligible = true WHERE id = $1", [refundCase.id]);
  const refundRes = await fetch(`${base}/api/gaeru_ceo/orders/after-sales/${refundCase.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-wh' },
    body: JSON.stringify({
      version: refundCase.version,
      status: 'resolved',
      resolution: 'Da hoan tien va tai nhap hang doi ve kho dang hoat dong',
      manualRefund: { amountVnd: 500000, method: 'bank_transfer', reference: 'REF-WH-001', confirmedSent: true }
    })
  });
  assert.equal(refundRes.status, 200, await refundRes.clone().text());

  // Verify stock went into ACTIVE MAIN (1 -> 2), NOT trapped in inactive WH-SEC (stays 0)!
  const secQtyAfterRefund = (await pool.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [secWh.id, variant.id])).rows[0].quantity;
  const mainQtyAfterRefund = (await pool.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [mainWh.id, variant.id])).rows[0].quantity;
  const aggQtyAfterRefund = (await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity;
  assert.equal(secQtyAfterRefund, 0);
  assert.equal(mainQtyAfterRefund, 2);
  assert.equal(aggQtyAfterRefund, 2);

  // Also verify releaseOrderStock directly redirects an inactive allocation warehouse to active MAIN
  const ord2 = (await pool.query(
    `INSERT INTO orders(order_number,customer_name,phone,email,address,city,subtotal_vnd,shipping_fee_vnd,total_vnd,payment_method,payment_status,status)
     VALUES('GR-WH-002','Khach WH 2','0912345679','wh2@example.com','123 Pho Hue','Ha Noi',500000,0,500000,'cod','pending','pending') RETURNING id`
  )).rows[0];
  await pool.query(
    `INSERT INTO order_items(order_id,variant_id,sku,product_name,variant_name,unit_price_vnd,quantity,line_total_vnd,warranty_months)
     VALUES($1,$2,'MIC-WH-01','Micro WH','Std',500000,1,500000,12)`,
    [ord2.id, variant.id]
  );
  await pool.query("INSERT INTO order_stock_allocations(order_id,variant_id,warehouse_id,quantity) VALUES($1,$2,$3,1)", [ord2.id, variant.id, secWh.id]);
  await withTransaction(pool, (c) => inventory.releaseOrderStock(c, { orderId: ord2.id, actor, reason: 'Huy don co phan bo kho cu' }));
  assert.equal((await pool.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [secWh.id, variant.id])).rows[0].quantity, 0);
  assert.equal((await pool.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [mainWh.id, variant.id])).rows[0].quantity, 3);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 3);

  // Also verify voidExchange redirects cleanly if issue's warehouse was deactivated (e.g. legacy data)
  await pool.query("UPDATE order_after_sales SET status = 'received', outbound_status = 'preparing' WHERE id = $1", [rmaCase.id]);
  const curVersion = (await pool.query('SELECT version FROM order_after_sales WHERE id=$1', [rmaCase.id])).rows[0].version;
  await voidExchange(pool, {
    caseId: rmaCase.id,
    data: { version: curVersion, issueId: issued.issue.id, requestKey: randomUUID(), reason: 'Huy chung tu doi khi kho cu da tat' },
    actor
  });
  assert.equal((await pool.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [secWh.id, variant.id])).rows[0].quantity, 0);
  assert.equal((await pool.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2', [mainWh.id, variant.id])).rows[0].quantity, 4);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 4);
});

test('MP-RESTOCK-01: marketplace returns/refunds/post-ship cancels never auto-restock; manual reverse-stock preserves status and uses active warehouse', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { ingestMarketplaceOrder, createOmnichannelSync } = require('../src/omnichannel-sync');

  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0];
  const secWh = (await pool.query("INSERT INTO warehouses(code,name,active) VALUES('WH-MP','Kho San',true) RETURNING id")).rows[0];
  const prod = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('mic-mp','Micro MP','audio',true) RETURNING id")).rows[0];
  const variant = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'MIC-MP-01','Black',400000,10,true) RETURNING id", [prod.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,5),($3,$2,5)", [mainWh.id, variant.id, secWh.id]);
  await pool.query("INSERT INTO marketplace_sku_mappings(channel,shop_id,external_sku,variant_id) VALUES('shopee','SHOP-1','EXT-MP-1',$1)", [variant.id]);

  // 1. Pre-handover cancel: PROCESSING -> CANCELLED with autoDeductStock=true DOES release stock
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-1',
    order: { externalOrderId: 'MP-PRE-CANCEL', rawStatus: 'PROCESSING', items: [{ externalSku: 'EXT-MP-1', quantity: 2 }] },
    autoDeductStock: true
  }));
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 8);
  const preCancelled = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-1',
    order: { externalOrderId: 'MP-PRE-CANCEL', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP-1', quantity: 2 }] },
    autoDeductStock: true
  }));
  assert.equal(preCancelled.status, 'cancelled');
  assert.equal(preCancelled.stock_reversed, true);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 10);

  // 2. RETURNING / RETURNED / REFUNDED must NEVER auto-restock
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-1',
    order: { externalOrderId: 'MP-RET-1', rawStatus: 'SHIPPED', items: [{ externalSku: 'EXT-MP-1', quantity: 2 }] },
    autoDeductStock: true
  }));
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 8);
  for (const rawStatus of ['RETURNING', 'RETURNED', 'REFUNDED']) {
    const afterRet = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
      channel: 'shopee', shopId: 'SHOP-1',
      order: { externalOrderId: 'MP-RET-1', rawStatus, items: [{ externalSku: 'EXT-MP-1', quantity: 2 }] },
      autoDeductStock: true
    }));
    assert.equal(afterRet.status, 'returned');
    assert.equal(afterRet.stock_reversed, false);
    assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 8);
  }

  // 3. Post-shipment CANCELLED must NEVER auto-restock
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-1',
    order: { externalOrderId: 'MP-POST-SHIP-CANCEL', rawStatus: 'SHIPPED', items: [{ externalSku: 'EXT-MP-1', quantity: 1 }] },
    autoDeductStock: true
  }));
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 7);
  const postShipCancel = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-1',
    order: { externalOrderId: 'MP-POST-SHIP-CANCEL', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP-1', quantity: 1 }] },
    autoDeductStock: true
  }));
  assert.equal(postShipCancel.status, 'cancelled');
  assert.equal(postShipCancel.stock_reversed, false);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 7);

  // 4. autoDeductStock=false must NOT auto-reverse stock
  await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-1',
    order: { externalOrderId: 'MP-DRY-SYNC', rawStatus: 'PROCESSING', items: [{ externalSku: 'EXT-MP-1', quantity: 1 }] },
    autoDeductStock: true
  }));
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 6);
  const dryCancel = await withTransaction(pool, (c) => ingestMarketplaceOrder(c, {
    channel: 'shopee', shopId: 'SHOP-1',
    order: { externalOrderId: 'MP-DRY-SYNC', rawStatus: 'CANCELLED', items: [{ externalSku: 'EXT-MP-1', quantity: 1 }] },
    autoDeductStock: false
  }));
  assert.equal(dryCancel.stock_reversed, false);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 6);

  // 5. Manual POST /marketplace/orders/:id/reverse-stock preserves original status ('returned') and redirects if warehouse deactivated
  const retOrder = (await pool.query("SELECT id FROM marketplace_orders WHERE external_order_id = 'MP-RET-1'")).rows[0];
  await pool.query("UPDATE warehouses SET active = false WHERE id = $1", [secWh.id]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { csrfToken: 'csrf-mp' };
    req.admin = { username: 'owner', permissions: ['marketplace.read', 'marketplace.write'] };
    next();
  });
  app.use('/api/gaeru_ceo', createOmnichannelSync(pool, {}).admin);
  const base = await startServer(t, app);

  const revRes = await fetch(`${base}/api/gaeru_ceo/marketplace/orders/${retOrder.id}/reverse-stock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-mp' },
    body: JSON.stringify({ reason: 'Da nhan hang hoan va kiem dat chuan', receiptRef: 'GRN-RET-01' })
  });
  assert.equal(revRes.status, 200);
  const revBody = await revRes.json();
  assert.equal(revBody.order.status, 'returned'); // MUST preserve original status!
  assert.equal(revBody.order.stock_reversed, true);
  assert.equal(revBody.order.raw_payload._reversal.originalStatus, 'returned');
  assert.equal(revBody.order.raw_payload._reversal.receiptRef, 'GRN-RET-01');
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 8);

  // Replay manual reverse-stock -> 409 (never double restock)
  const revDup = await fetch(`${base}/api/gaeru_ceo/marketplace/orders/${retOrder.id}/reverse-stock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-mp' }
  });
  assert.equal(revDup.status, 409);
  assert.equal((await pool.query('SELECT stock_quantity FROM product_variants WHERE id=$1', [variant.id])).rows[0].stock_quantity, 8);
});

test('AUTH-MAIL-01: SMTP/system errors never trigger 12h reg_email_failed_at lock clock while permanent recipient rejections and disposable emails do', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { isPermanentSendMailError } = require('../src/customer-lifecycle');
  const { createCustomerAuthRouter } = require('../src/customer-auth');
  const { createAccountSecurity } = require('../src/account-security');

  // Unit classification checks
  assert.equal(isPermanentSendMailError(Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 })), false);
  assert.equal(isPermanentSendMailError(Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' })), false);
  assert.equal(isPermanentSendMailError(Object.assign(new Error('getaddrinfo ENOTFOUND smtp.gaeru.com'), { code: 'ENOTFOUND' })), false);
  assert.equal(isPermanentSendMailError(Object.assign(new Error('451 Try again later'), { responseCode: 451 })), false);
  assert.equal(isPermanentSendMailError(Object.assign(new Error('550 5.1.1 User unknown'), { responseCode: 550 })), true);
  assert.equal(isPermanentSendMailError(Object.assign(new Error('Recipient address rejected: Domain not found'), { responseCode: 554 })), true);

  let mode = 'eauth';
  const mailer = {
    async sendMail() {
      if (mode === 'eauth') throw Object.assign(new Error('535 Authentication failed'), { code: 'EAUTH', responseCode: 535 });
      if (mode === 'timeout') throw Object.assign(new Error('SMTP timed out'), { code: 'ETIMEDOUT' });
      if (mode === 'dns') throw Object.assign(new Error('getaddrinfo ENOTFOUND smtp.internal'), { code: 'ENOTFOUND' });
      if (mode === 'reject550') throw Object.assign(new Error('550 5.1.1 User unknown'), { responseCode: 550 });
      return { messageId: 'ok' };
    }
  };
  const smtpConfig = { from: 'noreply@gaeru.com', replyTo: 'business@gaeru.com', publicBaseUrl: 'https://gaeru.com' };
  const config = { SESSION_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'test' };
  const accountSecurity = createAccountSecurity(pool, config, mailer);

  const app = express();
  app.use(express.json());
  app.use(session({ secret: config.SESSION_SECRET, resave: false, saveUninitialized: true }));
  app.get('/csrf', (req, res) => { req.session.csrfToken = 'csrf-auth'; res.json({ csrfToken: 'csrf-auth' }); });
  app.use('/api/customer-auth', createCustomerAuthRouter(pool, { isTest: true, mailer, smtpConfig, accountSecurity }));
  const base = await startServer(t, app);

  async function register(email, phone) {
    const cRes = await fetch(`${base}/csrf`);
    const cookie = cRes.headers.get('set-cookie').split(';')[0];
    const r = await fetch(`${base}/api/customer-auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-auth', cookie },
      body: JSON.stringify({ fullName: 'Test User', email, phone, password: 'Strong-Password-123!' })
    });
    return { status: r.status, data: await r.json() };
  }

  for (const [m, email, phone] of [
    ['eauth', 'auth-eauth@gmail.com', '0912345601'],
    ['timeout', 'auth-timeout@gmail.com', '0912345602'],
    ['dns', 'auth-dns@gmail.com', '0912345603']
  ]) {
    mode = m;
    const res = await register(email, phone);
    assert.equal(res.status, 200);
    assert.equal(res.data.customer.regEmailWarning, undefined);
    const row = (await pool.query('SELECT id, reg_email_failed_at FROM customers WHERE email = $1', [email])).rows[0];
    assert.equal(row.reg_email_failed_at, null, `${m} must NOT set reg_email_failed_at`);
    const auditCnt = (await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action = 'customer.registration_email.delivery_deferred'", [row.id])).rows[0].n;
    assert.equal(auditCnt, 1);
  }

  // Permanent 550 recipient rejection DOES set reg_email_failed_at
  mode = 'reject550';
  const r550 = await register('bounced@nonexistent-recipient.example', '0912345604');
  assert.equal(r550.status, 200);
  assert.equal(r550.data.customer.regEmailWarning, true);
  assert.ok((await pool.query("SELECT reg_email_failed_at FROM customers WHERE email = 'bounced@nonexistent-recipient.example'")).rows[0].reg_email_failed_at);

  // Disposable email DOES set reg_email_failed_at
  mode = 'ok';
  const rDisp = await register('throw@mailinator.com', '0912345605');
  assert.equal(rDisp.status, 200);
  assert.equal(rDisp.data.customer.regEmailWarning, true);
  assert.ok((await pool.query("SELECT reg_email_failed_at FROM customers WHERE email = 'throw@mailinator.com'")).rows[0].reg_email_failed_at);
});

test('WARR-RESTORE-01: restoring cancelled website order reopens ONLY auto-rejected 12-month warranties and activates on completion/payment', { timeout: 60000 }, async (t) => {
  const pool = await createTestPool(t);
  const { restoreOrder } = require('../src/order-restoration');
  const inventory = require('../src/inventory');
  const actor = { id: null, username: 'owner', role: 'owner', permissions: ['orders.write'] };

  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code = 'MAIN'")).rows[0];
  const devProd = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-k9','Micro K9','audio',true) RETURNING id")).rows[0];
  const devVar = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'K9-PRO','Type-C',790000,10,true) RETURNING id", [devProd.id])).rows[0];
  const accProd = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-p185','Pin P185','accessory',true) RETURNING id")).rows[0];
  const accVar = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,'P185-ACC','Std',99000,10,true) RETURNING id", [accProd.id])).rows[0];
  await pool.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) VALUES($1,$2,10),($1,$3,10)", [mainWh.id, devVar.id, accVar.id]);

  // 1. Create unpaid COD website order with 2x 12-month devices + 1x 0-month accessory
  const ord = (await pool.query(
    `INSERT INTO orders(order_number,customer_name,phone,email,address,city,subtotal_vnd,shipping_fee_vnd,total_vnd,payment_method,payment_status,status)
     VALUES('GR-WR-001','Nguyen Bao Hanh','0912345678','warr@example.com','10 Le Loi','TP HCM',1679000,0,1679000,'cod','pending','pending') RETURNING *`
  )).rows[0];
  const devItem = (await pool.query(
    `INSERT INTO order_items(order_id,variant_id,sku,product_name,variant_name,unit_price_vnd,quantity,line_total_vnd,warranty_months)
     VALUES($1,$2,'K9-PRO','Micro K9','Type-C',790000,2,1580000,12) RETURNING id`,
    [ord.id, devVar.id]
  )).rows[0];
  const accItem = (await pool.query(
    `INSERT INTO order_items(order_id,variant_id,sku,product_name,variant_name,unit_price_vnd,quantity,line_total_vnd,warranty_months)
     VALUES($1,$2,'P185-ACC','Pin P185','Std',99000,1,99000,0) RETURNING id`,
    [ord.id, accVar.id]
  )).rows[0];
  await withTransaction(pool, async (c) => {
    await inventory.reserveStock(c, { orderId: ord.id, variantId: devVar.id, quantity: 2, actor });
    await inventory.reserveStock(c, { orderId: ord.id, variantId: accVar.id, quantity: 1, actor });
  });

  // Verify 2 automatic pending warranties for device, 0 for accessory
  let wRows = (await pool.query('SELECT id, unit_number, status, version, auto_rejected_reason_code FROM warranty_activations WHERE order_item_id = $1 ORDER BY unit_number', [devItem.id])).rows;
  assert.equal(wRows.length, 2);
  assert.deepEqual(wRows.map(w => w.status), ['pending', 'pending']);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM warranty_activations WHERE order_item_id = $1', [accItem.id])).rows[0].n, 0);

  // 2. Cancel order + release stock
  await withTransaction(pool, async (c) => {
    await inventory.releaseOrderStock(c, { orderId: ord.id, actor, reason: 'Huy don' });
    await c.query("UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = $1", [ord.id]);
  });
  const cancelledOrder = (await pool.query('SELECT * FROM orders WHERE id = $1', [ord.id])).rows[0];
  wRows = (await pool.query('SELECT id, unit_number, status, version, auto_rejected_reason_code, auto_rejected_order_version FROM warranty_activations WHERE order_item_id = $1 ORDER BY unit_number', [devItem.id])).rows;
  assert.deepEqual(wRows.map(w => w.status), ['rejected', 'rejected']);
  assert.deepEqual(wRows.map(w => w.auto_rejected_reason_code), ['order_cancelled', 'order_cancelled']);
  assert.deepEqual(wRows.map(w => w.auto_rejected_order_version), [cancelledOrder.management_version, cancelledOrder.management_version]);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM warranty_email_outbox WHERE order_id = $1', [ord.id])).rows[0].n, 0);

  // 3. Restore order -> both warranties reopen to pending cleanly; version increments once
  const restoreKey = randomUUID();
  const restored = await withTransaction(pool, (c) => restoreOrder(c, {
    id: ord.id,
    data: { version: cancelledOrder.management_version, requestKey: restoreKey, reason: 'Khach xac nhan mua lai don', confirmedUnpaid: true },
    actor
  }));
  assert.equal(restored.status, 'pending');
  wRows = (await pool.query('SELECT id, unit_number, status, version, auto_rejected_reason_code FROM warranty_activations WHERE order_item_id = $1 ORDER BY unit_number', [devItem.id])).rows;
  assert.equal(wRows.length, 2);
  assert.deepEqual(wRows.map(w => w.status), ['pending', 'pending']);
  assert.deepEqual(wRows.map(w => w.auto_rejected_reason_code), [null, null]);
  assert.deepEqual(wRows.map(w => w.version), [3, 3]);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action = 'warranty.reopen_on_order_restore'", [ord.id])).rows[0].n, 1);

  // 4. Idempotent replay of the exact same restore request does NOT bump warranty version or queue emails
  const replay = await withTransaction(pool, (c) => restoreOrder(c, {
    id: ord.id,
    data: { version: cancelledOrder.management_version, requestKey: restoreKey, reason: 'Khach xac nhan mua lai don', confirmedUnpaid: true },
    actor
  }));
  assert.equal(replay.alreadyRestored, true);
  wRows = (await pool.query('SELECT version FROM warranty_activations WHERE order_item_id = $1 ORDER BY unit_number', [devItem.id])).rows;
  assert.deepEqual(wRows.map(w => w.version), [3, 3]);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM warranty_email_outbox WHERE order_id = $1', [ord.id])).rows[0].n, 0);

  // 5. Pay & complete restored order -> BOTH warranties automatically become active + 1 deduplicated confirmation email!
  await pool.query("UPDATE orders SET payment_status = 'paid', status = 'completed', updated_at = now() WHERE id = $1", [ord.id]);
  wRows = (await pool.query('SELECT status, purchase_date, expires_on, version FROM warranty_activations WHERE order_item_id = $1 ORDER BY unit_number', [devItem.id])).rows;
  assert.equal(wRows.length, 2);
  assert.deepEqual(wRows.map(w => w.status), ['active', 'active']);
  assert.ok(wRows.every(w => w.purchase_date && w.expires_on));
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM warranty_email_outbox WHERE order_id = $1', [ord.id])).rows[0].n, 1);

  // 6. Negative guard: legacy/manual rejected record WITHOUT structured auto_rejected_reason_code='order_cancelled' is NEVER reopened
  const ordGuard = (await pool.query(
    `INSERT INTO orders(order_number,customer_name,phone,email,address,city,subtotal_vnd,shipping_fee_vnd,total_vnd,payment_method,payment_status,status)
     VALUES('GR-WR-002','Khach Guard','0912345670','guard@example.com','10 Le Loi','TP HCM',790000,0,790000,'cod','pending','pending') RETURNING *`
  )).rows[0];
  const guardItem = (await pool.query(
    `INSERT INTO order_items(order_id,variant_id,sku,product_name,variant_name,unit_price_vnd,quantity,line_total_vnd,warranty_months)
     VALUES($1,$2,'K9-PRO','Micro K9','Type-C',790000,2,1580000,12) RETURNING id`,
    [ordGuard.id, devVar.id]
  )).rows[0];
  await withTransaction(pool, (c) => inventory.reserveStock(c, { orderId: ordGuard.id, variantId: devVar.id, quantity: 2, actor }));
  // Unit 1 is manually rejected (no auto_rejected_reason_code) BEFORE cancel; Unit 2 is pending
  await pool.query("UPDATE warranty_activations SET status = 'rejected', reason = 'Đơn website đã hủy.', auto_rejected_reason_code = NULL WHERE order_item_id = $1 AND unit_number = 1", [guardItem.id]);
  await withTransaction(pool, async (c) => {
    await inventory.releaseOrderStock(c, { orderId: ordGuard.id, actor, reason: 'Huy don guard' });
    await c.query("UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = $1", [ordGuard.id]);
  });
  const guardCancelled = (await pool.query('SELECT management_version FROM orders WHERE id = $1', [ordGuard.id])).rows[0];
  await withTransaction(pool, (c) => restoreOrder(c, {
    id: ordGuard.id,
    data: { version: guardCancelled.management_version, requestKey: randomUUID(), reason: 'Khoi phuc kiem tra guard', confirmedUnpaid: true },
    actor
  }));
  const guardW = (await pool.query('SELECT unit_number, status FROM warranty_activations WHERE order_item_id = $1 ORDER BY unit_number', [guardItem.id])).rows;
  assert.deepEqual(guardW, [
    { unit_number: 1, status: 'rejected' }, // Manually rejected without structured provenance stays rejected!
    { unit_number: 2, status: 'pending' }   // Auto-rejected by cancel reopens cleanly!
  ]);
});

test('Warranty P3 observations: admin quick-approve refuses missing purchaseDate, edit allows clearing email, guest copy clarifies browser scope', { timeout: 60000 }, async (t) => {
  // 1. admin/warranty.js does NOT default purchaseDate to today when missing
  const { parseHTML } = require('linkedom');
  const { document } = parseHTML('<div id="warranty-view"></div>');
  const root = document.querySelector('#warranty-view');
  const listeners = {};
  root.addEventListener = (event, handler) => { listeners[event] = handler; };
  const patchCalls = [];
  const notices = [];
  const window = {
    GAERUNotify: { confirm: async () => true },
    GAERUAdmin: {
      can: () => true,
      showGlobal: (msg, err) => notices.push({ msg, err }),
      request: async (url, options = {}) => {
        if (options.method === 'PATCH') patchCalls.push({ url, options });
        return {
          activations: [{
            id: 'w-no-date', orderKey: 'ord-nodate', orderNumber: 'SP-NODATE', channel: 'shopee',
            productName: 'Micro K9', claimedPurchaseDate: '', purchaseDate: '', status: 'pending', version: 1
          }],
          today: '2026-12-07',
          pagination: { hasNext: false }
        };
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../admin/warranty.js'), 'utf8'), { window, document });
  await window.GAERUWarranty.load();
  assert.equal(root.querySelector('[data-w-quick-approve]'), null, 'must NOT show 1-click quick approve when purchase date is missing');
  const openManualBtn = root.querySelector('[data-w-open-manual]');
  assert.ok(openManualBtn, 'must show manual purchase-date entry trigger');
  await listeners.click({ target: openManualBtn });
  assert.equal(root.querySelector('.warranty-manual-disclosure').open, true);
  assert.equal(patchCalls.length, 0);
  assert.ok(notices.some(n => /ngày mua/i.test(n.msg)));

  // 2. PATCH /api/warranty-requests/:id distinguishes explicit email clear ('') vs omitted email
  const pool = await createTestPool(t);
  const { createWarrantyPublicApi } = require('../src/warranty-public-api');
  await pool.query("INSERT INTO products(slug,name,category,active) VALUES('gaeru-k9','Micro K9','audio',true)");

  const app = express();
  app.use(express.json());
  app.use(session({ secret: randomBytes(32).toString('hex'), resave: false, saveUninitialized: true }));
  app.get('/csrf', (req, res) => { req.session.csrfToken = 'csrf-w'; res.json({ csrfToken: 'csrf-w' }); });
  app.use('/api/warranty-requests', createWarrantyPublicApi(pool, {}));
  const base = await startServer(t, app);

  const csrfRes = await fetch(`${base}/csrf`);
  const cookie = csrfRes.headers.get('set-cookie').split(';')[0];
  const createRes = await fetch(`${base}/api/warranty-requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-w', cookie },
    body: JSON.stringify({
      channel: 'shopee',
      externalOrderNumber: 'SP-EMAIL-CLEAR-01',
      productName: 'Micro K9',
      serial: 'SN-K9-12345',
      purchaseDate: '2026-12-01',
      contact: { fullName: 'Khach Sua Email', phone: '0912345678', email: 'old@example.com' },
      requestKey: randomUUID()
    })
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  const wId = created.activation.id;
  const token = created.managementToken;

  // Omit contact.email -> preserves old@example.com
  const patchKeep = await fetch(`${base}/api/warranty-requests/${wId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-w', 'x-warranty-token': token, cookie },
    body: JSON.stringify({
      channel: 'shopee',
      externalOrderNumber: 'SP-EMAIL-CLEAR-01',
      productName: 'Micro K9',
      serial: 'SN-K9-12345',
      purchaseDate: '2026-12-01',
      contact: { fullName: 'Khach Sua Email', phone: '0912345678' },
      version: 1
    })
  });
  assert.equal(patchKeep.status, 200);
  assert.equal((await pool.query('SELECT contact_email FROM warranty_activations WHERE id = $1', [wId])).rows[0].contact_email, 'old@example.com');

  // Explicitly pass contact.email: '' -> clears contact_email to ''
  const patchClear = await fetch(`${base}/api/warranty-requests/${wId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-w', 'x-warranty-token': token, cookie },
    body: JSON.stringify({
      channel: 'shopee',
      externalOrderNumber: 'SP-EMAIL-CLEAR-01',
      productName: 'Micro K9',
      serial: 'SN-K9-12345',
      purchaseDate: '2026-12-01',
      contact: { fullName: 'Khach Sua Email', phone: '0912345678', email: '' },
      version: 2
    })
  });
  assert.equal(patchClear.status, 200);
  assert.equal((await pool.query('SELECT contact_email FROM warranty_activations WHERE id = $1', [wId])).rows[0].contact_email, '');

  // 3. warranty.js clarifies guest tracking scope (browser session + Care+ support)
  const warrantyClientSrc = fs.readFileSync(require.resolve('../warranty.js'), 'utf8');
  assert.match(warrantyClientSrc, /trình duyệt này.*GAERU Care\+/);
});
