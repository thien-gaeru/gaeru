# GAERU Incident Response Runbook

## 1. Severity Classification
| Severity | Definition | Response Target | Escalation |
| :--- | :--- | :--- | :--- |
| **SEV-1** | Storefront/checkout down, PostgreSQL unreachable (`/readyz` = 503), active data/credential compromise, payment corruption | < 15 minutes | Owner immediate |
| **SEV-2** | Single gateway/carrier webhook failing, GPU AI offline, elevated 5xx (> 2%), standby failover stale | < 1 hour | Owner + Ops |
| **SEV-3** | Non-critical UI defect, single cron job retry failure, log/disk usage >= 85% | < 24 hours | Next business cycle |

## 2. First-5-Minute Triage Checklist
1. **Check liveness & readiness:**
   - `curl -i http://127.0.0.1:3000/health` (process alive)
   - `curl -i http://127.0.0.1:3000/readyz` (includes PostgreSQL `SELECT 1` probe — HTTP `503 DB_UNAVAILABLE` indicates DB outage)
   - `curl -i http://127.0.0.1:3000/api/health` (HTTP `503` on DB error)
   - `curl -s http://127.0.0.1:3000/metrics` (loopback-only Prometheus metrics: RSS, heap, HTTP 5xx, PG pool waiting)
2. **Correlate errors by Request ID:**
   - Capture `X-Request-Id` and `traceparent` from failed client responses.
   - Search structured JSON logs on host: `grep '<requestId>' /var/log/gaeru*.log`.
3. **Check Mi 6 host health & services:**
   - `initctl status postgresql-chroot`, `initctl status node-app APP=gaeru`, `initctl status gaeru-gpu-ai`
   - `df -h /userdata /` and `free -m`

## 3. Verified Release Rollback (Bad Deploy)
If a new release degrades `/readyz`, `/api/health`, or checkout:
```powershell
pwsh -File scripts/rollback-mi6.ps1 -Mi6Host <user@mi6-host> -TargetSha <40-hex-commit-sha>
```
The script embeds the current `scripts/mi6-release-lifecycle.sh` rather than loading recovery code from the older target release. It validates the target Git identity, stages matching dependencies before changing live files, keeps a source/configuration snapshot and the previous dependencies, and checks every worker's release SHA together with `/readyz` and `/api/health`. The service still runs from `/storage/apps/gaeru`; changing `current` alone is not an atomic runtime switch.

Deployment and manual rollback use the same recovery lifecycle. A failure after live files change attempts to restore the previous source, dependencies and recorded host configuration, then restarts and verifies the previous release. `RECOVERY_VERIFIED=<sha>` means those checks passed; the original failed command still returns a nonzero exit status. `RECOVERY_FAILED` preserves the private recovery/staging directories printed in the error for operator recovery. Do not delete those directories or overwrite dependencies while investigating.

Preflight requires Bash, Git, GNU-compatible archive/file utilities, `flock`, a clean tracked application tree, and dependencies with a matching `.gaeru-lock-sha256` stamp that load the required modules. A missing or unverifiable identity stops the operation before live changes; investigate the installed release instead of inventing a stamp. A shared deployment lock remains at the same inode and is released when the process exits.

`sync-to-mi6.ps1 -SkipReload` only stages the verified release. It leaves the running application's files, dependencies and host configuration unchanged. Activate it later through a normal verified deployment or explicit rollback target. Recovery protects files and process identity, not database rollback; migrations must remain compatible with both releases.

## 4. Credential / Secret Compromise Response
1. Immediately rotate the exposed credential at the provider / PostgreSQL (`ALTER ROLE gaeru_store WITH PASSWORD ...`).
2. Update `/etc/gaeru/gaeru.env` (and `/storage/apps/gaeru/.env` if still mounted, root:www-data `0640`, never symlinked) and trigger cluster reload.
3. Revoke active staff sessions via `POST /api/gaeru_ceo/owner/revoke-staff-sessions` (requires Owner step-up password + MFA).
4. Audit `audit_events` for unauthorized mutations during the exposure window.
