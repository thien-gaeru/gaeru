'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase, MIGRATION_FILES, computeMigrationChecksum } = require('../src/migrate');

async function createPglitePool(t) {
  const db = await PGlite.create();
  t.after(() => db.close());
  async function rawQuery(sql, values) {
    const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
    return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
  }
  return {
    query: rawQuery,
    async connect() {
      return { query: rawQuery, release() {} };
    }
  };
}

const PRE_STAGE_F_FILES = MIGRATION_FILES.slice(0, MIGRATION_FILES.indexOf('remove-orders-is-test-20261207.sql'));

test('Stage F (E01): fresh install drops orders.is_test & orders_is_test_idx, keeps shipping metadata, and preserves operational-readiness checksum', async (t) => {
  const pool = await createPglitePool(t);
  const firstRun = await migrateDatabase(pool);
  assert.ok(firstRun.appliedCount >= 2);

  // Column orders.is_test and partial index orders_is_test_idx MUST be gone
  const isTestCol = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'orders' AND column_name = 'is_test'"
  );
  assert.equal(isTestCol.rows.length, 0);

  const isTestIdx = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'orders_is_test_idx'"
  );
  assert.equal(isTestIdx.rows.length, 0);

  // Shipping metadata columns from operational-readiness-20261206.sql MUST remain intact
  const metaCols = (await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'orders'
       AND column_name IN ('carrier_shipping_fee_vnd', 'shipping_subsidy_vnd', 'shipping_quote_snapshot')
     ORDER BY column_name`
  )).rows.map((r) => r.column_name);
  assert.deepEqual(metaCols, ['carrier_shipping_fee_vnd', 'shipping_quote_snapshot', 'shipping_subsidy_vnd']);

  // Historical operational-readiness-20261206.sql checksum MUST remain immutable and recorded
  const opSql = await fs.readFile(path.join(__dirname, '..', 'db', 'operational-readiness-20261206.sql'), 'utf8');
  const expectedChecksum = computeMigrationChecksum(opSql);
  const migRows = (await pool.query(
    "SELECT name, checksum_sha256 FROM schema_migrations WHERE name IN ('operational-readiness-20261206.sql', 'remove-orders-is-test-20261207.sql') ORDER BY name"
  )).rows;
  assert.equal(migRows.length, 2);
  assert.equal(migRows[0].name, 'operational-readiness-20261206.sql');
  assert.equal(migRows[0].checksum_sha256, expectedChecksum);

  // Rerun MUST be idempotent with 0 newly applied migrations and 0 checksum drift
  const secondRun = await migrateDatabase(pool);
  assert.equal(secondRun.appliedCount, 0);
});

test('Stage F (E01-upgrade): upgrading DB with real orders drops is_test cleanly while preserving real rows and shipping metadata', async (t) => {
  const pool = await createPglitePool(t);
  await migrateDatabase(pool, { migrationFiles: PRE_STAGE_F_FILES });

  const inserted = (await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test, carrier_shipping_fee_vnd, shipping_subsidy_vnd, shipping_quote_snapshot)
     VALUES('GR-STAGEF-REAL', 'Real Buyer', 'real@example.test', '0901234567', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 300000, 0, 300000, false, 25000, 25000, '{"routeCity":"Hà Nội"}'::jsonb)
     RETURNING id`
  )).rows[0];

  const upgrade = await migrateDatabase(pool);
  assert.ok(upgrade.appliedCount >= 1);
  assert.ok(upgrade.timings.some((m) => m.name === 'remove-orders-is-test-20261207.sql'));

  const row = (await pool.query(
    'SELECT order_number, carrier_shipping_fee_vnd, shipping_subsidy_vnd, shipping_quote_snapshot FROM orders WHERE id = $1',
    [inserted.id]
  )).rows[0];
  assert.equal(row.order_number, 'GR-STAGEF-REAL');
  assert.equal(Number(row.carrier_shipping_fee_vnd), 25000);
  assert.equal(Number(row.shipping_subsidy_vnd), 25000);
  assert.equal(row.shipping_quote_snapshot.routeCity, 'Hà Nội');
});

test('Stage F (E02): fail-closed guard aborts & rolls back when any is_test=true order exists', async (t) => {
  const pool = await createPglitePool(t);
  await migrateDatabase(pool, { migrationFiles: PRE_STAGE_F_FILES });

  await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('TEST-BLOCK-F', 'Legacy Test', 'legacy@example.test', '0901234567', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 300000, 0, 300000, true)`
  );

  await assert.rejects(
    () => migrateDatabase(pool),
    (err) => /Khong the bo is_test: van con don TEST/.test(String(err.message))
      && err.migrationFile === 'remove-orders-is-test-20261207.sql'
  );

  // Column, row, and schema_migrations MUST remain rolled back & intact
  const stillHasCol = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'orders' AND column_name = 'is_test'"
  );
  assert.equal(stillHasCol.rows.length, 1);
  const stillHasTestRow = await pool.query("SELECT is_test FROM orders WHERE order_number = 'TEST-BLOCK-F'");
  assert.equal(stillHasTestRow.rows[0]?.is_test, true);
  const notRecorded = await pool.query("SELECT name FROM schema_migrations WHERE name = 'remove-orders-is-test-20261207.sql'");
  assert.equal(notRecorded.rows.length, 0);
});

test('Stage F (RESTRICT): dependent SQL view blocks DROP COLUMN without breaking the view', async (t) => {
  const pool = await createPglitePool(t);
  await migrateDatabase(pool, { migrationFiles: PRE_STAGE_F_FILES });
  await pool.query('CREATE VIEW v_stage_f_dep AS SELECT id, is_test FROM orders');

  await assert.rejects(
    () => migrateDatabase(pool),
    (err) => err.code === '2BP01' || /depend/i.test(String(err.message))
  );

  // View and column remain intact after rollback
  const viewCheck = await pool.query('SELECT count(*)::int AS c FROM v_stage_f_dep');
  assert.equal(viewCheck.rows[0].c, 0);
  const notRecorded = await pool.query("SELECT name FROM schema_migrations WHERE name = 'remove-orders-is-test-20261207.sql'");
  assert.equal(notRecorded.rows.length, 0);
});
