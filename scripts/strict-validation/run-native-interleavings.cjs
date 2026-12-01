'use strict';
// Disposable native PostgreSQL state/locking proof. Never accepts DATABASE_URL.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const arg = name => process.argv.find(x => x.startsWith('--' + name + '='))?.split('=').slice(1).join('=');
const output = path.resolve(arg('output') || path.join(root, '.tmp-test/native-interleavings-' + Date.now()));
const iterations = Number(arg('iterations') || 100);
assert.ok(Number.isInteger(iterations) && iterations >= 1 && iterations <= 1000);
const port = Number(arg('port') || 55481);
assert.ok(port >= 49152 && port <= 65535, 'Use a disposable high loopback port');
const bin = arg('pg-bin') || (process.platform === 'win32' ? 'C:/Program Files/PostgreSQL/19/bin' : '/usr/lib/postgresql/19/bin');
const suffix = process.platform === 'win32' ? '.exe' : '';
const keep = new Set(['PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'NODE_PATH', 'HOME', 'USER', 'LOGNAME']);
for (const key of Object.keys(process.env)) if (!keep.has(key.toUpperCase())) delete process.env[key];
process.env.NODE_ENV = 'test';
require('./loopback-guard.cjs');
const { Pool } = require('pg');
const { migrateDatabase, MIGRATION_FILES } = require('../../src/migrate');
const { withTransaction } = require('../../src/db');
const inventory = require('../../src/inventory');
const finance = require('../../src/finance-api');
const { appendAudit } = require('../../src/audit');
const { createStoreApi, releaseCheckoutIntent } = require('../../src/store-api');
const { settleClawbackDebtInTx } = require('../../src/loyalty-api');
const { createCustomerAuthRouter } = require('../../src/customer-auth');
const bcrypt = require('bcryptjs');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const data = path.join(output, 'cluster');
assert.equal(fs.existsSync(output), false, 'Refuse any preexisting output/cluster');
fs.mkdirSync(output, { recursive: true });
const report = { startedUTC: new Date().toISOString(), node: process.version, platform: process.platform, port, output, iterationsPerFamily: iterations, commands: [], checks: [], limits: [
  'Fresh disposable synthetic native PostgreSQL cluster on loopback only; production database, keys and providers never supplied.',
  'Actual final route handlers and production transaction functions run against native PostgreSQL. HTTP/middleware/session/role gates are outside this fixture.',
  'VNPAY messages signed with a synthetic fixture key; no provider acceptance claim.',
  'Forced row-lock schedules test targeted invariants, not all possible schedules or global Q13 coverage.',
  'fsync and synchronous_commit on; graceful-stop evidence is not a crash recovery/RPO/RTO test.'
] };
const observed = ['src/store-api.js', 'src/customer-auth.js', 'src/inventory.js', 'src/finance-api.js', 'src/loyalty-api.js', 'src/db.js', 'src/migrate.js', 'src/vnpay.js', 'src/audit.js', path.relative(root, __filename).replaceAll('\\', '/')];
const sourceHashes = () => Object.fromEntries(observed.map(file => [file, sha(fs.readFileSync(path.join(root, file)))]));
report.sourceHashesBefore = sourceHashes();
const git = cp.spawnSync('git', ['-c', 'safe.directory=' + root.replaceAll('\\', '/'), '-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true });
report.commit = git.status === 0 ? git.stdout.trim() : null;
report.gitAvailability = { exitCode: git.status, error: git.error?.message || null };
report.sourceState = 'HEAD is context only; current source/test hashes identify the tested worktree content.';
let pool, started = false;
const persist = () => fs.writeFileSync(path.join(output, 'native-interleavings.json'), JSON.stringify(report, null, 2));
function command(name, args) {
  const log = path.join(output, 'postgres-control.log');
  const before = fs.existsSync(log) ? fs.statSync(log).size : 0;
  const detachedStart = process.platform === 'win32' && name === 'pg_ctl' && args.includes('start');
  const fd = detachedStart ? null : fs.openSync(log, 'a');
  let r;
  try { r = cp.spawnSync(path.join(bin, name + suffix), args, { stdio: detachedStart ? 'ignore' : ['ignore', fd, fd], env: process.env, windowsHide: true, timeout: 60000 }); }
  finally { if (fd !== null) fs.closeSync(fd); }
  const text = fs.existsSync(log) ? fs.readFileSync(log).subarray(before).toString('utf8') : '';
  report.commands.push({ executable: path.join(bin, name + suffix), args, exitCode: r.status, error: r.error?.message || null, output: text });
  persist();
  assert.equal(r.status, 0, name + ' failed: ' + text + (r.error?.message || ''));
  return text;
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function bounded(promise, label, ms = 15000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Fixture timeout: ' + label)), ms); })]); }
  finally { clearTimeout(timer); }
}
const normalized = sql => String(sql).trim().replace(/\s+/g, ' ');
function route(router, url, verb = 'post') { const found = router.stack.find(l => l.route?.path === url && l.route.methods[verb]); assert.ok(found, url); return found.route.stack.at(-1).handle; }
async function invoke(handler, req) {
  let status = 200, body, error;
  await handler(req, { status(value) { status = value; return this; }, json(value) { body = value; return this; } }, e => { error = e; });
  if (error) throw error;
  return { status, body };
}
// Pause the first caller after its real lock-taking statement, observe the
// second caller blocked in PostgreSQL, then release the first caller.
async function race(firstFn, secondFn, holdSql, blockedSql) {
  const locked = deferred(), attempted = deferred(), release = deferred();
  let held = false, firstPid;
  function wrapper(first) {
    return { query: pool.query.bind(pool), async connect() {
      const c = await pool.connect();
      return { release: c.release.bind(c), async query(sql, values) {
        const text = normalized(sql);
        if (!first && blockedSql(text)) attempted.resolve(c.processID);
        const r = await c.query(sql, values);
        if (first && !held && holdSql(text)) { held = true; firstPid = c.processID; locked.resolve(); await release.promise; }
        return r;
      } };
    } };
  }
  const first = firstFn(wrapper(true));
  // Attach rejection handlers immediately; teardown still waits for both.
  first.catch(() => {});
  let second;
  try {
    await bounded(Promise.race([locked.promise, first.then(() => { throw Error('First caller did not reach lock gate'); })]), 'first lock');
    second = secondFn(wrapper(false)); second.catch(() => {});
    const secondPid = await bounded(Promise.race([attempted.promise, second.then(() => { throw Error('Second caller did not reach contested SQL'); })]), 'second attempted lock');
    let activity;
    for (let n = 0; n < 500; n++) {
      activity = (await pool.query('SELECT wait_event_type,wait_event,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE pid=$1', [secondPid])).rows[0];
      if (activity?.blockers.includes(firstPid)) break;
      await new Promise(r => setTimeout(r, 5));
    }
    assert.ok(activity?.blockers.includes(firstPid), 'Native PostgreSQL must show second transaction waiting for the first lock');
    release.resolve();
    const results = await bounded(Promise.allSettled([first, second]), 'settlement');
    return { results, lock: { firstPid, secondPid, ...activity } };
  } finally { release.resolve(); await Promise.allSettled([first, ...(second ? [second] : [])]); }
}
const actor = { username: 'strict-native-fixture', source: 'bootstrap', role: 'owner' };
async function product(i, family, quantity = 1) {
  const p = (await pool.query("INSERT INTO products(name,slug,category,active) VALUES($1,$2,'audio',true) RETURNING id", ['Synthetic ' + family + i, 'strict-' + family + '-' + i])).rows[0];
  const v = (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,stock_quantity,active) VALUES($1,$2,'Default',100000,$3,true) RETURNING id", [p.id, 'STRICT-' + family + '-' + i, quantity])).rows[0];
  await withTransaction(pool, c => inventory.initializeVariantStock(c, { variantId: v.id, quantity, actor }));
  return v;
}
async function order(number, method = 'cod') {
  return (await pool.query(`INSERT INTO orders(order_number,customer_name,email,phone,address,city,payment_method,status,payment_status,subtotal_vnd,shipping_fee_vnd,total_vnd)
    VALUES($1,'Synthetic Buyer','fixture@example.invalid','0900000000','Synthetic Street','Hà Nội',$2,'pending','pending',100000,0,100000) RETURNING *`, [number, method])).rows[0];
}
async function family(name, fn) {
  const start = Date.now();
  const row = { family: name, status: 'RUNNING', scenarios: [], elapsedMs: 0 }; report.checks.push(row); persist();
  try { for (let i = 0; i < iterations; i++) { row.scenarios.push(await fn(i)); if (i % 10 === 9) { row.elapsedMs = Date.now() - start; persist(); console.log(name + ' ' + (i + 1) + '/' + iterations); } } row.status = 'PASS'; }
  catch (e) { row.status = 'FAIL'; row.error = { message: e.message, code: e.code || null, stack: e.stack }; throw e; }
  finally { row.elapsedMs = Date.now() - start; persist(); }
}
(async () => {
  report.postgresVersion = command('postgres', ['--version']).trim();
  assert.match(report.postgresVersion, /PostgreSQL\) 19\./);
  command('initdb', ['-D', data, '-U', 'strict_validation', '--auth-local=trust', '--auth-host=trust', '--no-locale', '-E', 'UTF8']);
  fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses='127.0.0.1'\nunix_socket_directories=''\nport=${port}\nmax_connections=24\nshared_buffers='32MB'\nfsync=on\nsynchronous_commit=on\n`);
  command('pg_ctl', ['-D', data, '-l', path.join(output, 'postgres-server.log'), '-w', 'start']); started = true;
  pool = new Pool({ host: '127.0.0.1', port, user: 'strict_validation', database: 'postgres', ssl: false, max: 12, options: '-c lock_timeout=10000 -c statement_timeout=20000' });
  report.database = (await pool.query("SELECT version(),current_database(),current_user,current_setting('fsync') AS fsync,current_setting('synchronous_commit') AS synchronous_commit,current_setting('listen_addresses') AS listen_addresses,current_setting('unix_socket_directories') AS unix_socket_directories")).rows[0];
  assert.equal(report.database.listen_addresses, '127.0.0.1');
  assert.equal(report.database.unix_socket_directories, '');
  await migrateDatabase(pool); report.migrations = MIGRATION_FILES;
  await pool.query("UPDATE store_settings SET setting_value=$1 WHERE setting_key='shipping_rates'", [JSON.stringify({ 'Toàn quốc': 20000 })]);
  await family('stock-last-unit', async i => {
    const v = await product(i, 'stock'), a = await order('STRICT-STOCK-A-' + i), b = await order('STRICT-STOCK-B-' + i);
    const execute = (p, o) => withTransaction(p, c => inventory.reserveStock(c, { variantId: v.id, quantity: 1, orderId: o.id, actor }));
    const { results, lock } = await race(p => execute(p, a), p => execute(p, b), q => q.includes('FOR UPDATE OF v'), q => q.includes('FOR UPDATE OF v'));
    assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].status, 'rejected'); assert.equal(results[1].reason.status, 409);
    const state = (await pool.query(`SELECT v.stock_quantity,(SELECT SUM(quantity)::int FROM warehouse_stock WHERE variant_id=v.id) AS warehouse_quantity,(SELECT count(*)::int FROM order_stock_allocations WHERE variant_id=v.id) AS allocations FROM product_variants v WHERE v.id=$1`, [v.id])).rows[0];
    assert.deepEqual(state, { stock_quantity: 0, warehouse_quantity: 0, allocations: 1 });
    return { i, lock, state, losingStatus: results[1].reason.status };
  });
  await family('checkout-duplicate-key', async i => {
    const v = await product(i, 'checkout', 2);
    const body = { customer: { name: 'Synthetic Buyer', email: 'checkout' + i + '@example.invalid', phone: '0900000000', address: 'Synthetic Street', city: 'Hà Nội' }, paymentMethod: 'cod', idempotencyKey: 'strict-checkout-' + i, items: [{ variantId: v.id, quantity: 1 }] };
    const execute = p => invoke(route(createStoreApi(p, { ordersEnabled: true, inventory, finance, audit: appendAudit }), '/orders'), { body, get: () => undefined, session: {}, sessionID: 'strict-' + i });
    const { results, lock } = await race(execute, execute, q => q.startsWith("UPDATE order_idempotency_keys SET status = 'completed'"), q => q.startsWith('INSERT INTO order_idempotency_keys'));
    assert.ok(results.every(x => x.status === 'fulfilled'), JSON.stringify(results));
    const [a, b] = results.map(x => x.value); assert.equal(a.status, 201); assert.equal(b.status, 201); assert.equal(a.body.order.id, b.body.order.id);
    const state = (await pool.query(`SELECT v.stock_quantity,(SELECT SUM(quantity)::int FROM warehouse_stock WHERE variant_id=v.id) AS warehouse_quantity,(SELECT count(*)::int FROM order_stock_allocations WHERE variant_id=v.id) AS allocations,(SELECT count(*)::int FROM order_items WHERE variant_id=v.id) AS order_lines FROM product_variants v WHERE v.id=$1`, [v.id])).rows[0];
    assert.deepEqual(state, { stock_quantity: 1, warehouse_quantity: 1, allocations: 1, order_lines: 1 });
    const claim = (await pool.query('SELECT status,order_id,response_status FROM order_idempotency_keys WHERE idempotency_key=$1', [body.idempotencyKey])).rows[0];
    assert.deepEqual(claim, { status: 'completed', order_id: a.body.order.id, response_status: 201 });
    return { i, lock, state, orderId: a.body.order.id, statuses: [a.status, b.status], claim };
  });
  await family('payment-duplicate-signed-vnpay', async i => {
    const o = await order('STRICT-PAYMENT-' + i, 'vnpay');
    await pool.query("INSERT INTO payment_attempts(order_id,provider,transaction_ref,amount_vnd,status,expires_at) VALUES($1,'vnpay',$2,100000,'pending',now()+interval '15 minutes')", [o.id, o.order_number]);
    const cfg = { tmnCode: 'STRICTFIXTURE', hashSecret: 'synthetic-not-live-secret' };
    const query = { vnp_TmnCode: cfg.tmnCode, vnp_TxnRef: o.order_number, vnp_Amount: '10000000', vnp_ResponseCode: '00', vnp_TransactionStatus: '00', vnp_TransactionNo: 'STRICT-' + i };
    query.vnp_SecureHash = crypto.createHmac('sha512', cfg.hashSecret).update(new URLSearchParams(Object.entries(query).sort(([a], [b]) => a.localeCompare(b))).toString()).digest('hex');
    const execute = p => invoke(route(createStoreApi(p, { ordersEnabled: true, inventory, finance, audit: appendAudit }), '/payments/vnpay/ipn', 'get'), { query, vnpayCallbackConfig: cfg });
    const match = q => q.includes('FROM payment_attempts p JOIN orders o') && q.includes('FOR UPDATE OF p, o');
    const { results, lock } = await race(execute, execute, match, match);
    assert.ok(results.every(x => x.status === 'fulfilled'), JSON.stringify(results));
    assert.deepEqual(results.map(x => x.value.body.RspCode).sort(), ['00', '02']);
    const state = (await pool.query(`SELECT status,payment_status,(SELECT count(*)::int FROM sales_receipts WHERE order_id=o.id) AS receipts,(SELECT SUM(amount_vnd)::int FROM sales_receipts WHERE order_id=o.id) AS received,(SELECT count(*)::int FROM order_email_outbox WHERE order_id=o.id AND kind='payment_confirmed') AS emails,(SELECT count(*)::int FROM audit_events WHERE entity_id=o.id::text AND action='payment.vnpay.callback') AS callbacks FROM orders o WHERE id=$1`, [o.id])).rows[0];
    assert.deepEqual(state, { status: 'processing', payment_status: 'paid', receipts: 1, received: 100000, emails: 1, callbacks: 1 });
    return { i, lock, state, responseCodes: results.map(x => x.value.body.RspCode) };
  });
  await family('password-reset-single-consumer', async i => {
    const customer = (await pool.query("INSERT INTO customers(email,full_name,phone) VALUES($1,'Synthetic Reset','0900000000') RETURNING id", ['reset' + i + '@example.invalid'])).rows[0];
    const token = 'synthetic-reset-' + crypto.randomBytes(32).toString('hex');
    await pool.query("INSERT INTO customer_password_reset_tokens(customer_id,token_hash,expires_at) VALUES($1,$2,now()+interval '10 minutes')", [customer.id, sha(token)]);
    const execute = (p, password) => invoke(route(createCustomerAuthRouter(p, { isTest: true, accountSecurity: {}, mailer: null }), '/password-reset/complete'), { body: { token, password } });
    const match = q => q.includes('FROM customer_password_reset_tokens') && q.endsWith('FOR UPDATE');
    const { results, lock } = await race(p => execute(p, 'First-Fixture-Password-123!'), p => execute(p, 'Second-Fixture-Password-123!'), match, match);
    assert.ok(results.every(x => x.status === 'fulfilled'), JSON.stringify(results));
    assert.deepEqual(results.map(x => x.value.status), [200, 400]);
    const state = (await pool.query(`SELECT (SELECT count(*)::int FROM customer_password_reset_tokens WHERE customer_id=c.id AND used_at IS NOT NULL) AS used,(SELECT version FROM account_security WHERE account_key='customer:'||c.id::text) AS version,(SELECT count(*)::int FROM audit_events WHERE action='customer.password.reset_completed' AND entity_id='customer:'||c.id::text) AS audit_count,c.password_hash FROM customers c WHERE c.id=$1`, [customer.id])).rows[0];
    assert.equal(state.used, 1); assert.equal(Number(state.version), 2); assert.equal(state.audit_count, 1); assert.equal(await bcrypt.compare('First-Fixture-Password-123!', state.password_hash), true);
    delete state.password_hash;
    return { i, lock, statuses: results.map(x => x.value.status), state, winnerHashVerified: true };
  });
  await family('held-loyalty-release-single-restore', async i => {
    const mode = ['future', 'past', 'null'][i % 3];
    const expIso = mode === 'future' ? new Date(Date.now() + 30 * 86400 * 1000).toISOString() : mode === 'past' ? new Date(Date.now() - 3600 * 1000).toISOString() : null;
    const cust = (await pool.query("INSERT INTO customers(email,full_name,phone) VALUES($1,'Synthetic Loyalty','0900000001') RETURNING id", ['hold-loy-' + i + '@example.invalid'])).rows[0];
    await pool.query("INSERT INTO customer_loyalty(customer_id,points_balance,lifetime_earned,expires_at) VALUES($1,600,1000,$2)", [cust.id, expIso]);
    await pool.query("INSERT INTO customer_loyalty_ledger(customer_id,type,points,balance_after,reason,event_key) VALUES($1,'earn',1000,1000,'Seed earn',$2)", [cust.id, 'seed-hold-earn-' + i]);
    const ordNum = 'STRICT-HOLD-LOY-' + i;
    const intent = (await pool.query(`INSERT INTO checkout_payment_intents(order_number,provider,provider_request_id,amount_vnd,status,expires_at,customer_id,held_loyalty_points,held_loyalty_expires_at)
      VALUES($1,'momo',$2,100000,'pending_provider',now()+interval '15 minutes',$3,400,$4) RETURNING id`, [ordNum, ordNum, cust.id, expIso])).rows[0];
    const match = q => q.includes('FROM checkout_payment_intents WHERE id = $1 FOR UPDATE');
    const execute = p => releaseCheckoutIntent(p, intent.id, 'released');
    const { results, lock } = await race(execute, execute, match, match);
    assert.ok(results.every(x => x.status === 'fulfilled'), JSON.stringify(results));
    const state = (await pool.query(`SELECT cl.points_balance,(SELECT COALESCE(SUM(points),0)::int FROM customer_loyalty_ledger WHERE customer_id=$1) AS ledger_sum,(SELECT status FROM checkout_payment_intents WHERE id=$2) AS intent_status FROM customer_loyalty cl WHERE cl.customer_id=$1`, [cust.id, intent.id])).rows[0];
    const expectedBalance = mode === 'past' ? 0 : 1000;
    assert.deepEqual(state, { points_balance: expectedBalance, ledger_sum: expectedBalance, intent_status: 'released' });
    return { i, mode, lock, state };
  });
  await family('loyalty-clawback-debt-settlement-replay', async i => {
    const initialBalance = i % 2 === 0 ? 700 : 300;
    const initialDebt = 450;
    const expectedPaid = Math.min(initialBalance, initialDebt);
    const cust = (await pool.query("INSERT INTO customers(email,full_name,phone) VALUES($1,'Synthetic Debt','0900000002') RETURNING id", ['debt-loy-' + i + '@example.invalid'])).rows[0];
    await pool.query("INSERT INTO customer_loyalty(customer_id,points_balance,lifetime_earned,clawback_debt_points,expires_at) VALUES($1,$2,$2,$3,now()+interval '30 days')", [cust.id, initialBalance, initialDebt]);
    await pool.query("INSERT INTO customer_loyalty_ledger(customer_id,type,points,balance_after,reason,event_key) VALUES($1,'earn',$2,$2,'Seed earn',$3)", [cust.id, initialBalance, 'seed-debt-earn-' + i]);
    const eventKey = 'strict-clawback-debt-' + i;
    const match = q => q.includes('FROM customer_loyalty WHERE customer_id = $1 FOR UPDATE');
    const execute = p => withTransaction(p, c => settleClawbackDebtInTx(c, { customerId: cust.id, balance: initialBalance, clawbackDebt: initialDebt, eventKey, reason: 'Strict native clawback replay' }));
    const { results, lock } = await race(execute, execute, match, match);
    assert.ok(results.every(x => x.status === 'fulfilled'), JSON.stringify(results));
    const paid = results.map(x => x.value.debtPaid).sort((a, b) => a - b);
    assert.deepEqual(paid, [0, expectedPaid]);
    const state = (await pool.query(`SELECT points_balance,clawback_debt_points,(SELECT COALESCE(SUM(points),0)::int FROM customer_loyalty_ledger WHERE customer_id=$1) AS ledger_sum,(SELECT count(*)::int FROM customer_loyalty_ledger WHERE event_key=$2) AS event_rows FROM customer_loyalty WHERE customer_id=$1`, [cust.id, eventKey])).rows[0];
    assert.deepEqual(state, { points_balance: initialBalance - expectedPaid, clawback_debt_points: initialDebt - expectedPaid, ledger_sum: initialBalance - expectedPaid, event_rows: 1 });
    return { i, lock, paid, state };
  });
  const mainWh = (await pool.query("SELECT id FROM warehouses WHERE code='MAIN'")).rows[0].id;
  const hcmWh = (await pool.query("INSERT INTO warehouses(code,name,address,active) VALUES('HCM','Synthetic Secondary','District 1',true) ON CONFLICT (code) DO UPDATE SET active=true RETURNING id")).rows[0].id;
  await family('inventory-multi-warehouse-last-units', async i => {
    const v = await product(i, 'mwh', 2);
    await withTransaction(pool, c => inventory.transferStock(c, { fromWarehouseId: mainWh, toWarehouseId: hcmWh, variantId: v.id, quantity: 1, reason: 'Split stock', requestKey: 'strict-mwh-seed-' + i, actor }));
    const a = await order('STRICT-MWH-A-' + i), b = await order('STRICT-MWH-B-' + i);
    const crossDrain = i % 2 === 0;
    const firstOp = p => withTransaction(p, c => inventory.reserveStock(c, { variantId: v.id, quantity: crossDrain ? 2 : 1, orderId: a.id, ...(crossDrain ? {} : { warehouseId: hcmWh }), actor }));
    const secondOp = crossDrain
      ? (p => withTransaction(p, c => inventory.reserveStock(c, { variantId: v.id, quantity: 1, orderId: b.id, warehouseId: hcmWh, actor })))
      : (p => withTransaction(p, c => inventory.adjustWarehouseStock(c, { warehouseId: hcmWh, variantId: v.id, delta: -1, expectedQuantity: 1, reason: 'Concurrent shrink', requestKey: 'strict-mwh-adj-' + i, actor })));
    const { results, lock } = await race(firstOp, secondOp, q => q.includes('FOR UPDATE OF v'), q => q.includes('FOR UPDATE OF v'));
    assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].status, 'rejected'); assert.equal(results[1].reason.status, 409);
    const state = (await pool.query(`SELECT v.stock_quantity,(SELECT SUM(quantity)::int FROM warehouse_stock WHERE variant_id=v.id) AS warehouse_quantity,(SELECT MIN(quantity)::int FROM warehouse_stock WHERE variant_id=v.id) AS min_wh_quantity,(SELECT COALESCE(SUM(quantity),0)::int FROM order_stock_allocations WHERE variant_id=v.id AND released_at IS NULL) AS allocated_qty FROM product_variants v WHERE v.id=$1`, [v.id])).rows[0];
    const expectedRem = crossDrain ? 0 : 1;
    assert.deepEqual(state, { stock_quantity: expectedRem, warehouse_quantity: expectedRem, min_wh_quantity: 0, allocated_qty: crossDrain ? 2 : 1 });
    return { i, crossDrain, lock, state, losingStatus: results[1].reason.status };
  });
  report.status = 'PASS';
})().catch(e => { report.status = 'FAIL'; report.error = { message: e.message, code: e.code || null, stack: e.stack }; process.exitCode = 1; }).finally(async () => {
  if (pool) await pool.end().catch(e => { report.poolEndError = e.message; process.exitCode = 1; });
  if (started) { try { command('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); report.clusterStopped = true; } catch (e) { report.clusterStopped = false; process.exitCode = 1; } }
  if (report.poolEndError || (started && report.clusterStopped !== true)) { report.status = 'FAIL'; report.cleanupFailed = true; }
  report.sourceHashesAfter = sourceHashes();
  report.sourceUnchanged = JSON.stringify(report.sourceHashesBefore) === JSON.stringify(report.sourceHashesAfter);
  if (!report.sourceUnchanged) { report.status = 'INVALID_SOURCE_CHANGED'; process.exitCode = 1; }
  report.finishedUTC = new Date().toISOString(); persist();
  console.log(JSON.stringify({ status: report.status, clusterStopped: report.clusterStopped, families: report.checks.map(x => ({ family: x.family, status: x.status, scenarios: x.scenarios.length, elapsedMs: x.elapsedMs })), error: report.error || null, report: path.join(output, 'native-interleavings.json') }));
});
