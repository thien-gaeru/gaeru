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

## 3. Atomic Release Rollback (Bad Deploy)
If a new release degrades `/readyz`, `/api/health`, or checkout:
```powershell
pwsh -File scripts/rollback-mi6.ps1 -Mi6Host <user@mi6-host> -TargetSha <40-hex-commit-sha>
```
This atomically flips `/storage/apps/gaeru/current` back to the prior verified release directory under `/storage/releases/<sha>`, reloads `node-app APP=gaeru`, and verifies `/readyz == 200`.

## 4. Credential / Secret Compromise Response
1. Immediately rotate the exposed credential at the provider / PostgreSQL (`ALTER ROLE gaeru_store WITH PASSWORD ...`).
2. Update `/etc/gaeru/gaeru.env` (and `/storage/apps/gaeru/.env` if still mounted, root:www-data `0640`, never symlinked) and trigger cluster reload.
3. Revoke active staff sessions via `POST /api/gaeru_ceo/owner/revoke-staff-sessions` (requires Owner step-up password + MFA).
4. Audit `audit_events` for unauthorized mutations during the exposure window.
