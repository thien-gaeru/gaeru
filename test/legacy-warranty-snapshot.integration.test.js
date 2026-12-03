const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase, MIGRATION_FILES } = require('../src/migrate');

test('legacy warranty rights survive category changes and existing pending orders are reconciled', async t => {
  const db = await PGlite.create();
  const pool = {
    async query(sql, values) {
      const result = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
      return { ...result, rows: result?.rows || [], rowCount: result?.affectedRows ?? result?.rows?.length ?? 0 };
    },
    async connect() { return { query: pool.query, release() {} }; }
  };
  t.after(() => db.close());
  const initial = MIGRATION_FILES.indexOf('product-group-warranty-20261202.sql');
  const fix = MIGRATION_FILES.indexOf('legacy-warranty-snapshot-20261203.sql');
  assert.ok(initial >= 0 && fix > initial);
  await migrateDatabase(pool, { migrationFiles: MIGRATION_FILES.slice(0, initial) });

  const { rows: [audio] } = await pool.query("INSERT INTO products(slug,name,category,active) VALUES('legacy-audio-fixture','Legacy Audio','audio',true) RETURNING id");
  const { rows: [accessory] } = await pool.query("INSERT INTO products(slug,name,category,active) VALUES('legacy-accessory-fixture','Legacy Accessory','accessory',true) RETURNING id");
  async function variant(product, sku) {
    return (await pool.query("INSERT INTO product_variants(product_id,sku,name,price_vnd,active) VALUES($1,$2,'Standard',100,true) RETURNING id", [product.id,sku])).rows[0];
  }
  const device = await variant(audio,'LEGACY-AUDIO-FIX');
  const part = await variant(accessory,'LEGACY-ACCESSORY-FIX');
  async function order(number, item, name, sku) {
    const { rows: [record] } = await pool.query(
      "INSERT INTO orders(order_number,customer_name,email,phone,address,city,payment_method,subtotal_vnd,total_vnd) VALUES($1,'Tester','test@example.invalid','0900000000','Address','City','cod',100,100) RETURNING id", [number]);
    const { rows: [line] } = await pool.query(
      "INSERT INTO order_items(order_id,variant_id,product_name,variant_name,sku,unit_price_vnd,quantity,line_total_vnd) VALUES($1,$2,$3,'Standard',$4,100,1,100) RETURNING id",
      [record.id,item.id,name,sku]);
    return { id: record.id, itemId: line.id };
  }
  const waiting = await order('LEGACY-FIX-WAIT',device,'Legacy Audio','LEGACY-AUDIO-FIX');
  const alreadyPaid = await order('LEGACY-FIX-PAID',device,'Legacy Audio','LEGACY-AUDIO-FIX');
  const cancelled = await order('LEGACY-FIX-CANCEL',device,'Legacy Audio','LEGACY-AUDIO-FIX');
  const withdrawn = await order('LEGACY-FIX-WITHDRAWN',device,'Legacy Audio','LEGACY-AUDIO-FIX');
  const returned = await order('LEGACY-FIX-RETURNED',device,'Legacy Audio','LEGACY-AUDIO-FIX');
  const anonymous = await order('LEGACY-FIX-ANONYMOUS',device,'Legacy Audio','LEGACY-AUDIO-FIX');
  const unknown = await order('LEGACY-FIX-UNKNOWN',part,'Legacy Accessory','LEGACY-ACCESSORY-FIX');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM warranty_activations WHERE order_item_id=$1', [unknown.itemId])).rows[0].n,0);
  await pool.query("UPDATE orders SET status='cancelled' WHERE id=$1", [cancelled.id]);
  await pool.query('UPDATE warranty_activations SET withdrawn_at=now() WHERE order_item_id=$1',[withdrawn.itemId]);
  await pool.query("UPDATE orders SET anonymized_at=now() WHERE id=$1",[anonymous.id]);
  await migrateDatabase(pool, { migrationFiles: MIGRATION_FILES.slice(0, fix) });

  await pool.query("UPDATE products SET category='accessory' WHERE id=$1", [audio.id]);
  await pool.query("UPDATE products SET category='audio' WHERE id=$1", [accessory.id]);
  await pool.query("UPDATE orders SET status='completed',payment_status='paid' WHERE id=$1", [alreadyPaid.id]);
  await pool.query("UPDATE orders SET status='completed',payment_status='paid' WHERE id IN ($1,$2,$3)", [withdrawn.id,returned.id,anonymous.id]);
  await pool.query('UPDATE orders SET return_completed_at=now() WHERE id=$1',[returned.id]);
  assert.equal((await pool.query('SELECT status FROM warranty_activations WHERE order_item_id=$1', [alreadyPaid.itemId])).rows[0].status,'pending');

  await migrateDatabase(pool);
  assert.deepEqual((await pool.query('SELECT warranty_months FROM order_items WHERE id=$1',[waiting.itemId])).rows[0],{warranty_months:12});
  assert.equal((await pool.query('SELECT status FROM warranty_activations WHERE order_item_id=$1',[alreadyPaid.itemId])).rows[0].status,'active');
  assert.equal((await pool.query('SELECT status FROM warranty_activations WHERE order_item_id=$1',[cancelled.itemId])).rows[0].status,'rejected');
  assert.equal((await pool.query('SELECT status FROM warranty_activations WHERE order_item_id=$1',[withdrawn.itemId])).rows[0].status,'pending');
  assert.equal((await pool.query('SELECT status FROM warranty_activations WHERE order_item_id=$1',[returned.itemId])).rows[0].status,'rejected');
  assert.equal((await pool.query('SELECT status FROM warranty_activations WHERE order_item_id=$1',[anonymous.itemId])).rows[0].status,'pending');
  assert.equal((await pool.query('SELECT warranty_months FROM order_items WHERE id=$1',[unknown.itemId])).rows[0].warranty_months,null);
  await pool.query("UPDATE orders SET status='completed',payment_status='paid' WHERE id IN ($1,$2)",[waiting.id,unknown.id]);
  assert.equal((await pool.query('SELECT status FROM warranty_activations WHERE order_item_id=$1',[waiting.itemId])).rows[0].status,'active');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM warranty_activations WHERE order_item_id=$1',[unknown.itemId])).rows[0].n,0);
  const before = (await pool.query('SELECT id,status,version FROM warranty_activations WHERE order_item_id=$1',[alreadyPaid.itemId])).rows;
  await migrateDatabase(pool);
  await pool.query('SELECT sync_website_warranty($1)',[alreadyPaid.id]);
  assert.deepEqual((await pool.query('SELECT id,status,version FROM warranty_activations WHERE order_item_id=$1',[alreadyPaid.itemId])).rows,before);
});
