# GAERU Disaster Recovery & Failover Runbook

## 1. Recovery Objectives and Evidence
These are recovery targets, not measured guarantees. Record the backup cutoff, successful offsite verification time, restored data reconciliation and recovery duration for each drill before declaring a target met.

| Data or operation | Target / configured cadence | Acceptance still required |
|---|---|---|
| PostgreSQL transactional data | RPO target <= 4 hours; encrypted dump every 30 minutes, plus hourly offsite sync and producer-triggered sync attempts | Measure the age of the newest **complete, verified and decryptable** offsite backup. A successful cron invocation or copy timestamp alone does not prove the recovery point. |
| Media, code and host configuration | Daily capture at 03:45 in the cron host's local timezone, plus hourly offsite sync | A daily archive cannot establish a <= 4-hour recovery point for these files. Agree their separate RPO and verify its actual cutoff; daily capture plus hourly sync can leave approximately 25 hours of changes unprotected even without failures. |
| Standby PC promotion | RTO target <= 30 minutes | Include transactional DB recovery, application checks and reconciliation; catalog-only promotion is insufficient for accepting writes. |
| Full PostgreSQL 19.0 / host recovery | RTO target <= 60 minutes | Measure complete recovery on representative data and the target platform; a small synthetic DB restore is not a full-host RTO measurement. |

`infra/mi6/cron/gaeru-backups` is the versioned template: DB `*/30 * * * *`, media `45 3 * * *`, offsite `12 * * * *`, integrity check `30 4 * * 0`. Times use the **cron daemon's host timezone**; verify it on installation and record it with the evidence. The observed production jobs were installed in separate cron files. Reconcile/remove duplicate jobs when adopting the combined template; do not install it alongside overlapping schedules.

Local Mi 6 and Google Drive retention default to 48 hours, with the newest complete active backup protected by the pruning filters. Google Drive expired backups are deleted permanently, including expired trash; `REMOTE_RETENTION_AGE` can override its 48-hour default. Retention limits historical recovery options and is separate from RPO. Verify the effective policy, offsite copy availability and owner-approved recovery needs before calling retention accepted.

## 2. Encrypted Streaming Backup Verification
The PostgreSQL producer streams custom/plain dump formats through encryption (SQL formats are also compressed) and commits encrypted files with `.sha256` integrity manifests only after upstream pipelines succeed. It avoids plaintext dump files on flash. Both actual restore modes now require a detached `.sig` from an independently approved signer. Producers do not hold a signing private key or generate these signatures. Existing unsigned backups remain preserved but cannot be passed to actual restore until their provenance has been independently verified and they have been approved/signed on the trusted recovery workstation:
- Backup script: `scripts/mi6-backup/gaeru-pg-backup.sh`
- Offsite sync: `scripts/mi6-backup/gaeru-gdrive-sync.sh` (`umask 077`, atomic `mktemp`)
- Cron schedule: `infra/mi6/cron/gaeru-backups`

## 3. Full Restore Procedure (`gaeru-full-restore.sh`)
Install `gaeru-source-recovery.sh` beside `gaeru-full-restore.sh` and `gaeru-media-backup.sh`; the recovery kit includes all three. Media/code recovery requires Bash, Python 3 (3.5+), Git, and Linux with atomic `renameat2(RENAME_EXCHANGE)` support on the application filesystem. Filesystem/subprocess boundaries use string paths and decoded JSON for Python 3.5 compatibility; initialization also works with Git 2.7. Older Mi 6 host libc is supported through the Linux aarch64 syscall when the libc wrapper is absent; unsupported kernels/filesystems fail closed. Rehearse the target platform before relying on it.

New media backups hold a shared deployment lock and require tracked source bytes to match HEAD. They embed `gaeru-recovery/source-v1.json` containing the commit object, full Git tree/blob identity and SHA-256 of every tracked file. Restore checks this identity before stopping the service, creates a clean shallow Git checkout without importing archived Git hooks/config, installs matching production dependencies, and atomically exchanges the complete app directory. Only `.env*`/`app.env*`, `media`, `public/uploads` and `certs` are restored as application runtime data; `.env.example` remains tracked source, logs are recreated, and arbitrary untracked code is not restored. Readiness/config failure restores the previous source/dependency tree and leaves the service stopped because external host configuration changes are not transactional.

The source manifest is an internal consistency check, not proof of archive provenance. Actual restore requires the independent signature gate above. Host configuration capture and restore share the inventory printed by `gaeru-source-recovery.sh config-paths`: exact GAERU service/script files, only `etc/cron.d/gaeru-backups` under cron, and directory-bounded `etc/cloudflared` and `userdata/storage/admin`. Arbitrary `/etc` or `/usr/local` files, sibling prefixes and the restore trust keyring are excluded. Older archives containing additional host files are rejected before staging rather than silently restoring or dropping them. Reconcile separately installed legacy cron files against the versioned template in isolation before migration.

Host configuration installation validates all existing destination paths before writes and repeats checks during fd-relative installation. Symlink ancestors/leaves, multiply linked file leaves and writable/untrusted targets are rejected. Files are replaced atomically with normalized root ownership and bounded modes; archived owners or setuid/setgid bits are not applied. The exact `/userdata/storage` mount may retain its separately trusted UID 32011; other production configuration ancestors must be root-controlled. Configuration changes across multiple files remain nontransactional, so readiness failure keeps the application stopped for operator reconciliation.

Legacy media archives without the source manifest are rejected before service shutdown/live writes. They are not deleted. Prefer a new verified backup. If only legacy backups survive, provision and independently verify their exact source commit, then arrange separate validated data/config recovery in isolation; do not bypass the gate or overlay old source onto an existing checkout. Source restoration recreates an exact shallow root; normal subsequent deployment/fetch remains supported.

1. Provision `/etc/gaeru-backup-signers.gpg` as a binary, public-only keyring containing only approved signing keys. Compare each fingerprint through an independent trusted channel before export/import. The file and every ancestor must be root-owned, real paths, and not writable by group/other; the file must be regular with one hardlink. Never import trust keys from the backup being restored. An explicitly provisioned alternate path may be supplied with `GAERU_BACKUP_TRUSTED_KEYRING`, with the same ownership checks. The recovery verifier uses `gpgv` with this explicit keyring and an empty private home, not the invoking user's default keyring. Old `GAERU_REQUIRE_BACKUP_SIGNATURE=0` and `GAERU_ALLOW_UNSIGNED_EMERGENCY=1` flags do not bypass authentication.
2. Obtain the `.gpg` archive, matching `.sha256`, and mandatory `<archive>.sig`. On the trusted workstation, independently verify backup provenance and content before signing with the approved signing key, for example `gpg --local-user <approved-signing-fingerprint> --detach-sign -- <archive>`. Do not sign an untrusted downloaded archive merely to pass the gate. Transfer the sidecar separately if the current sync/pull tool only transfers `.gpg`/`.sha256`; this revision does not automate signing or guarantee `.sig` offsite transport. For pre-decrypted input, sign the exact plaintext bytes instead; a ciphertext signature does not authenticate a different plaintext file.
3. Run the non-restoring integrity check first:
   ```bash
   /usr/local/sbin/gaeru-full-restore.sh --verify
   ```
   This checks SHA-256 companions and OpenPGP envelopes for the selected encrypted PG/media files. It does **not** decrypt, verify detached signatures, inspect decrypted tar paths, run `pg_restore`, or reconcile database contents. Actual restore snapshots the input and sidecars into private tmpfs, authenticates that snapshot before decryption/staging, and consumes only those authenticated bytes. Disk-backed swap is rejected for this staging; allow enough RAM for the snapshot and any decrypted media. Test these steps on an isolated recovery target first.
4. Keep traffic to the isolated recovery target disabled. Actual restore authenticates input and confirms application shutdown before live writes; do not stop the application in advance merely to test an untrusted archive.
5. Execute full restore:
   ```bash
   /usr/local/sbin/gaeru-full-restore.sh --restore-db /path/to/gaeru_store-latest.dump.gpg
   /usr/local/sbin/gaeru-full-restore.sh --restore-media-code /path/to/gaeru-media-config-latest.tar.gz.gpg
   ```
6. Run schema verification & smoke check:
   - Confirm `SELECT count(*) FROM schema_migrations;` matches expected count.
   - Start `node-app APP=gaeru` and confirm `/readyz` and `/api/health` both return HTTP `200`.

## 4. Standby Failover Promotion
1. Verify primary `/readyz` is unreachable or returning `503`.
2. On the standby server, inspect the latest catalog sync state (`GET /api/failover-status`, authenticated admin). This revision does not mount an HTTP promotion endpoint; do not use `POST /api/gaeru_ceo/failover/promote` as an executable recovery step. The internal `promoteToPrimary()` method changes catalog-sync state only and is not proof that transactional data is recovered. Keep standby traffic isolated until a supported promotion procedure has been implemented and rehearsed on a separate DR target.
3. Note: Catalog failover sync replicates `public_catalog` and `public_settings` only; transactional orders/accounts require restoring the latest PostgreSQL backup before accepting writes on standby.
4. Once primary recovers, restore any standby transactions before demoting standby (`demoteToStandby`).

## 5. Weekly Integrity Check and Separate Restore Drill
The versioned cron runs `--verify` each Sunday at **04:30 in the cron host's local timezone**. This is an automated checksum/envelope integrity check, not an automated restore drill. It does not establish decryptability, detached-signature validity, table recovery, migration compatibility or RTO/RPO. A nonzero sync result or `prune_failed` status must be treated as a warning/failure, not a clean backup result; the sync status JSON lists failed prune stages.

A separate restore drill is required on an explicitly isolated recovery environment with non-production database, filesystem, credentials and disabled outbound side effects. The current production cron does not implement that drill. Do not add `--restore-db` or `--restore-media-code` to the production verification schedule.

For each drill, record the RC/artifact identity, source data cutoff, archive/hash/signature identity, environment and tool versions, exact commands, start/end times and result for:

1. Decryption and configured signature policy, including tampered/missing-signature rejection controls.
2. Restoration of a consistent backup set; reconcile every required table's row counts and an independently recorded logical data digest/invariants. `.sha256` manifests cover archive bytes, **not** expected table row counts. Do not claim physical bit-for-bit PostgreSQL files after a logical dump/restore.
3. Mandatory historical schema upgrade and old/new application compatibility paths. Record the migration ledger and checksum comparison; running migrations alone does not prove absence of historical drift.
4. Media/config restoration, ownership, dependency recovery, application readiness, rollback/failure behavior and required side-effect controls.
5. Measured data loss window and complete recovery duration compared with the separately approved DB/media/config/offsite RPO and operation-specific RTO targets.

Retain PASS/FAIL/BLOCKED/NOT_RUN evidence and reviewer/owner sign-off. A checksum-only cron pass or synthetic fixture is not approval of full disaster recovery readiness.


## Local media reference reconciliation

Readiness reports whether the service can start and reach its media volume. Use the local reference audit to check completeness separately. On startup and after a successful retry probe, the reference audit is read-only. The separate storage probe creates and removes its own test file.

1. Select the intended database and persistent media volume. Back them up together, including the mapping and reference-backup tables. Pause media edits, copy jobs and volume changes while reconciling.
2. Set the intended DATABASE_URL and MEDIA_ROOT in the process environment. Use a database role with SELECT access to the media, manifest and backup tables for the dry-run. The media directory needs read access and its existing GAERU volume sentinel. The tool does not create the sentinel.
3. Run the dry-run and review both fingerprints and the counts for mapped keys, same keys, missing or corrupt data, ambiguous mappings and conflicting backups.

   ~~~sh
   npm run media:reconcile
   ~~~

4. After approving the target and results, use a role with the additional INSERT privilege on media_filesystem_reference_backups and UPDATE privilege on the reconciled content columns. PostgreSQL also requires UPDATE on at least one column of each relation used in SELECT FOR SHARE. Grant that privilege on media_filesystem_objects.verified_at and media_filesystem_reference_backups.migrated_at for those locks. Apply with the database and volume fingerprints returned by the dry-run.

   ~~~sh
   npm run media:reconcile -- --apply --expect-database "$DATABASE_FINGERPRINT" --expect-volume "$VOLUME_FINGERPRINT"
   ~~~

   The command rechecks the target, allows one apply at a time per database, and backs up and updates each reference in the same transaction. It preserves MIME, logical size and compression metadata. Mappings across storage scopes, invalid or changed evidence, and conflicting backups are left for review. Chat originals use the backup label shopping_chat_files.original_content so both references can be backed up independently.

5. Review the post-apply audit, rerun the dry-run and check representative public images, private attachments with an authorized session, and video ranges. Exit 0 means the requested checks completed without review findings. Exit 2 indicates unresolved findings. Exit 1 indicates failure, including a busy operation or a target mismatch. An error after earlier per-row commits can leave partial progress. Rerun the dry-run to determine what remains and keep the saved backups.

Preserve ambiguous or corrupt references and backups while investigating. For targeted rollback, verify that the current pointer still equals its saved replacement and that the old bytes are available before restoring the previous pointer.
