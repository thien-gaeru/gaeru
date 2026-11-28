# GAERU Disaster Recovery & Failover Runbook

## 1. Recovery Objectives
- **RPO (Recovery Point Objective):** <= 4 hours (offsite encrypted sync every 4h via `infra/mi6/cron/gaeru-backups`, daily full encrypted streaming dump at 02:00 UTC+7).
- **RTO (Recovery Time Objective):** <= 30 minutes for Standby PC Failover promotion; <= 60 minutes for full PostgreSQL 19.0 bare-metal restore.

## 2. Encrypted Streaming Backup Verification
Backups are streamed directly through `pg_dump | gzip | gpg --encrypt` (zero plaintext temp files on flash) and committed atomically with `.sha256` integrity manifests only after upstream pipeline exit 0 (plus optional detached `.sig` verification when `GAERU_REQUIRE_BACKUP_SIGNATURE=1`):
- Backup script: `scripts/mi6-backup/gaeru-pg-backup.sh`
- Offsite sync: `scripts/mi6-backup/gaeru-gdrive-sync.sh` (`umask 077`, atomic `mktemp`)
- Cron schedule: `infra/mi6/cron/gaeru-backups`

## 3. Full Restore Procedure (`gaeru-full-restore.sh`)
1. Obtain the latest `.gpg` archive and matching `.sha256` manifest (and `.sig` detached signature when enforcing `GAERU_REQUIRE_BACKUP_SIGNATURE=1`).
2. Run verification first (verifies SHA-256 checksums, optional detached GPG signature, and rejects any symlink/hardlink/path-traversal tar entries):
   ```bash
   /usr/local/sbin/gaeru-full-restore.sh --verify
   ```
3. Stop application workers cleanly before restoring PostgreSQL (`initctl stop node-app APP=gaeru`).
4. Execute full restore:
   ```bash
   /usr/local/sbin/gaeru-full-restore.sh --restore-db /path/to/gaeru_store-latest.dump.gpg
   /usr/local/sbin/gaeru-full-restore.sh --restore-media-code /path/to/gaeru-media-config-latest.tar.gz.gpg
   ```
5. Run schema verification & smoke check:
   - Confirm `SELECT count(*) FROM schema_migrations;` matches expected count.
   - Start `node-app APP=gaeru` and confirm `/readyz` and `/api/health` both return HTTP `200`.

## 4. Standby Failover Promotion
1. Verify primary `/readyz` is unreachable or returning `503`.
2. On the standby server, confirm latest catalog sync state (`GET /api/failover-status`, authenticated admin) and promote via Owner console (`POST /api/gaeru_ceo/failover/promote`).
3. Note: Catalog failover sync replicates `public_catalog` and `public_settings` only; transactional orders/accounts require restoring the latest PostgreSQL backup before accepting writes on standby.
4. Once primary recovers, restore any standby transactions before demoting standby (`demoteToStandby`).

## 5. Weekly Automated Restore Drill
Every Sunday (`21:00 UTC`), run an isolated PostgreSQL 19.0 restore verification against the latest archive, validating:
- GPG signature verification passes (and tampered archive fails closed).
- All tables restore bit-for-bit with row counts matching the manifest.
- `node src/migrate.js` detects zero checksum drift.
