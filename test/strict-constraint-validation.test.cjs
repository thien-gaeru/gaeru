'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPglitePool } = require('./helpers/pglite-pool');
const { migrateDatabase, MIGRATION_FILES } = require('../src/migrate');
const file = 'audit-constraint-validation-20261130.sql';
const names = ['order_items_line_total_consistent', 'shopping_chat_files_bytea_cap'];
async function flags(pool) {
  return (await pool.query('SELECT conname, convalidated FROM pg_constraint WHERE conname = ANY($1) ORDER BY conname', [names])).rows;
}
async function legacy(t, { badMoney = false, oversized = false } = {}) {
  const pool = await createPglitePool({ migrate: false, t });
  await pool.query(`CREATE TABLE order_items(id integer PRIMARY KEY, unit_price_vnd bigint NOT NULL, quantity integer NOT NULL, line_total_vnd bigint NOT NULL);
    CREATE TABLE shopping_chat_files(id integer PRIMARY KEY, content bytea NOT NULL);
    INSERT INTO order_items VALUES(1, 101, 3, ${badMoney ? 302 : 303});
    INSERT INTO shopping_chat_files VALUES(1, repeat('x', ${oversized ? 26214401 : 26214400})::bytea);
    ALTER TABLE order_items ADD CONSTRAINT order_items_line_total_consistent CHECK(line_total_vnd = unit_price_vnd * quantity) NOT VALID;
    ALTER TABLE shopping_chat_files ADD CONSTRAINT shopping_chat_files_bytea_cap CHECK(octet_length(content) <= 26214400) NOT VALID;`);
  return pool;
}
test('fresh complete migrations validate all rows for the two legacy CHECK constraints', async t => {
  const pool = await createPglitePool({ t });
  const result = await flags(pool);
  assert.equal(result.length, 2);
  assert.ok(result.every(row => row.convalidated === true), JSON.stringify(result));
  assert.equal(MIGRATION_FILES.at(-1), file);
  assert.equal((await migrateDatabase(pool)).appliedCount, 0);
});
test('valid legacy rows, including the exact 25MiB chat boundary, validate without rewriting data', async t => {
  const pool = await legacy(t);
  const result = await migrateDatabase(pool, { migrationFiles: [file] });
  assert.equal(result.appliedCount, 1);
  assert.ok((await flags(pool)).every(row => row.convalidated));
  assert.deepEqual((await pool.query('SELECT * FROM order_items')).rows, [{ id: 1, unit_price_vnd: 101, quantity: 3, line_total_vnd: 303 }]);
  assert.equal((await pool.query('SELECT octet_length(content) AS size FROM shopping_chat_files')).rows[0].size, 26214400);
  assert.equal((await migrateDatabase(pool, { migrationFiles: [file] })).appliedCount, 0);
});
test('inconsistent historical money fails validation, leaves the recorded total intact and records no migration', async t => {
  const pool = await legacy(t, { badMoney: true });
  await assert.rejects(migrateDatabase(pool, { migrationFiles: [file] }), e => e.code === '23514' && e.migrationFile === file && e.constraint === names[0]);
  assert.equal((await pool.query('SELECT line_total_vnd FROM order_items WHERE id = 1')).rows[0].line_total_vnd, 302);
  assert.ok((await flags(pool)).every(row => !row.convalidated));
  assert.equal((await pool.query("SELECT to_regclass('public.schema_migrations') AS relation")).rows[0].relation, null);
});
test('oversized historical chat data rolls back both validations without truncating or deleting the attachment', async t => {
  const pool = await legacy(t, { oversized: true });
  await assert.rejects(migrateDatabase(pool, { migrationFiles: [file] }), e => e.code === '23514' && e.migrationFile === file && e.constraint === names[1]);
  assert.ok((await flags(pool)).every(row => !row.convalidated));
  assert.equal((await pool.query('SELECT octet_length(content) AS size FROM shopping_chat_files')).rows[0].size, 26214401);
  assert.equal((await pool.query("SELECT to_regclass('public.schema_migrations') AS relation")).rows[0].relation, null);
});
