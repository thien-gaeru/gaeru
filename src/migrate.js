require("dotenv").config();
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { loadConfig } = require("./config");
const { createPool } = require("./db");

const MIGRATION_FILES = Object.freeze(["schema.sql","access.sql","operations.sql","finance.sql","customer-experience.sql","care.sql","warranty.sql","business.sql","warranty-channels.sql","care-channels.sql","contact-changes.sql","news.sql","account-security.sql","product-workspace.sql","care-messages.sql","admin-experience.sql","account-retention.sql","account-contact-only.sql","bot-warranty-deletion.sql","warranty-purchase-date.sql","marketing.sql","product-promotions.sql","email-marketing.sql","admin-login-aliases.sql","warranty-resubmission.sql","marketing-banners.sql","security-hardening.sql","product-card-copy.sql","shopping-chat.sql","shopping-chat-media.sql","shopping-chat-email.sql","shopping-chat-ai-first.sql","product-deletion.sql","shopping-chat-handoff.sql","product-trash.sql","primary-media-storage.sql","checkout-account-email.sql","order-review.sql","order-after-sales.sql","shipping-choice.sql","site-pages.sql","hostinger-media-migration.sql","file-library.sql","site-asset-snapshots.sql","payment-channels.sql","domain-gaeru-com.sql","shopping-chat-unlimited-compression.sql","source-audit-upload.sql","payment-provider-verification.sql","shopping-chat-file-retention.sql","order-restoration.sql","channel-reports-ads.sql","channel-report-snapshot-safety.sql","misa-einvoice.sql","shopee-express-shipping.sql","oauth-social-login.sql","visitor-traffic.sql","customer-lifecycle-filter.sql","customer-reg-email-lifecycle.sql","order-permanent-deletion.sql","shipping-fulfillment.sql","omnichannel-and-loyalty.sql","care-attachments-and-notifications.sql","customer-cart.sql","product-bundles.sql","abandoned-cart.sql","barcode.sql","customer-order-cancellation.sql","auth-identities.sql","inventory-forecast.sql","order-after-sales-customer.sql","legacy-schema-reconciliation.sql","order-checkout-idempotency.sql","audit-loyalty-reversal.sql","audit-return-delivery-clock.sql","archive-product-reviews.sql","marketplace-sync-completion.sql","chat-compression-leases.sql","media-upload-originals.sql","integration-delivery-safety.sql","rma-exchange-stock.sql","checkout-idempotency-claim-token.sql","jt-vietnam-protocol.sql","k9-editorial-guides-20261104.sql","marketing-email-consent.sql","editorial-all-26-guides-and-affiliate-posts-20261105.sql","tiktok-marketing-guides-20261105.sql","video-marketing-success-20261105.sql","equipment-skills-guides-20261105.sql","noise-reduction-guides-20261105.sql","cod-return-intake.sql","product-marketplace-links.sql","remove-ghn-and-ghtk.sql","audit-hardening-20261107.sql","audit-reconciliation-v2-20261107.sql","owner-order-purge-override.sql","internal-ai.sql","ai-self-learning.sql","admin-domain-notifications.sql","admin-web-push.sql","audit-fk-indexes-20261114.sql","runtime-resilience-20261115.sql","decommission-internal-mail-20261116.sql","loyalty-clawback-debt-20261117.sql","audit-carrier-barcode-remediation-20261117.sql","ai-embedding-vectors-20261119.sql","audit-hot-indexes-20261120.sql","checkout-recovery-consent.sql","customer-cart-operations.sql","visitor-day-claims-20261120.sql","practical-guides-and-comparisons-20261117.sql","performance-indexes-and-dedup-20261125.sql","loyalty-expiry-and-policy-20261125.sql","audit-remediation-20261126.sql","momo-payment-recovery.sql","momo-refunds.sql","audit-remediation-20261126-v2.sql","audit-remediation-20261127.sql","audit-remediation-20261127-v2.sql","audit-remediation-20261128.sql","audit-constraint-validation-20261130.sql","retire-jt-vnpay-zalopay-20261202.sql","product-group-warranty-20261202.sql","legacy-warranty-snapshot-20261203.sql","marketplace-warranty-policy-20261204.sql","order-cancellation-refunds-20261205.sql","loyalty-refund-calculation-snapshot-20261205.sql","pdf-content-remediation-20261206.sql","g4-variant-name-sync-20261206.sql","operational-readiness-20261206.sql","remove-orders-is-test-20261207.sql","verified-delivery-clock-20261207.sql","delivery-evidence-upgrade-20261207.sql","carrier-webhook-inbox-20261207.sql","warranty-order-restoration-20261207.sql","password-reset-binding-20261207.sql","marketplace-handover-and-reversal-20261207.sql","carrier-webhook-inbox-worker-20261207.sql","shopping-chat-ai-outcome-20261207.sql","email-marketing-unsub-consent-20261207.sql","news-podcast-livestream-corrections-20261208.sql","checkout-abandoned-attempts.sql","affiliate-trial-disclosure-20261209.sql","checkout-abandoned-claim-guard.sql","editorial-integrity-20261209.sql","editorial-audit-311-328.sql","runtime-counter-storage-verify.sql","release-delayed-email-review.sql","checkout-attempt-lifetime.sql","android-usb-knowledge-policy-20261210.sql","moit-verified-knowledge-policy-20261210.sql"]);

const NON_TRANSACTIONAL_MARKER = /^\s*\/\*\s*GAERU_NON_TRANSACTIONAL\s*\*\//;
const SAFE_SEED_REPLACEMENTS = new Map([
  ["domain-gaeru-com.sql", ["51a94961a8b5cfb23a614b8600573be7fbd44dac977aa4216b3744d81a4fc79b", "bc87be77bbc849a6ab5e3d3991e525fd8c1fd444884bb9a7742d83338f26752a"]],
  ["editorial-all-26-guides-and-affiliate-posts-20261105.sql", ["ba3ec3706e0239642e7cc2c2d8a6f74820bf361ad029a038f8ac4af86ff30acf", "0311ee77f7ce4424abc2200c7e048653a497a2a0cf0e7a7dfff08ea2949a294f"]],
  ["equipment-skills-guides-20261105.sql", ["6b77d51ec65ef8bb0e5f19c322c327335f1676fe7b087ae09b7b79e06b9b49a0", "1225e31bf1fa0d4e08c0422889d7caa08dbcfa1de7802af71692f177bad637e6"]],
  ["noise-reduction-guides-20261105.sql", ["5e00982277d4c7c0681c0a2037c8f2de3ce281710e7595849e088d9cf9371db0", "bcc9ee0194e9cca805e838b2318c947813ccea87d3012f6d0c8c7f4e8ad40c29"]],
  ["runtime-resilience-20261115.sql", ["fcff02a4cd3afd3df1d90048cd46e8c91d18e675df62a12d91ab6c18ccb481de", "1ef191a8517576b93e81aca2af8109d9c8a22576bd15e2b6fb3957e32c7a148b"]],
  ["tiktok-marketing-guides-20261105.sql", ["412d7cf52771c0626f84a6cc6fc338f1c69a65f910b4c93e9e1f42cbf8d86e88", "04a73636e62c4e72c5e04201fca21074406dc810c15505cebbb998a9ec5ffc17"]],
  ["video-marketing-success-20261105.sql", ["31c2dbdf1f692467c0866f46593a58846ff989bbc8e84c8d28fcf50a9dc802f5", "840db1c1cc5e54f2223de03a351e6ea39f4b57c22d14acf3a926184742cd8f0b"]],
]);

function computeMigrationChecksum(sqlText) {
  const normalized = String(sqlText || "").replace(/\r\n/g, "\n");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

async function migrateDatabase(pool, options = {}) {
  const migrationList = Array.isArray(options.migrationFiles) ? options.migrationFiles : MIGRATION_FILES;
  const migrationsDir = options.migrationsDir || path.join(__dirname, "..", "db");
  const effectiveLockTimeoutMs = options.lockTimeoutMs === undefined ? 30000 : options.lockTimeoutMs;
  const allowChecksumDrift = options.allowChecksumDrift === true;

  const client = await pool.connect();
  let currentFile = null;
  const timings = [];
  const nonTransactionalQueue = [];
  let sessionLockHeld = false;
  try {
    await client.query("BEGIN");
    if (effectiveLockTimeoutMs && Number.isSafeInteger(effectiveLockTimeoutMs) && effectiveLockTimeoutMs > 0) {
      const advisoryWaitMs = Math.max(effectiveLockTimeoutMs, 120000);
      await client.query("SAVEPOINT gaeru_adv_timeout_sp").catch(() => {});
      await client.query(`SET LOCAL lock_timeout = '${advisoryWaitMs}ms'`).catch(async () => {
        await client.query("ROLLBACK TO SAVEPOINT gaeru_adv_timeout_sp").catch(() => {});
      });
      await client.query("RELEASE SAVEPOINT gaeru_adv_timeout_sp").catch(() => {});
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gaeru:database-migrations'))");
    if (effectiveLockTimeoutMs && Number.isSafeInteger(effectiveLockTimeoutMs) && effectiveLockTimeoutMs > 0) {
      await client.query("SAVEPOINT gaeru_lock_timeout_sp").catch(() => {});
      await client.query(`SET LOCAL lock_timeout = '${effectiveLockTimeoutMs}ms'`).catch(async () => {
        await client.query("ROLLBACK TO SAVEPOINT gaeru_lock_timeout_sp").catch(() => {});
      });
      await client.query("RELEASE SAVEPOINT gaeru_lock_timeout_sp").catch(() => {});
      await client.query("SAVEPOINT gaeru_stmt_timeout_sp").catch(() => {});
      await client.query(`SET LOCAL statement_timeout = '${effectiveLockTimeoutMs * 2}ms'`).catch(async () => {
        await client.query("ROLLBACK TO SAVEPOINT gaeru_stmt_timeout_sp").catch(() => {});
      });
      await client.query("RELEASE SAVEPOINT gaeru_stmt_timeout_sp").catch(() => {});
    }
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum_sha256 text)");
    await client.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum_sha256 text");
    const appliedRes = await client.query("SELECT name, checksum_sha256 FROM schema_migrations", []);
    const appliedRows = Array.isArray(appliedRes) ? (appliedRes[0]?.rows || []) : (appliedRes?.rows || []);
    const appliedMap = new Map(appliedRows.map(r => [r.name, r.checksum_sha256 || null]));

    for (const file of migrationList) {
      currentFile = file;
      const schema = await fs.readFile(path.join(migrationsDir, file), "utf8");
      const checksum = computeMigrationChecksum(schema);

      if (appliedMap.has(file)) {
        const recordedChecksum = appliedMap.get(file);
        const safeReplacement = SAFE_SEED_REPLACEMENTS.get(file);
        if (!recordedChecksum) {
          await client.query("UPDATE schema_migrations SET checksum_sha256 = $2 WHERE name = $1 AND checksum_sha256 IS NULL", [file, checksum]);
          appliedMap.set(file, checksum);
        } else if (safeReplacement?.[0] === recordedChecksum && checksum === safeReplacement[1]) {
          // Preserve historical receipts. The replacement seed is insert-only and a later migration corrects existing copy.
          continue;
        } else if (recordedChecksum !== checksum && !allowChecksumDrift) {
          const driftErr = new Error(`Migration checksum mismatch for ${file}: expected ${recordedChecksum}, found ${checksum}`);
          driftErr.code = "MIGRATION_CHECKSUM_MISMATCH";
          driftErr.migrationFile = file;
          throw driftErr;
        }
        continue;
      }

      if (NON_TRANSACTIONAL_MARKER.test(schema)) {
        nonTransactionalQueue.push({ file, schema, checksum });
        continue;
      }

      const t0 = Date.now();
      await client.query(schema);
      await client.query(
        "INSERT INTO schema_migrations (name, checksum_sha256) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
        [file, checksum]
      );
      appliedMap.set(file, checksum);
      timings.push({ name: file, elapsedMs: Date.now() - t0 });
    }
    currentFile = null;
    await client.query("COMMIT");

    if (nonTransactionalQueue.length > 0) {
      await client.query("SELECT pg_advisory_lock(hashtext('gaeru:database-migrations'))");
      sessionLockHeld = true;
      for (const item of nonTransactionalQueue) {
        const already = await client.query("SELECT checksum_sha256 FROM schema_migrations WHERE name = $1", [item.file]);
        if (already?.rows?.length) continue;
        currentFile = item.file;
        const t0 = Date.now();
        await client.query(item.schema);
        await client.query(
          "INSERT INTO schema_migrations (name, checksum_sha256) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET checksum_sha256 = COALESCE(schema_migrations.checksum_sha256, EXCLUDED.checksum_sha256)",
          [item.file, item.checksum]
        );
        timings.push({ name: item.file, elapsedMs: Date.now() - t0, nonTransactional: true });
      }
      currentFile = null;
    }

    return { appliedCount: timings.length, timings };
  } catch (error) {
    if (error && typeof error === "object" && currentFile && !error.migrationFile) {
      error.migrationFile = currentFile;
    }
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (sessionLockHeld) {
      await client.query("SELECT pg_advisory_unlock(hashtext('gaeru:database-migrations'))").catch(() => {});
    }
    client.release();
  }
}

async function main() {
  const pool = createPool(loadConfig());
  try { await migrateDatabase(pool); console.log("Database schema is up to date."); }
  finally { await pool.end(); }
}
if (require.main === module) main().catch((error) => {
  console.error("Database migration failed:", error.message); process.exitCode = 1;
});
module.exports = { migrateDatabase, MIGRATION_FILES, computeMigrationChecksum };
