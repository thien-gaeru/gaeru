<#
.SYNOPSIS
  1-command atomic application rollback on Xiaomi Mi 6 using immutable /storage/releases/<sha> directories.
  Synchronizes exact release file set, removes obsolete files from newer releases, reconciles node_modules
  to the target package-lock.json, restarts cluster-master when required, and verifies every worker SHA + /readyz.
  Never performs destructive database rollback (follows Expand-and-Contract ADR-1201/1202).
#>
param(
  [Parameter(Mandatory = $true)][string]$TargetSha,
  [string]$Mi6Host = $env:MI6_HOST,
  [ValidateSet("yes", "accept-new")][string]$StrictHostKeyChecking = "yes"
)

$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($Mi6Host)) {
  throw "Specify -Mi6Host (or set MI6_HOST) before running rollback-mi6.ps1"
}
if ($TargetSha -notmatch '^[0-9a-f]{40}$') {
  throw "TargetSha must be a full 40-char lowercase Git commit SHA."
}

$sshOpts = @("-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=$StrictHostKeyChecking", "-o", "ConnectTimeout=10")
$remote = @'
set -euo pipefail
TARGET_SHA="__TARGET_SHA__"
APP_DIR="/storage/apps/gaeru"
RELEASE_DIR="/storage/releases/$TARGET_SHA"
DEPLOY_LOCK="/run/gaeru-deploy.lock"
OLD_LIST="/tmp/.gaeru-rb-old-files.$$"
NEW_LIST="/tmp/.gaeru-rb-new-files.$$"
NPM_STAGE="/storage/apps/.gaeru-rb-npm-stage.$$"
CACHE_STAGE="/storage/apps/.gaeru-rb-cache-stage.$$"
OLD_NM=""
ROLLBACK_SUCCEEDED=0
LOCK_OWNED=0

cleanup() {
  local exit_rc=$?
  rm -f -- "$OLD_LIST" "$NEW_LIST"
  rm -rf -- "$NPM_STAGE" "$CACHE_STAGE" 2>/dev/null || true
  if [ "$ROLLBACK_SUCCEEDED" -eq 1 ]; then
    [ -n "${OLD_NM:-}" ] && rm -rf -- "$OLD_NM" 2>/dev/null || true
  elif [ -n "${OLD_NM:-}" ] && [ -d "$OLD_NM" ]; then
    # Preserve or restore last-known-working node_modules on ANY failure (PA-OPS-01)
    if [ ! -e "$APP_DIR/node_modules" ]; then
      if mv "$OLD_NM" "$APP_DIR/node_modules"; then
        echo "RECOVERY: Restored previous working node_modules from $OLD_NM" >&2
      else
        echo "WARNING: Failed to restore node_modules; preserved backup at $OLD_NM for manual recovery" >&2
      fi
    else
      echo "WARNING: Rollback did not complete; preserved previous working node_modules backup at $OLD_NM" >&2
    fi
  fi
  if [ "$LOCK_OWNED" -eq 1 ]; then
    rm -f -- "$DEPLOY_LOCK" 2>/dev/null || true
  fi
  return "$exit_rc"
}
trap cleanup EXIT INT TERM

if [ -d "$(dirname "$DEPLOY_LOCK")" ] && [ -w "$(dirname "$DEPLOY_LOCK")" ]; then
  exec 9>"$DEPLOY_LOCK"
  if command -v flock >/dev/null 2>&1; then
    flock -n 9 || { echo "ERROR: Another deploy or restore is holding $DEPLOY_LOCK" >&2; exit 1; }
  fi
  LOCK_OWNED=1
  printf '%s\n' "$$" >&9
fi

[ -d "$RELEASE_DIR" ] && [ ! -L "$RELEASE_DIR" ] || { echo "ERROR: Valid release directory not found: $RELEASE_DIR" >&2; exit 1; }
[ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] || { echo "ERROR: Valid app directory not found: $APP_DIR" >&2; exit 1; }

if [ -d "$RELEASE_DIR/.git" ]; then
  ACTUAL_TARGET_SHA=$(git -c core.fsmonitor=false -C "$RELEASE_DIR" rev-parse HEAD)
  if [ "$ACTUAL_TARGET_SHA" != "$TARGET_SHA" ]; then
    echo "ERROR: Target release HEAD ($ACTUAL_TARGET_SHA) != requested ($TARGET_SHA)" >&2
    exit 1
  fi
fi

OLD_NODE_CONF_SHA=$(sha256sum /etc/init/node-app.conf 2>/dev/null | awk '{print $1}' || true)
OLD_MASTER_SHA=$(sha256sum "$APP_DIR/src/cluster-master.js" 2>/dev/null | awk '{print $1}' || true)
OLD_CLUSTER_SHA=$(sha256sum "$APP_DIR/src/cluster.js" 2>/dev/null | awk '{print $1}' || true)
OLD_LOCK_SHA=$(sha256sum "$APP_DIR/package-lock.json" 2>/dev/null | awk '{print $1}' || true)

# Build exact old & target file lists so files added by newer releases are removed cleanly (OPS-01)
if [ -d "$APP_DIR/.git" ]; then
  git -c core.fsmonitor=false -C "$APP_DIR" ls-files | sort > "$OLD_LIST"
else
  (cd "$APP_DIR" && find . -type f \
    ! -path './.git/*' ! -path './node_modules/*' ! -path './media/*' ! -path './logs/*' \
    ! -name '.env' ! -name 'app.env' | sed 's|^\./||' | sort) > "$OLD_LIST"
fi

if [ -d "$RELEASE_DIR/.git" ]; then
  git -c core.fsmonitor=false -C "$RELEASE_DIR" ls-files | sort > "$NEW_LIST"
else
  (cd "$RELEASE_DIR" && find . -type f ! -path './.git/*' | sed 's|^\./||' | sort) > "$NEW_LIST"
fi

ln -sfn "$RELEASE_DIR" "$APP_DIR/current"
if [ -d "$RELEASE_DIR/.git" ]; then
  rm -rf "$APP_DIR/.git"
  tar -C "$RELEASE_DIR" -cf - .git | tar --no-same-owner -C "$APP_DIR" -xf -
fi

# Ensure parent directories exist and are real directories (never symlinks)
sed -n 's|/[^/]*$||p' "$NEW_LIST" | sort -u | while IFS= read -r d; do
  [ -n "$d" ] || continue
  cur="$APP_DIR"
  old_ifs="$IFS"
  IFS="/"
  for seg in $d; do
    cur="$cur/$seg"
    if [ -L "$cur" ]; then
      echo "ERROR: Refusing symlink directory in $cur" >&2
      exit 1
    fi
  done
  IFS="$old_ifs"
  mkdir -p "$APP_DIR/$d"
done

# Sync exact target regular files using --unlink-first
if [ -s "$NEW_LIST" ]; then
  tr '\n' '\0' < "$NEW_LIST" | tar -C "$RELEASE_DIR" --null --no-recursion -T - -cf - | tar --no-same-owner --unlink-first -C "$APP_DIR" -xf -
fi

# Remove obsolete files that only existed in newer/rolled-back releases
comm -23 "$OLD_LIST" "$NEW_LIST" | while IFS= read -r obsolete; do
  [ -n "$obsolete" ] || continue
  [ ! -L "$APP_DIR/$obsolete" ] && rm -f -- "$APP_DIR/$obsolete"
done

if [ -f "$RELEASE_DIR/scripts/node-app.conf" ] && [ -w /etc/init ]; then
  tr -d '\r' < "$RELEASE_DIR/scripts/node-app.conf" > /etc/init/node-app.conf
  chown root:root /etc/init/node-app.conf 2>/dev/null || true
  chmod 0644 /etc/init/node-app.conf 2>/dev/null || true
fi

NEW_NODE_CONF_SHA=$(sha256sum /etc/init/node-app.conf 2>/dev/null | awk '{print $1}' || true)
NEW_MASTER_SHA=$(sha256sum "$APP_DIR/src/cluster-master.js" 2>/dev/null | awk '{print $1}' || true)
NEW_CLUSTER_SHA=$(sha256sum "$APP_DIR/src/cluster.js" 2>/dev/null | awk '{print $1}' || true)
NEW_LOCK_SHA=$(sha256sum "$APP_DIR/package-lock.json" 2>/dev/null | awk '{print $1}' || true)

# Reconcile production node_modules strictly with target package-lock.json (OPS-01 / PA-OPS-01)
LOCK_STAMP="$APP_DIR/node_modules/.gaeru-lock-sha256"
INSTALLED_LOCK_SHA=$(cat "$LOCK_STAMP" 2>/dev/null || true)
if [ -n "$NEW_LOCK_SHA" ] && { [ "$OLD_LOCK_SHA" != "$NEW_LOCK_SHA" ] || [ "$INSTALLED_LOCK_SHA" != "$NEW_LOCK_SHA" ]; }; then
  echo "Reconciling node_modules for target lock SHA $NEW_LOCK_SHA..."
  NM_CACHE="/storage/releases/.node_modules_cache/$NEW_LOCK_SHA"
  if [ -d "$NM_CACHE" ] && [ ! -L "$NM_CACHE" ]; then
    # Stage & verify cache copy BEFORE touching active node_modules (PA-OPS-01)
    rm -rf "$CACHE_STAGE"
    cp -a "$NM_CACHE" "$CACHE_STAGE"
    if [ "$(cat "$CACHE_STAGE/.gaeru-lock-sha256" 2>/dev/null || true)" != "$NEW_LOCK_SHA" ]; then
      echo "ERROR: Cached node_modules stamp does not match target package-lock.json ($NEW_LOCK_SHA)" >&2
      exit 1
    fi
    OLD_NM="/storage/apps/.gaeru-rb-nm-old.$$"
    rm -rf "$OLD_NM"
    [ -d "$APP_DIR/node_modules" ] && mv "$APP_DIR/node_modules" "$OLD_NM"
    mv "$CACHE_STAGE" "$APP_DIR/node_modules"
  else
    [ -f "$APP_DIR/package.json" ] || { echo "ERROR: Cannot reconcile dependencies without package.json matching lock SHA $NEW_LOCK_SHA" >&2; exit 1; }
    /usr/local/sbin/ubuntu-mount.sh 2>/dev/null || true
    rm -rf "$NPM_STAGE"
    mkdir -p "$NPM_STAGE"
    cp -f "$APP_DIR/package.json" "$APP_DIR/package-lock.json" "$NPM_STAGE/"
    chown -R www-data:www-data "$NPM_STAGE" 2>/dev/null || true
    env -u LD_PRELOAD chroot /storage/ubuntu runuser -u www-data -- /usr/bin/env -u LANGUAGE HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin \
      bash -euo pipefail -c "cd '$NPM_STAGE' && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && node -e \"require('express'); require('pg');\""
    printf '%s\n' "$NEW_LOCK_SHA" > "$NPM_STAGE/node_modules/.gaeru-lock-sha256"
    chown www-data:www-data "$NPM_STAGE/node_modules/.gaeru-lock-sha256" 2>/dev/null || true
    OLD_NM="/storage/apps/.gaeru-rb-nm-old.$$"
    rm -rf "$OLD_NM"
    [ -d "$APP_DIR/node_modules" ] && mv "$APP_DIR/node_modules" "$OLD_NM"
    mv "$NPM_STAGE/node_modules" "$APP_DIR/node_modules"
    rm -rf "$NPM_STAGE"
  fi
  if [ "$(cat "$LOCK_STAMP" 2>/dev/null || true)" != "$NEW_LOCK_SHA" ]; then
    echo "ERROR: node_modules lock stamp does not match target package-lock.json ($NEW_LOCK_SHA)" >&2
    exit 1
  fi
fi

RELOAD_STATUS_FILE="$APP_DIR/logs/cluster-reload-status.json"
run_mi6_node() {
  if command -v node >/dev/null 2>&1; then
    node "$@"
  else
    env -u LD_PRELOAD chroot /storage/ubuntu /usr/local/bin/node "$@"
  fi
}

verify_workers_on_release() {
  local expected="$1"
  local min_seq="${2:-0}"
  local require_succeeded="${3:-0}"
  run_mi6_node -e '
    const fs = require("fs");
    const [statusPath, expectedSha, minSeqStr, reqSuccStr] = process.argv.slice(1);
    const minSeq = Number(minSeqStr) || 0;
    const reqSucc = reqSuccStr === "1";
    if (!fs.existsSync(statusPath)) process.exit(2);
    const data = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    if (reqSucc) {
      if ((Number(data.reloadSeq) || 0) <= minSeq) process.exit(3);
      if (data.status === "reloading") process.exit(3);
      if (data.status !== "succeeded") process.exit(4);
    }
    const workers = Array.isArray(data.workers) ? data.workers : [];
    const expectedCount = Number(data.numWorkers) || 0;
    if (!expectedCount || workers.length < expectedCount) process.exit(3);
    const stale = workers.filter(w => !w.alive || !w.ready || w.releaseSha !== expectedSha || !w.pid);
    if (stale.length > 0) process.exit(reqSucc ? 5 : 3);
    for (const w of workers) {
      try { process.kill(w.pid, 0); } catch (_) { process.exit(reqSucc ? 5 : 3); }
    }
  ' "$RELOAD_STATUS_FILE" "$expected" "$min_seq" "$require_succeeded"
}

MASTER_PID=$(pgrep -f 'node src/cluster(-master)?\.js' | head -n 1 || true)
if [ -z "$MASTER_PID" ] || \
   [ "$OLD_NODE_CONF_SHA" != "$NEW_NODE_CONF_SHA" ] || \
   [ "$OLD_MASTER_SHA" != "$NEW_MASTER_SHA" ] || \
   [ "$OLD_CLUSTER_SHA" != "$NEW_CLUSTER_SHA" ]; then
  rm -f "$RELOAD_STATUS_FILE"
  initctl stop node-app APP=gaeru 2>/dev/null || true
  pkill -f '/storage/apps/gaeru/src/' 2>/dev/null || true
  sleep 1
  initctl start node-app APP=gaeru
  VERIFIED=0
  for attempt in $(seq 1 30); do
    if verify_workers_on_release "$TARGET_SHA" 0 0; then
      VERIFIED=1
      break
    fi
    sleep 2
  done
  [ "$VERIFIED" -eq 1 ] || { echo "ERROR: Restarted workers did not match target SHA $TARGET_SHA" >&2; exit 1; }
else
  PREV_SEQ=$(run_mi6_node -e 'const fs=require("fs"); try{const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); console.log(Number(d.reloadSeq)||0);}catch(_){console.log(0);}' "$RELOAD_STATUS_FILE")
  kill -HUP "$MASTER_PID"
  VERIFIED=0
  for attempt in $(seq 1 45); do
    set +e
    verify_workers_on_release "$TARGET_SHA" "$PREV_SEQ" 1
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
      VERIFIED=1
      break
    elif [ "$rc" -eq 4 ] || [ "$rc" -eq 5 ]; then
      echo "ERROR: Rolling reload failed to switch all workers to $TARGET_SHA (rc=$rc)" >&2
      exit 1
    fi
    sleep 2
  done
  [ "$VERIFIED" -eq 1 ] || { echo "ERROR: Timed out verifying all workers on $TARGET_SHA" >&2; exit 1; }
fi

for i in $(seq 1 20); do
  BODY=$(curl -fsS --max-time 3 http://127.0.0.1:3000/api/health 2>/dev/null || true)
  CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3000/readyz 2>/dev/null || echo 000)
  if [ "$CODE" = "200" ] && [ -n "$BODY" ] && printf '%s' "$BODY" | run_mi6_node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.exit(d && d.status === "ok" ? 0 : 1);' 2>/dev/null; then
    ROLLBACK_SUCCEEDED=1
    echo "ROLLBACK_VERIFIED=$TARGET_SHA readyz=200"
    exit 0
  fi
  sleep 2
done
echo "ERROR: /readyz or /api/health did not pass after rollback to $TARGET_SHA" >&2
exit 1
'@.Replace("__TARGET_SHA__", $TargetSha)

$prevEnc = $OutputEncoding
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  $remote | & ssh @sshOpts $Mi6Host "sed '1s/^\xEF\xBB\xBF//' | tr -d '\r' | bash -s"
  if ($LASTEXITCODE -ne 0) { throw "Rollback failed with exit code $LASTEXITCODE" }
} finally {
  $OutputEncoding = $prevEnc
}
