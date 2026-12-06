'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const { migrateDatabase, MIGRATION_FILES } = require('../src/migrate');
const {
  loadSchemaContract,
  observeOrdersTestFlagSchema,
  assertSchemaCompatibility,
  verifyReleaseSchemaCompatibility,
  checkExistingWorkersSafeForDrop
} = require('../src/schema-contract');

const ROOT = path.resolve(__dirname, '..');
const PRE_STAGE_F_FILES = MIGRATION_FILES.slice(0, MIGRATION_FILES.indexOf('remove-orders-is-test-20261207.sql'));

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

function makeTempReleaseDir(t, contractObj, { withDropMigration = false, withClusterStatus = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-dep01-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (contractObj !== undefined) {
    fs.writeFileSync(path.join(dir, 'release-schema-contract.json'), typeof contractObj === 'string' ? contractObj : JSON.stringify(contractObj, null, 2));
  }
  if (withDropMigration) {
    fs.mkdirSync(path.join(dir, 'db'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'db', 'remove-orders-is-test-20261207.sql'), '-- stub');
  }
  if (withClusterStatus) {
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'logs', 'cluster-reload-status.json'), JSON.stringify(withClusterStatus));
  }
  return dir;
}

test('DEP-01: repository root release-schema-contract.json is valid and compatible with post-Stage-F schema', async (t) => {
  const contract = loadSchemaContract(ROOT);
  assert.equal(contract.contractVersion, 1);
  assert.deepEqual(contract.ordersTestFlag.supportedStates, ['present_empty', 'absent']);
  assert.equal(contract.ordersTestFlag.requireNoLegacyTestOrders, true);

  const pool = await createPglitePool(t);
  await migrateDatabase(pool);

  const res = await verifyReleaseSchemaCompatibility({
    releaseDir: ROOT,
    pool,
    reloadMode: 'restart'
  });
  assert.equal(res.compatible, true);
  assert.equal(res.state, 'absent');
  assert.equal(res.willDropColumn, false);
});

test('DEP-01 (DEP-T03/T06/T07/T08/T09): schema compatibility matrix blocks legacy TEST rows, incompatible rollback, and unsafe rolling drop', async (t) => {
  const pool = await createPglitePool(t);
  await migrateDatabase(pool, { migrationFiles: PRE_STAGE_F_FILES });

  // 1. Pre-Stage-F DB with 0 TEST orders -> observed present_empty
  const observedEmpty = await observeOrdersTestFlagSchema(pool);
  assert.equal(observedEmpty.state, 'present_empty');
  assert.equal(observedEmpty.migrationHistoryInconsistent, false);

  // Rolling drop from incompatible old app (missing contract or only supporting present_empty) MUST fail closed
  const oldAppDir = makeTempReleaseDir(t, {
    contractVersion: 1,
    ordersTestFlag: { supportedStates: ['present_empty', 'present_with_legacy'], requireNoLegacyTestOrders: false },
    migrationEpoch: 'legacy-v0'
  }, {
    withClusterStatus: {
      releaseSha: '06df1102b6cb1064da3c130e24892a184aad5fa8',
      workers: [{ slot: 0, pid: 100, alive: true, ready: true, releaseSha: '06df1102b6cb1064da3c130e24892a184aad5fa8' }]
    }
  });
  assert.equal(checkExistingWorkersSafeForDrop(oldAppDir, 'hup'), false);
  await assert.rejects(
    () => verifyReleaseSchemaCompatibility({ releaseDir: ROOT, appDir: oldAppDir, pool, reloadMode: 'hup' }),
    (err) => err.code === 'OLD_WORKERS_NOT_DRAINED_OR_COMPATIBLE'
  );

  // Rolling drop from verified compatible Stage E app (all workers ready on contract supporting absent) MUST pass
  const stageEAppDir = makeTempReleaseDir(t, {
    contractVersion: 1,
    ordersTestFlag: { supportedStates: ['present_empty', 'absent'], requireNoLegacyTestOrders: true },
    migrationEpoch: 'orders-test-flag-contract-v1'
  }, {
    withClusterStatus: {
      releaseSha: '9ee7ccffcf5c46898f49b899959842d3c38a6b4e',
      workers: [
        { slot: 0, pid: 101, alive: true, ready: true, releaseSha: '9ee7ccffcf5c46898f49b899959842d3c38a6b4e' },
        { slot: 1, pid: 102, alive: true, ready: true, releaseSha: '9ee7ccffcf5c46898f49b899959842d3c38a6b4e' }
      ]
    }
  });
  assert.equal(checkExistingWorkersSafeForDrop(stageEAppDir, 'hup'), true);
  const okDrop = await verifyReleaseSchemaCompatibility({ releaseDir: ROOT, appDir: stageEAppDir, pool, reloadMode: 'hup' });
  assert.equal(okDrop.compatible, true);
  assert.equal(okDrop.willDropColumn, true);

  // 2. Seed a legacy TEST order -> Stage E/F contract MUST fail closed with LEGACY_TEST_ORDERS_PRESENT
  await pool.query(
    `INSERT INTO orders(order_number, customer_name, email, phone, address, city, payment_method, payment_status, status, subtotal_vnd, shipping_fee_vnd, total_vnd, is_test)
     VALUES('TEST-DEP-01', 'Test Buyer', 'dep01@example.test', '0901234567', '12 Le Loi', 'Hà Nội', 'cod', 'pending', 'pending', 200000, 0, 200000, true)`
  );
  const observedLegacy = await observeOrdersTestFlagSchema(pool);
  assert.equal(observedLegacy.state, 'present_with_legacy');
  await assert.rejects(
    () => verifyReleaseSchemaCompatibility({ releaseDir: ROOT, pool, reloadMode: 'restart' }),
    (err) => err.code === 'LEGACY_TEST_ORDERS_PRESENT'
  );

  // Clean legacy TEST row and finish Stage F migration
  await pool.query("DELETE FROM orders WHERE order_number = 'TEST-DEP-01'");
  await migrateDatabase(pool);

  // 3. Post-Stage-F rollback to old binary supporting only present_* MUST fail closed with RELEASE_SCHEMA_INCOMPATIBLE
  await assert.rejects(
    () => verifyReleaseSchemaCompatibility({ releaseDir: oldAppDir, pool, reloadMode: 'restart' }),
    (err) => err.code === 'RELEASE_SCHEMA_INCOMPATIBLE'
  );

  // 4. Post-Stage-F rollback to compatible Stage E contract supporting absent MUST succeed
  const okRollback = await verifyReleaseSchemaCompatibility({ releaseDir: stageEAppDir, pool, reloadMode: 'restart' });
  assert.equal(okRollback.compatible, true);
  assert.equal(okRollback.state, 'absent');
});

test('DEP-01 (DEP-T10): missing/invalid manifest, inconsistent migration history, and failed DB probe fail closed', async (t) => {
  const missingDir = makeTempReleaseDir(t, undefined);
  assert.throws(() => loadSchemaContract(missingDir), (err) => err.code === 'SCHEMA_CONTRACT_MISSING');

  const brokenDir = makeTempReleaseDir(t, '{not-json');
  assert.throws(() => loadSchemaContract(brokenDir), (err) => err.code === 'SCHEMA_CONTRACT_INVALID');

  const badStateDir = makeTempReleaseDir(t, {
    contractVersion: 1,
    ordersTestFlag: { supportedStates: ['bogus'], requireNoLegacyTestOrders: true },
    migrationEpoch: 'bad'
  });
  assert.throws(() => loadSchemaContract(badStateDir), (err) => err.code === 'SCHEMA_CONTRACT_INVALID');

  const contract = loadSchemaContract(ROOT);
  assert.throws(
    () => assertSchemaCompatibility(contract, { state: 'unknown', reason: 'DB_TIMEOUT' }),
    (err) => err.code === 'SCHEMA_COMPATIBILITY_UNKNOWN'
  );
  assert.throws(
    () => assertSchemaCompatibility(contract, { state: 'absent', migrationHistoryInconsistent: true }),
    (err) => err.code === 'SCHEMA_MIGRATION_HISTORY_INCONSISTENT'
  );

  // Broken pool probe MUST return state=unknown and fail closed
  const brokenPool = {
    async connect() {
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    }
  };
  const observedFail = await observeOrdersTestFlagSchema(brokenPool);
  assert.equal(observedFail.state, 'unknown');
  await assert.rejects(
    () => verifyReleaseSchemaCompatibility({ releaseDir: ROOT, pool: brokenPool }),
    (err) => err.code === 'SCHEMA_COMPATIBILITY_UNKNOWN'
  );
});
