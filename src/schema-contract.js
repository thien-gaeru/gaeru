'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const VALID_ORDERS_TEST_FLAG_STATES = Object.freeze([
  'present_with_legacy',
  'present_empty',
  'absent'
]);

const VALID_CHECKOUT_PROTOCOL_STATES = Object.freeze([
  'legacy',
  'issued_ledger_v1'
]);

function contractError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, details);
  return err;
}

function validateSchemaContract(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw contractError('SCHEMA_CONTRACT_INVALID', 'Manifest release-schema-contract.json không hợp lệ.');
  }
  if (raw.contractVersion !== 1) {
    throw contractError('SCHEMA_CONTRACT_INVALID', `Phiên bản schema contract không được hỗ trợ: ${raw.contractVersion}`);
  }
  if (typeof raw.migrationEpoch !== 'string' || !raw.migrationEpoch.trim()) {
    throw contractError('SCHEMA_CONTRACT_INVALID', 'Thiếu migrationEpoch trong release-schema-contract.json.');
  }
  const flag = raw.ordersTestFlag;
  if (!flag || typeof flag !== 'object' || Array.isArray(flag)) {
    throw contractError('SCHEMA_CONTRACT_INVALID', 'Thiếu ordersTestFlag trong release-schema-contract.json.');
  }
  if (!Array.isArray(flag.supportedStates) || flag.supportedStates.length === 0) {
    throw contractError('SCHEMA_CONTRACT_INVALID', 'ordersTestFlag.supportedStates phải là mảng không rỗng.');
  }
  for (const state of flag.supportedStates) {
    if (!VALID_ORDERS_TEST_FLAG_STATES.includes(state)) {
      throw contractError('SCHEMA_CONTRACT_INVALID', `Trạng thái schema không hợp lệ trong contract: ${state}`);
    }
  }
  if (typeof flag.requireNoLegacyTestOrders !== 'boolean') {
    throw contractError('SCHEMA_CONTRACT_INVALID', 'ordersTestFlag.requireNoLegacyTestOrders phải là boolean.');
  }

  let checkoutAttemptProtocol;
  if (raw.checkoutAttemptProtocol === undefined) {
    // Manifests created before checkout-attempt-lifetime.sql do not declare checkoutAttemptProtocol
    // and only support pre-ledger client-generated keys.
    checkoutAttemptProtocol = {
      supportedStates: ['legacy'],
      requiresIssuedKeys: false,
      implicitLegacy: true
    };
  } else {
    const proto = raw.checkoutAttemptProtocol;
    if (!proto || typeof proto !== 'object' || Array.isArray(proto)) {
      throw contractError('SCHEMA_CONTRACT_INVALID', 'checkoutAttemptProtocol trong release-schema-contract.json không hợp lệ.');
    }
    if (!Array.isArray(proto.supportedStates) || proto.supportedStates.length === 0) {
      throw contractError('SCHEMA_CONTRACT_INVALID', 'checkoutAttemptProtocol.supportedStates phải là mảng không rỗng.');
    }
    for (const state of proto.supportedStates) {
      if (!VALID_CHECKOUT_PROTOCOL_STATES.includes(state)) {
        throw contractError('SCHEMA_CONTRACT_INVALID', `Trạng thái checkoutAttemptProtocol không hợp lệ: ${state}`);
      }
    }
    if (typeof proto.requiresIssuedKeys !== 'boolean') {
      throw contractError('SCHEMA_CONTRACT_INVALID', 'checkoutAttemptProtocol.requiresIssuedKeys phải là boolean.');
    }
    checkoutAttemptProtocol = {
      supportedStates: [...new Set(proto.supportedStates)],
      requiresIssuedKeys: proto.requiresIssuedKeys,
      implicitLegacy: false
    };
  }

  return {
    contractVersion: raw.contractVersion,
    migrationEpoch: raw.migrationEpoch.trim(),
    ordersTestFlag: {
      supportedStates: [...new Set(flag.supportedStates)],
      requireNoLegacyTestOrders: flag.requireNoLegacyTestOrders
    },
    checkoutAttemptProtocol
  };
}

function loadSchemaContract(releaseDir) {
  const manifestPath = path.join(String(releaseDir || ''), 'release-schema-contract.json');
  let stat;
  try {
    stat = fs.lstatSync(manifestPath);
  } catch {
    throw contractError('SCHEMA_CONTRACT_MISSING', `Không tìm thấy release-schema-contract.json tại ${releaseDir}.`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw contractError('SCHEMA_CONTRACT_INVALID', 'release-schema-contract.json phải là tệp thường, không phải symlink.');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw contractError('SCHEMA_CONTRACT_INVALID', 'Không thể phân tích JSON của release-schema-contract.json.');
  }
  return validateSchemaContract(parsed);
}

async function observeOrdersTestFlagSchema(poolOrClient) {
  const hasConnect = poolOrClient && typeof poolOrClient.connect === 'function';
  let client = null;
  let inTx = false;
  try {
    client = hasConnect ? await poolOrClient.connect() : poolOrClient;
    await client.query('BEGIN TRANSACTION READ ONLY');
    inTx = true;
    await client.query("SET LOCAL statement_timeout = '5s'").catch(() => {});

    const meta = (await client.query(
      `SELECT current_database() AS database_name,
              current_schema() AS schema_name,
              EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = current_schema() AND table_name = 'orders'
              ) AS has_orders_table,
              EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema()
                  AND table_name = 'orders'
                  AND column_name = 'is_test'
              ) AS has_is_test,
              EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = current_schema() AND table_name = 'schema_migrations'
              ) AS has_migrations_table,
              EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = current_schema() AND table_name = 'checkout_attempt_ledger'
              ) AS has_checkout_ledger_table,
              EXISTS (
                SELECT 1 FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = current_schema()
                  AND c.relname = 'order_idempotency_keys'
                  AND t.tgname = 'order_checkout_abandoned_guard'
                  AND NOT t.tgisinternal
              ) AS has_abandoned_guard_trigger,
              EXISTS (
                SELECT 1 FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = current_schema()
                  AND c.relname = 'order_idempotency_keys'
                  AND t.tgname = 'checkout_record_claim'
                  AND NOT t.tgisinternal
              ) AS has_record_claim_trigger,
              EXISTS (
                SELECT 1 FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = current_schema()
                  AND c.relname = 'order_idempotency_keys'
                  AND t.tgname = 'checkout_protect_sweep'
                  AND NOT t.tgisinternal
              ) AS has_protect_sweep_trigger,
              EXISTS (
                SELECT 1 FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = current_schema()
                  AND c.relname = 'checkout_abandoned_attempts'
                  AND t.tgname = 'checkout_guard_close'
                  AND NOT t.tgisinternal
              ) AS has_guard_close_trigger,
              EXISTS (
                SELECT 1 FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = current_schema()
                  AND p.proname = 'gaeru_guard_abandoned_checkout'
                  AND p.prosrc LIKE '%checkout_attempt_ledger%'
              ) AS guard_requires_issued_ledger`
    )).rows[0];

    if (!meta || !meta.has_orders_table) {
      await client.query('ROLLBACK');
      inTx = false;
      return {
        state: 'unknown',
        reason: 'ORDERS_TABLE_MISSING',
        databaseName: meta?.database_name || null,
        schemaName: meta?.schema_name || null,
        hasIsTest: false,
        hasLegacyTestOrders: null,
        migrationHistoryInconsistent: false,
        appliedMigrations: [],
        checkoutProtocol: {
          state: 'unknown',
          reason: 'ORDERS_TABLE_MISSING',
          inconsistent: false
        }
      };
    }

    let appliedMigrations = [];
    if (meta.has_migrations_table) {
      const migRows = (await client.query(
        `SELECT name, applied_at, checksum_sha256
         FROM schema_migrations
         WHERE name IN (
           'operational-readiness-20261206.sql',
           'remove-orders-is-test-20261207.sql',
           'checkout-attempt-lifetime.sql'
         )
         ORDER BY name`
      )).rows;
      appliedMigrations = migRows;
    }

    const hasOpMig = appliedMigrations.some((r) => r.name === 'operational-readiness-20261206.sql');
    const hasDropMig = appliedMigrations.some((r) => r.name === 'remove-orders-is-test-20261207.sql');
    const hasCheckoutLifetimeMig = appliedMigrations.some((r) => r.name === 'checkout-attempt-lifetime.sql');
    const hasIsTest = Boolean(meta.has_is_test);

    // Consistency checks between schema_migrations ledger and actual orders.is_test column
    const migrationHistoryInconsistent = Boolean(
      (hasDropMig && hasIsTest)
      || (hasOpMig && !hasDropMig && !hasIsTest)
    );

    const hasCheckoutLedgerTable = Boolean(meta.has_checkout_ledger_table);
    const hasAbandonedGuardTrigger = Boolean(meta.has_abandoned_guard_trigger);
    const hasRecordClaimTrigger = Boolean(meta.has_record_claim_trigger);
    const hasProtectSweepTrigger = Boolean(meta.has_protect_sweep_trigger);
    const hasGuardCloseTrigger = Boolean(meta.has_guard_close_trigger);
    const guardRequiresIssuedLedger = Boolean(meta.guard_requires_issued_ledger);

    const hasAnyLedgerArtifact = (
      hasCheckoutLedgerTable
      || hasRecordClaimTrigger
      || hasProtectSweepTrigger
      || hasGuardCloseTrigger
      || guardRequiresIssuedLedger
      || hasCheckoutLifetimeMig
    );
    const hasCompleteLedgerSchema = (
      hasCheckoutLedgerTable
      && hasAbandonedGuardTrigger
      && hasRecordClaimTrigger
      && hasProtectSweepTrigger
      && hasGuardCloseTrigger
      && guardRequiresIssuedLedger
      && (!meta.has_migrations_table || hasCheckoutLifetimeMig)
    );
    const checkoutInconsistent = Boolean(hasAnyLedgerArtifact && !hasCompleteLedgerSchema);
    const checkoutState = checkoutInconsistent
      ? 'inconsistent'
      : (hasCompleteLedgerSchema ? 'issued_ledger_v1' : 'legacy');

    const checkoutProtocol = {
      state: checkoutState,
      inconsistent: checkoutInconsistent,
      hasLedgerTable: hasCheckoutLedgerTable,
      hasAbandonedGuardTrigger,
      hasRecordClaimTrigger,
      hasProtectSweepTrigger,
      hasGuardCloseTrigger,
      guardRequiresIssuedLedger,
      hasLifetimeMigration: hasCheckoutLifetimeMig
    };

    let hasLegacyTestOrders = false;
    if (hasIsTest) {
      const legacyRow = (await client.query(
        'SELECT EXISTS (SELECT 1 FROM orders WHERE is_test IS TRUE) AS has_legacy_test'
      )).rows[0];
      hasLegacyTestOrders = Boolean(legacyRow?.has_legacy_test);
    }

    await client.query('COMMIT');
    inTx = false;

    const state = !hasIsTest
      ? 'absent'
      : (hasLegacyTestOrders ? 'present_with_legacy' : 'present_empty');

    return {
      state,
      databaseName: meta.database_name,
      schemaName: meta.schema_name,
      hasIsTest,
      hasLegacyTestOrders,
      migrationHistoryInconsistent,
      appliedMigrations: appliedMigrations.map((r) => ({
        name: r.name,
        appliedAt: r.applied_at,
        checksumPrefix: r.checksum_sha256 ? String(r.checksum_sha256).slice(0, 12) : null
      })),
      checkoutProtocol
    };
  } catch (err) {
    if (client && inTx) {
      await client.query('ROLLBACK').catch(() => {});
    }
    return {
      state: 'unknown',
      reason: err?.code || 'DB_PROBE_FAILED',
      hasIsTest: null,
      hasLegacyTestOrders: null,
      migrationHistoryInconsistent: false,
      appliedMigrations: [],
      checkoutProtocol: {
        state: 'unknown',
        reason: err?.code || 'DB_PROBE_FAILED',
        inconsistent: false
      }
    };
  } finally {
    if (hasConnect && client && typeof client.release === 'function') {
      client.release();
    }
  }
}

function assertSchemaCompatibility(contract, observed, options = {}) {
  if (!contract || !observed || observed.state === 'unknown') {
    throw contractError(
      'SCHEMA_COMPATIBILITY_UNKNOWN',
      `Không thể xác minh trạng thái tương thích schema (${observed?.reason || 'unknown'}).`,
      { observed }
    );
  }
  const normalizedContract = validateSchemaContract(contract);
  if (observed.migrationHistoryInconsistent) {
    throw contractError(
      'SCHEMA_MIGRATION_HISTORY_INCONSISTENT',
      'Lịch sử schema_migrations không khớp với trạng thái thực tế của cột orders.is_test.',
      { observed }
    );
  }
  if (normalizedContract.ordersTestFlag.requireNoLegacyTestOrders && observed.state === 'present_with_legacy') {
    throw contractError(
      'LEGACY_TEST_ORDERS_PRESENT',
      'Còn đơn TEST lịch sử trong bảng orders; không thể triển khai bản phát hành không còn bộ lọc TEST.',
      { observed }
    );
  }
  if (!normalizedContract.ordersTestFlag.supportedStates.includes(observed.state)) {
    throw contractError(
      'RELEASE_SCHEMA_INCOMPATIBLE',
      `Bản phát hành (${normalizedContract.migrationEpoch}) không tương thích với trạng thái schema '${observed.state}'.`,
      { observed, contract: normalizedContract }
    );
  }
  if (options.willDropColumn && !options.allExistingWorkersSafe) {
    throw contractError(
      'OLD_WORKERS_NOT_DRAINED_OR_COMPATIBLE',
      'Không thể chạy migration xóa cột orders.is_test khi vẫn còn worker phiên bản cũ chưa tương thích hoặc chưa dừng.',
      { observed }
    );
  }

  const checkoutObserved = observed.checkoutProtocol;
  if (checkoutObserved) {
    if (checkoutObserved.state === 'unknown') {
      throw contractError(
        'CHECKOUT_SCHEMA_UNKNOWN',
        `Không thể xác minh trạng thái giao thức checkout ledger (${checkoutObserved.reason || 'unknown'}).`,
        { observed }
      );
    }
    if (checkoutObserved.inconsistent || checkoutObserved.state === 'inconsistent') {
      throw contractError(
        'CHECKOUT_SCHEMA_INCONSISTENT',
        'Trạng thái bảng checkout_attempt_ledger, trigger bảo vệ và lịch sử schema_migrations không đồng nhất.',
        { observed }
      );
    }
    if (!normalizedContract.checkoutAttemptProtocol.supportedStates.includes(checkoutObserved.state)) {
      throw contractError(
        'CHECKOUT_SCHEMA_INCOMPATIBLE',
        `Bản phát hành (${normalizedContract.migrationEpoch}) không hỗ trợ giao thức checkout '${checkoutObserved.state}' (cần roll-forward bản hỗ trợ issued_ledger_v1).`,
        { observed, contract: normalizedContract }
      );
    }
    if (options.willActivateCheckoutLedger && !options.allExistingWorkersSafeForCheckoutLedger) {
      throw contractError(
        'CHECKOUT_PROTOCOL_CUTOVER_UNSAFE',
        'Không thể kích hoạt checkout_attempt_ledger qua rolling HUP khi vẫn còn worker cũ không hỗ trợ khóa do máy chủ cấp; cần restart cutover.',
        { observed }
      );
    }
  }

  return {
    compatible: true,
    state: observed.state,
    checkoutProtocolState: checkoutObserved?.state || null,
    migrationEpoch: normalizedContract.migrationEpoch
  };
}

function targetReleaseIncludesDropMigration(releaseDir) {
  const dropPath = path.join(String(releaseDir || ''), 'db', 'remove-orders-is-test-20261207.sql');
  try {
    return fs.lstatSync(dropPath).isFile();
  } catch {
    return false;
  }
}

function targetReleaseIncludesCheckoutLedgerMigration(releaseDir) {
  const ledgerPath = path.join(String(releaseDir || ''), 'db', 'checkout-attempt-lifetime.sql');
  try {
    return fs.lstatSync(ledgerPath).isFile();
  } catch {
    return false;
  }
}

function checkExistingWorkersMatchPredicate(appDir, reloadMode, contractPredicate) {
  if (reloadMode === 'restart') return true;
  if (!appDir) return false;
  try {
    const activeContract = loadSchemaContract(appDir);
    if (!contractPredicate(activeContract)) {
      return false;
    }
    const statusPath = path.join(appDir, 'logs', 'cluster-reload-status.json');
    if (!fs.existsSync(statusPath)) return false;
    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    const workers = Array.isArray(status.workers) ? status.workers : [];
    if (!workers.length || !status.releaseSha) return false;
    return workers.every((w) => w && w.alive && w.ready && w.releaseSha === status.releaseSha);
  } catch {
    return false;
  }
}

function checkExistingWorkersSafeForDrop(appDir, reloadMode = 'restart') {
  return checkExistingWorkersMatchPredicate(
    appDir,
    reloadMode,
    (activeContract) => activeContract.ordersTestFlag.supportedStates.includes('absent')
  );
}

function checkExistingWorkersSafeForCheckoutLedger(appDir, reloadMode = 'restart') {
  return checkExistingWorkersMatchPredicate(
    appDir,
    reloadMode,
    (activeContract) => activeContract.checkoutAttemptProtocol.supportedStates.includes('issued_ledger_v1')
  );
}

async function verifyReleaseSchemaCompatibility({
  releaseDir,
  pool,
  appDir = null,
  reloadMode = 'restart',
  willDropColumn = null,
  allExistingWorkersSafe = null,
  willActivateCheckoutLedger = null,
  allExistingWorkersSafeForCheckoutLedger = null
}) {
  const contract = loadSchemaContract(releaseDir);
  const observed = await observeOrdersTestFlagSchema(pool);
  const effectiveWillDrop = willDropColumn === null
    ? Boolean(observed.hasIsTest && targetReleaseIncludesDropMigration(releaseDir))
    : Boolean(willDropColumn);
  const effectiveWorkersSafe = allExistingWorkersSafe === null
    ? checkExistingWorkersSafeForDrop(appDir, reloadMode)
    : Boolean(allExistingWorkersSafe);
  const effectiveWillActivateCheckoutLedger = willActivateCheckoutLedger === null
    ? Boolean(observed.checkoutProtocol?.state === 'legacy' && targetReleaseIncludesCheckoutLedgerMigration(releaseDir))
    : Boolean(willActivateCheckoutLedger);
  const effectiveWorkersSafeForCheckoutLedger = allExistingWorkersSafeForCheckoutLedger === null
    ? checkExistingWorkersSafeForCheckoutLedger(appDir, reloadMode)
    : Boolean(allExistingWorkersSafeForCheckoutLedger);

  const verdict = assertSchemaCompatibility(contract, observed, {
    willDropColumn: effectiveWillDrop,
    allExistingWorkersSafe: effectiveWorkersSafe,
    willActivateCheckoutLedger: effectiveWillActivateCheckoutLedger,
    allExistingWorkersSafeForCheckoutLedger: effectiveWorkersSafeForCheckoutLedger
  });
  return {
    ...verdict,
    observed,
    contract,
    willDropColumn: effectiveWillDrop,
    allExistingWorkersSafe: effectiveWorkersSafe,
    willActivateCheckoutLedger: effectiveWillActivateCheckoutLedger,
    allExistingWorkersSafeForCheckoutLedger: effectiveWorkersSafeForCheckoutLedger
  };
}

function parseCliArgs(argv) {
  const args = {
    releaseDir: null,
    appDir: null,
    reloadMode: 'restart',
    strictEnvFile: false,
    expectedDbIdentity: null
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--release-dir' && argv[i + 1]) args.releaseDir = argv[++i];
    else if (token === '--app-dir' && argv[i + 1]) args.appDir = argv[++i];
    else if (token === '--reload-mode' && argv[i + 1]) args.reloadMode = argv[++i];
    else if (token === '--strict-env-file') args.strictEnvFile = true;
    else if (token === '--expected-db-identity' && argv[i + 1]) args.expectedDbIdentity = argv[++i];
  }
  return args;
}

async function observeDatabaseIdentity(pool) {
  const res = await pool.query(
    `SELECT current_database() AS db_name,
            COALESCE(host(inet_server_addr()), 'local') AS server_addr,
            COALESCE(inet_server_port()::text, '') AS server_port,
            (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db_oid`
  );
  const row = res?.rows?.[0] || {};
  const dbName = String(row.db_name || '');
  const serverAddr = String(row.server_addr || 'local');
  const serverPort = String(row.server_port || '');
  const dbOid = String(row.db_oid || '');
  return {
    dbName,
    serverAddr,
    serverPort,
    dbOid,
    token: `${dbName}|${serverPort}|${dbOid}`
  };
}

async function runCli(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  if (!args.releaseDir) {
    throw contractError('INVALID_ARGS', 'Cần truyền --release-dir <path>.');
  }
  const envDir = args.appDir || process.cwd();
  const appRequire = fs.existsSync(path.join(envDir, 'package.json'))
    ? createRequire(path.join(envDir, 'package.json'))
    : require;
  const envFile = path.join(envDir, '.env');
  if (fs.existsSync(envFile)) {
    appRequire('dotenv').config({ path: envFile, override: Boolean(args.strictEnvFile), quiet: true });
  }
  const { loadConfig } = appRequire('./src/config');
  const { createPool } = appRequire('./src/db');
  const pool = createPool(loadConfig());
  try {
    const expectedIdentity = String(args.expectedDbIdentity || process.env.GAERU_EXPECTED_DB_IDENTITY || '').trim();
    let databaseIdentity = null;
    if (expectedIdentity) {
      databaseIdentity = await observeDatabaseIdentity(pool);
      if (databaseIdentity.token !== expectedIdentity) {
        throw contractError(
          'DB_TARGET_MISMATCH',
          `Schema gate đã kết nối nhầm database (${databaseIdentity.token}), khác đích vừa khôi phục (${expectedIdentity}).`
        );
      }
    }
    const res = await verifyReleaseSchemaCompatibility({
      releaseDir: args.releaseDir,
      appDir: args.appDir,
      reloadMode: args.reloadMode,
      pool
    });
    console.log(JSON.stringify({
      ok: true,
      state: res.state,
      checkoutProtocolState: res.checkoutProtocolState,
      migrationEpoch: res.migrationEpoch,
      willDropColumn: res.willDropColumn,
      allExistingWorkersSafe: res.allExistingWorkersSafe,
      willActivateCheckoutLedger: res.willActivateCheckoutLedger,
      allExistingWorkersSafeForCheckoutLedger: res.allExistingWorkersSafeForCheckoutLedger,
      ...(databaseIdentity ? { databaseIdentity } : {})
    }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(JSON.stringify({
      ok: false,
      code: err?.code || 'SCHEMA_COMPATIBILITY_FAILED',
      error: err?.message || 'Kiểm tra tương thích schema thất bại.'
    }));
    process.exit(1);
  });
}

module.exports = {
  VALID_ORDERS_TEST_FLAG_STATES,
  VALID_CHECKOUT_PROTOCOL_STATES,
  validateSchemaContract,
  loadSchemaContract,
  observeOrdersTestFlagSchema,
  assertSchemaCompatibility,
  targetReleaseIncludesDropMigration,
  targetReleaseIncludesCheckoutLedgerMigration,
  checkExistingWorkersSafeForDrop,
  checkExistingWorkersSafeForCheckoutLedger,
  verifyReleaseSchemaCompatibility,
  observeDatabaseIdentity
};
