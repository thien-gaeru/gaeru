#!/bin/bash
set -euo pipefail
unset LD_PRELOAD 2>/dev/null || true
umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=gaeru-gpg-common.sh
. "${SCRIPT_DIR}/gaeru-gpg-common.sh"

DEST=/userdata/storage/gaeru-media-backups
APP_DIR=/userdata/storage/apps/gaeru
MEDIA_DIR=/userdata/storage/apps/gaeru/media
RETENTION_HOURS=48
MIN_KEEP=1
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT_GPG="$DEST/gaeru-media-config-${STAMP}.tar.gz.gpg"
SOURCE_META_DIR=""

cleanup() {
  rm -f -- "${OUT_GPG}.tmp.$$" "${OUT_GPG}.tmp.$$.bytes" 2>/dev/null || true
  [ -z "$SOURCE_META_DIR" ] || rm -rf -- "$SOURCE_META_DIR"
}
trap cleanup EXIT INT TERM

exec 200>/run/gaeru-media-backup.lock
flock -n 200 || { echo "$(date -Is) Media backup already running"; exit 0; }
# Keep the source snapshot stable while a deploy/restore uses the exclusive lock.
exec 9>>/run/gaeru-deploy.lock
flock -s -n 9 || { echo "$(date -Is) Source is being deployed/restored; retry backup later"; exit 1; }

# Fail closed before archiving configs if GPG recipient key is missing.
gaeru_load_gpg_recipient

mkdir -p "$DEST" && chmod 700 "$DEST"

if [ ! -d "$MEDIA_DIR" ]; then
  echo "$(date -Is) FAIL missing $MEDIA_DIR"
  exit 1
fi

CONFIG_CANDIDATES=(
  userdata/storage/admin
  etc/cloudflared
  etc/init.d/cloudflared
  etc/gaeru-backup-gpg.conf
  etc/init/node-app.conf
  etc/init/node-apps.conf
  etc/init/postgresql-chroot.conf
  etc/init/gaeru-gpu-ai.conf
  etc/init/network-watchdog.conf
  etc/init/gaeru-health.conf
  etc/init/gaeru-screen.conf
  etc/init/server-dashboard.conf
  etc/init/server-hardware-tuning.conf
  etc/init/battery-limiter.conf
  etc/battery_limiter.conf
  usr/local/bin/network_watchdog.sh
  usr/local/bin/hw_tune.sh
  usr/local/bin/battery_limiter.py
  usr/local/bin/gaeru-media-sync.py
  usr/local/sbin/gaeru-gpg-common.sh
  usr/local/sbin/gaeru-pg-backup.sh
  usr/local/sbin/gaeru-media-backup.sh
  usr/local/sbin/gaeru-backup-prune.sh
  usr/local/sbin/gaeru-gdrive-sync.sh
  usr/local/sbin/gaeru-full-restore.sh
  usr/local/sbin/gaeru-source-recovery.sh
  usr/local/sbin/gaeru-healthcheck.sh
  usr/local/sbin/gaeru-screen.py
  usr/local/sbin/ubuntu-mount.sh
  etc/cron.d
  etc/logrotate.d/gaeru-custom
)

EXISTING_CFGS=()
for rel in "${CONFIG_CANDIDATES[@]}"; do
  if [ -e "/$rel" ]; then
    EXISTING_CFGS+=("$rel")
  fi
done

# Contains only committed source identity; no credentials or plaintext archive.
SOURCE_META_DIR=$(mktemp -d /run/gaeru-source-backup.XXXXXX)
mkdir "$SOURCE_META_DIR/gaeru-recovery"
bash "${SCRIPT_DIR}/gaeru-source-recovery.sh" manifest "$APP_DIR" "$SOURCE_META_DIR/gaeru-recovery/source-v1.json"

# The staged ciphertext is published only after tar and encryption succeed.
tar --exclude='node_modules' \
    --exclude='.local-data' \
    --exclude='.tmp-test' \
    --exclude='.git' \
    --exclude='userdata/storage/apps/gaeru/current' \
    --exclude='scratch' \
    --exclude='backups' \
    --exclude='.gaeru-*' \
    --exclude='*.tmp.*' \
    --exclude='logs/*.log' \
    -czf - \
    -C / userdata/storage/apps/gaeru \
    "${EXISTING_CFGS[@]}" \
    -C "$SOURCE_META_DIR" gaeru-recovery | GAERU_GPG_STAGE_ONLY=1 gaeru_gpg_encrypt_stream "$OUT_GPG"
gaeru_gpg_commit_staged "$OUT_GPG"

# Fail-closed SHA-256 verification before pruning older backups or spawning offsite sync
(cd "$DEST" && sha256sum -c "$(basename "$OUT_GPG").sha256" >/dev/null)

# Remove any legacy unencrypted archives in DEST so plaintext secrets never leave via Drive
rm -f -- "$DEST"/gaeru-media-config-*.tar.gz "$DEST"/gaeru-media-config-*.tar.gz.sha256 2>/dev/null || true

# Prune encrypted Media + Config backups older than RETENTION_HOURS (always keeping at least MIN_KEEP newest)
PRUNED_MEDIA=$(gaeru_prune_older_than_hours "$DEST" "gaeru-media-config-*.tar.gz.gpg" "$RETENTION_HOURS" "$MIN_KEEP")

echo "$(date -Is) OK encrypted $OUT_GPG ($(stat -c%s "$OUT_GPG") bytes) (pruned_old=${PRUNED_MEDIA}, retention=${RETENTION_HOURS}h)"

# Push independently to Google Drive in background if configured
if [ -x /usr/local/sbin/gaeru-gdrive-sync.sh ]; then
  nohup /usr/local/sbin/gaeru-gdrive-sync.sh media 200>&- 9>&- </dev/null >> /var/log/gaeru-gdrive-sync.log 2>&1 &
fi
