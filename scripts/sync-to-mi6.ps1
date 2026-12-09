<#
.SYNOPSIS
  Syncs committed GAERU code from the official Git repository (origin/gaeru) to Xiaomi Mi 6
  and triggers a safe cluster reload while preserving Mi 6 runtime configs, media, and secrets.
#>
param(
  [string]$Mi6Host = $env:MI6_HOST,
  [string]$Branch = "gaeru",
  [ValidateSet("yes", "accept-new")][string]$StrictHostKeyChecking = "yes",
  [switch]$FullRestart,
  [switch]$SkipReload
)

$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($Mi6Host)) {
  throw "Specify -Mi6Host (or set MI6_HOST) before running deploy:mi6"
}
$sshOpts = @("-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=$StrictHostKeyChecking", "-o", "ConnectTimeout=10")

function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @()
  )
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $FilePath @Arguments
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  if ($code -ne 0) {
    throw "Command failed with exit code ${code}: $FilePath $($Arguments -join ' ')"
  }
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.git') -PathType Container)) {
  throw "Deployment requires a full repository clone with a .git directory. Run this command from the main clone rather than a linked worktree."
}

$dirty = (& git -C $RepoRoot status --porcelain)
if ($LASTEXITCODE -ne 0) { throw "Failed to check git status in $RepoRoot" }
if ($dirty) {
  throw "Working tree is not clean. Commit or stash changes before running deploy:mi6:`n$($dirty -join "`n")"
}

$headSha = ((& git -C $RepoRoot rev-parse HEAD) | Select-Object -First 1).Trim()
if ($LASTEXITCODE -ne 0 -or $headSha -notmatch '^[0-9a-f]{40}$') {
  throw "Unable to resolve valid 40-char HEAD SHA in $RepoRoot"
}

Write-Host "[deploy:mi6] Pushing $headSha -> origin/$Branch ..."
Invoke-Native git @("-C", $RepoRoot, "push", "origin", "HEAD:$Branch")

$stamp = Get-Date -Format "yyyyMMddHHmmss"
$tmpDir = Join-Path $env:TEMP ("gaeru-mi6-deploy-" + $stamp + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

$codeTarName = "gaeru-code-$stamp.tar.gz"
$gitTarName = "gaeru-git-$stamp.tar.gz"
$codeTar = Join-Path $tmpDir $codeTarName
$gitTar = Join-Path $tmpDir $gitTarName
$remoteStage = $null

try {
  Write-Host "[deploy:mi6] Packaging tracked files (git archive HEAD) and .git metadata ..."
  Invoke-Native git @("-C", $RepoRoot, "archive", "--format=tar.gz", "-o", $codeTar, "HEAD")
  Invoke-Native tar.exe @("-C", $RepoRoot, "--exclude=.git/index", "-czf", $gitTar, ".git")

  if (-not (Test-Path $codeTar) -or -not (Test-Path $gitTar)) {
    throw "Failed to create deployment archives."
  }

  Write-Host "[deploy:mi6] Uploading archives to $Mi6Host ..."
  $createdStage = (& ssh @sshOpts $Mi6Host "umask 077; mktemp -d /tmp/gaeru-release.XXXXXXXXXX" | Select-Object -Last 1)
  if ($LASTEXITCODE -ne 0 -or $createdStage -cnotmatch '^/tmp/gaeru-release\.[A-Za-z0-9]{10}$') {
    throw "Could not create a private upload staging directory on Mi 6"
  }
  $remoteStage = $createdStage
  $codeHash = (Get-FileHash -LiteralPath $codeTar -Algorithm SHA256).Hash.ToLowerInvariant()
  $gitHash = (Get-FileHash -LiteralPath $gitTar -Algorithm SHA256).Hash.ToLowerInvariant()
  Invoke-Native scp ($sshOpts + @($codeTar, $gitTar, "${Mi6Host}:${remoteStage}/"))

  $reloadMode = if ($SkipReload) { "skip" } elseif ($FullRestart) { "restart" } else { "hup" }

  $lifecycle = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'mi6-release-lifecycle.sh'), [System.Text.Encoding]::UTF8).Replace("`r`n", "`n")
  $remoteTemplate = @'
set -Eeuo pipefail
export LC_ALL=C
APP_DIR="/storage/apps/gaeru"
RELEASES_ROOT="/storage/releases"
UPLOAD_STAGE="__UPLOAD_STAGE__"
CODE_TAR="$UPLOAD_STAGE/__CODE_TAR__"
GIT_TAR="$UPLOAD_STAGE/__GIT_TAR__"
EXPECTED_SHA="__EXPECTED_SHA__"
RELOAD_MODE="__RELOAD_MODE__"
DEPLOY_LOCK="/run/gaeru-deploy.lock"
__LIFECYCLE_HELPERS__
run_mi6_node() { gaeru_run_node "$@"; }
gaeru_lock
[ -d "$APP_DIR" ] || { echo "ERROR: Missing $APP_DIR" >&2; exit 1; }
[ ! -L "$UPLOAD_STAGE" ] && [ "$(stat -c '%u:%a' "$UPLOAD_STAGE")" = "0:700" ]
[ ! -L "$CODE_TAR" ] && [ -f "$CODE_TAR" ] && [ ! -L "$GIT_TAR" ] && [ -f "$GIT_TAR" ]
printf '%s  %s\n' "__CODE_SHA256__" "$CODE_TAR" "__GIT_SHA256__" "$GIT_TAR" | sha256sum --strict -c -


# Stage release in root-owned immutable directory (eliminates www-data->root LPE GAERU-FIND-P03-001 & enables atomic rollback GAERU-FIND-P11-001)
RELEASES_ROOT="/storage/releases"
mkdir -p "$RELEASES_ROOT" && chown root:www-data "$RELEASES_ROOT" && chmod 0750 "$RELEASES_ROOT"
STAGE_DIR="$RELEASES_ROOT/${EXPECTED_SHA}.stage.$$"
RELEASE_DIR="$RELEASES_ROOT/${EXPECTED_SHA}"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR" && chown root:root "$STAGE_DIR" && chmod 0750 "$STAGE_DIR"

# Verify both tar archives contain no symlinks, hardlinks, device nodes, absolute paths, or .. traversal before extraction
export TAR_OPTIONS="--warning=no-unknown-keyword"
if (set +o pipefail; tar -tvzf "$CODE_TAR" | grep -qE '^[lhbcps]') || (set +o pipefail; tar -tzf "$CODE_TAR" | grep -qE '(^|/)\.\.(/|$)|^/'); then
  echo "ERROR: Unsafe entry detected in $CODE_TAR" >&2
  exit 1
fi
if (set +o pipefail; tar -tvzf "$GIT_TAR" | grep -qE '^[lhbcps]') || (set +o pipefail; tar -tzf "$GIT_TAR" | grep -qE '(^|/)\.\.(/|$)|^/'); then
  echo "ERROR: Unsafe entry detected in $GIT_TAR" >&2
  exit 1
fi
(umask 077; tar --warning=no-unknown-keyword --no-same-owner --no-same-permissions -xzf "$CODE_TAR" -C "$STAGE_DIR")
(umask 077; tar --warning=no-unknown-keyword --no-same-owner --no-same-permissions -xzf "$GIT_TAR" -C "$STAGE_DIR")
# Windows tar metadata may contain group/other write bits. Normalize all staged
# directories and metadata before the first privileged Git command reads .git.
gaeru_secure_tree "$STAGE_DIR"
git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$STAGE_DIR" config --replace-all core.filemode false
git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$STAGE_DIR" config --replace-all core.autocrlf false
git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$STAGE_DIR" config --replace-all core.ignorecase false
git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$STAGE_DIR" checkout -f HEAD >/dev/null
git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$STAGE_DIR" reset --mixed HEAD >/dev/null

ACTUAL_STAGE_SHA=$(git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$STAGE_DIR" rev-parse HEAD)
if [ "$ACTUAL_STAGE_SHA" != "$EXPECTED_SHA" ]; then
  echo "ERROR: Staged HEAD ($ACTUAL_STAGE_SHA) != expected ($EXPECTED_SHA)" >&2
  rm -rf "$STAGE_DIR"
  exit 1
fi
gaeru_secure_tree "$STAGE_DIR"
rm -rf "$RELEASE_DIR"
mv "$STAGE_DIR" "$RELEASE_DIR"

# SkipReload stages a verified release only; it must not split live code/runtime identities.
if [ "$RELOAD_MODE" = skip ]; then
  echo "RELEASE_STAGED=$EXPECTED_SHA live_release_unchanged=true"
  exit 0
fi
gaeru_prepare_transaction
gaeru_stage_dependencies
gaeru_apply_release
for runtime_env in .env app.env; do
  if [ -e "$APP_DIR/$runtime_env" ] || [ -L "$APP_DIR/$runtime_env" ]; then
    [ -f "$APP_DIR/$runtime_env" ] && [ ! -L "$APP_DIR/$runtime_env" ] || { echo "ERROR: Runtime environment must be a regular non-symlink file" >&2; exit 1; }
  fi
done
gaeru_activate_release "$RELOAD_MODE"
OLD_GPU_CPP_SHA=$(sha256sum /storage/gpu-ai-build/gaeru-gpu-ai.cpp 2>/dev/null | awk '{print $1}' || true)
OLD_GPU_ICD_SHA=$(sha256sum /storage/gpu-ai-build/hybris_opencl_icd.c 2>/dev/null | awk '{print $1}' || true)
for s in "$RELEASE_DIR"/scripts/mi6-backup/gaeru-*.sh; do
  [ -f "$s" ] || continue
  base=$(basename "$s")
  gaeru_track_host_file "/usr/local/sbin/$base" ''
  tr -d '\r' < "$s" > "/usr/local/sbin/$base"
  chown root:root "/usr/local/sbin/$base"
  chmod 0700 "/usr/local/sbin/$base"
  bash -n "/usr/local/sbin/$base"
done

if [ -f "$RELEASE_DIR/scripts/network_watchdog.sh" ]; then
  gaeru_track_host_file /usr/local/bin/network_watchdog.sh network-watchdog
  OLD_WATCHDOG_SHA=$(sha256sum /usr/local/bin/network_watchdog.sh 2>/dev/null | awk '{print $1}' || true)
  tr -d '\r' < "$RELEASE_DIR/scripts/network_watchdog.sh" > /usr/local/bin/network_watchdog.sh
  chown root:root /usr/local/bin/network_watchdog.sh
  chmod 0755 /usr/local/bin/network_watchdog.sh
  bash -n /usr/local/bin/network_watchdog.sh
  NEW_WATCHDOG_SHA=$(sha256sum /usr/local/bin/network_watchdog.sh 2>/dev/null | awk '{print $1}' || true)
  if [ "$OLD_WATCHDOG_SHA" != "$NEW_WATCHDOG_SHA" ]; then
    initctl restart network-watchdog
  fi
fi

sync_host_file() {
  local src="$1" dst="$2" mode="$3" svc="${4:-}"
  [ -f "$src" ] || return 0
  gaeru_track_host_file "$dst" "$svc" || return 1
  local old_sha new_sha
  old_sha=$(sha256sum "$dst" 2>/dev/null | awk '{print $1}' || true)
  case "$src" in
    *.png|*.ico|*.webp|*.avif|*.jpg|*.jpeg|*.gif|*.woff2)
      cp -f "$src" "${dst}.tmp.$$"
      ;;
    *)
      tr -d '\r' < "$src" > "${dst}.tmp.$$"
      ;;
  esac
  chown root:root "${dst}.tmp.$$"
  chmod "$mode" "${dst}.tmp.$$"
  mv -f "${dst}.tmp.$$" "$dst"
  new_sha=$(sha256sum "$dst" 2>/dev/null | awk '{print $1}' || true)
  if [ -n "$svc" ] && [ "$old_sha" != "$new_sha" ]; then
    initctl restart "$svc"
  fi
}

sync_host_file "$RELEASE_DIR/infra/mi6/sbin/gaeru-healthcheck.sh" /usr/local/sbin/gaeru-healthcheck.sh 0755 gaeru-health
sync_host_file "$RELEASE_DIR/infra/mi6/sbin/gaeru-screen.py" /usr/local/sbin/gaeru-screen.py 0755 gaeru-screen
sync_host_file "$RELEASE_DIR/infra/mi6/bin/hw_tune.sh" /usr/local/bin/hw_tune.sh 0755 ""
sync_host_file "$RELEASE_DIR/infra/mi6/bin/battery_limiter.py" /usr/local/bin/battery_limiter.py 0755 battery-limiter
sync_host_file "$RELEASE_DIR/scripts/pty_helper.py" /userdata/storage/admin/pty_helper.py 0700 ""
for asset in index.html logo.png favicon.ico favicon-16x16.png favicon-32x32.png apple-touch-icon.png icon-192.png icon-512.png manifest.webmanifest; do
  sync_host_file "$RELEASE_DIR/infra/mi6/admin/public/$asset" "/userdata/storage/admin/public/$asset" 0644 ""
done
sync_host_file "$RELEASE_DIR/infra/mi6/admin/server.js" /userdata/storage/admin/server.js 0600 server-dashboard
sync_host_file "$RELEASE_DIR/infra/mi6/gpu-ai/gaeru-gpu-ai.cpp" /storage/gpu-ai-build/gaeru-gpu-ai.cpp 0644 ""
sync_host_file "$RELEASE_DIR/infra/mi6/gpu-ai/hybris_opencl_icd.c" /storage/gpu-ai-build/hybris_opencl_icd.c 0644 ""

# #17: Rebuild, install, and restart GPU AI binaries automatically whenever C/C++ sources change or diverge from built stamps
NEW_GPU_CPP_SHA=$(sha256sum /storage/gpu-ai-build/gaeru-gpu-ai.cpp 2>/dev/null | awk '{print $1}' || true)
NEW_GPU_ICD_SHA=$(sha256sum /storage/gpu-ai-build/hybris_opencl_icd.c 2>/dev/null | awk '{print $1}' || true)
GPU_ICD_STAMP="/storage/gpu-ai-build/.built-icd.sha256"
GPU_CPP_STAMP="/storage/gpu-ai-build/.built-gpu-ai.sha256"
GPU_ICD_BIN="/storage/ubuntu/usr/local/lib/libHybrisOpenCL.so"
GPU_AI_BIN="/storage/ubuntu/usr/local/bin/gaeru-gpu-ai"
REBUILD_ICD=0
REBUILD_GPU_CPP=0
gaeru_track_host_file "$GPU_ICD_STAMP" ''
gaeru_track_host_file "$GPU_CPP_STAMP" ''

if [ -n "$NEW_GPU_ICD_SHA" ] && [ -f /storage/gpu-ai-build/hybris_opencl_icd.c ]; then
  if [ ! -f "$GPU_ICD_BIN" ] || [ "$OLD_GPU_ICD_SHA" != "$NEW_GPU_ICD_SHA" ]; then
    REBUILD_ICD=1
  elif [ -f "$GPU_ICD_STAMP" ] && [ "$(cat "$GPU_ICD_STAMP" 2>/dev/null || true)" != "$NEW_GPU_ICD_SHA" ]; then
    REBUILD_ICD=1
  elif [ ! -f "$GPU_ICD_STAMP" ] && [ -f "$GPU_ICD_BIN" ]; then
    printf '%s\n' "$NEW_GPU_ICD_SHA" > "$GPU_ICD_STAMP"
  fi
fi

if [ -n "$NEW_GPU_CPP_SHA" ] && [ -f /storage/gpu-ai-build/gaeru-gpu-ai.cpp ]; then
  if [ ! -x "$GPU_AI_BIN" ] || [ "$OLD_GPU_CPP_SHA" != "$NEW_GPU_CPP_SHA" ]; then
    REBUILD_GPU_CPP=1
  elif [ -f "$GPU_CPP_STAMP" ] && [ "$(cat "$GPU_CPP_STAMP" 2>/dev/null || true)" != "$NEW_GPU_CPP_SHA" ]; then
    REBUILD_GPU_CPP=1
  elif [ ! -f "$GPU_CPP_STAMP" ] && [ -x "$GPU_AI_BIN" ]; then
    printf '%s\n' "$NEW_GPU_CPP_SHA" > "$GPU_CPP_STAMP"
  fi
fi

if [ "$REBUILD_ICD" -eq 1 ] || [ "$REBUILD_GPU_CPP" -eq 1 ]; then
  gaeru_track_host_file "$GPU_ICD_BIN" gaeru-gpu-ai
  gaeru_track_host_file "$GPU_AI_BIN" gaeru-gpu-ai

  /usr/local/sbin/ubuntu-mount.sh 2>/dev/null || true
  if [ "$REBUILD_ICD" -eq 1 ]; then
    echo "Rebuilding libHybrisOpenCL.so for source SHA $NEW_GPU_ICD_SHA..."
    chroot /storage/ubuntu bash -euo pipefail -c '
      gcc -O2 -fPIC -shared -Wall -Wextra -Wno-unused-parameter -Wno-deprecated-declarations \
        -o /storage/gpu-ai-build/libHybrisOpenCL.so.new \
        /storage/gpu-ai-build/hybris_opencl_icd.c \
        /usr/lib/aarch64-linux-gnu/libhybris-common.so.1 -lpthread -ldl -lm
      chmod 0755 /storage/gpu-ai-build/libHybrisOpenCL.so.new
      mv -f /storage/gpu-ai-build/libHybrisOpenCL.so.new /usr/local/lib/libHybrisOpenCL.so
    '
    printf '%s\n' "$NEW_GPU_ICD_SHA" > "$GPU_ICD_STAMP"
  fi
  if [ "$REBUILD_GPU_CPP" -eq 1 ]; then
    echo "Rebuilding gaeru-gpu-ai for source SHA $NEW_GPU_CPP_SHA..."
    chroot /storage/ubuntu bash -euo pipefail -c '
      g++ -O2 -std=c++17 -Wall -Wextra -Wno-unused-parameter -pthread \
        -I/storage/gpu-ai-build/MNN/include \
        -I/storage/gpu-ai-build/llama.cpp/vendor/cpp-httplib \
        -I/storage/gpu-ai-build/llama.cpp/vendor/nlohmann \
        /storage/gpu-ai-build/gaeru-gpu-ai.cpp \
        /storage/gpu-ai-build/httplib.o \
        -o /storage/gpu-ai-build/gaeru-gpu-ai.new \
        -L/usr/local/lib -Wl,-rpath,/usr/local/lib -lMNN -lOpenCL -lpthread
      chmod 0755 /storage/gpu-ai-build/gaeru-gpu-ai.new
      mv -f /storage/gpu-ai-build/gaeru-gpu-ai.new /usr/local/bin/gaeru-gpu-ai
    '
    printf '%s\n' "$NEW_GPU_CPP_SHA" > "$GPU_CPP_STAMP"
  fi
  echo "Restarting gaeru-gpu-ai to activate rebuilt GPU binaries..."
  initctl restart gaeru-gpu-ai 2>/dev/null || (initctl stop gaeru-gpu-ai 2>/dev/null || true; initctl start gaeru-gpu-ai)
  GPU_OK=0
  for attempt in $(seq 1 20); do
    GPU_BODY=$(curl -fsS --max-time 3 http://127.0.0.1:3100/health 2>/dev/null || true)
    if [ -n "$GPU_BODY" ] && printf '%s' "$GPU_BODY" | run_mi6_node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.exit(d && (d.ok === true || d.status === "ok") ? 0 : 1);' 2>/dev/null; then
      echo "GPU_AI_REBUILT_AND_HEALTHY=true (attempt $attempt)"
      GPU_OK=1
      break
    fi
    sleep 2
  done
  if [ "$GPU_OK" -ne 1 ]; then
    echo "ERROR: gaeru-gpu-ai failed health check after C/C++ rebuild" >&2
    exit 1
  fi
fi
gaeru_commit_transaction
echo "RELEASE_VERIFIED=$EXPECTED_SHA"

'@

  $remoteScript = $remoteTemplate.
    Replace("__UPLOAD_STAGE__", $remoteStage).
    Replace("__CODE_SHA256__", $codeHash).
    Replace("__GIT_SHA256__", $gitHash).
    Replace("__CODE_TAR__", $codeTarName).
    Replace("__GIT_TAR__", $gitTarName).
    Replace("__EXPECTED_SHA__", $headSha).
    Replace("__RELOAD_MODE__", $reloadMode).
    Replace("__LIFECYCLE_HELPERS__", $lifecycle)

  Write-Host "[deploy:mi6] Applying synced release on $Mi6Host ..."
  $prevPref = $ErrorActionPreference
  $prevOutEnc = $OutputEncoding
  $ErrorActionPreference = "Continue"
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  try {
    $remoteScript | & ssh @sshOpts $Mi6Host "sed '1s/^\xEF\xBB\xBF//' | tr -d '\r' | bash -s"
    $sshCode = $LASTEXITCODE
  } finally {
    $OutputEncoding = $prevOutEnc
    $ErrorActionPreference = $prevPref
  }
  if ($sshCode -ne 0) {
    throw "Remote deployment script failed with exit code $sshCode"
  }
  if ($SkipReload) { Write-Host "[deploy:mi6] Staged $headSha; live application unchanged." } else { Write-Host "[deploy:mi6] Completed cleanly at $headSha." }
} finally {
  if ($remoteStage) {
    & ssh @sshOpts $Mi6Host "if test ! -L '$remoteStage' && test -d '$remoteStage'; then rm -f -- '$remoteStage/$codeTarName' '$remoteStage/$gitTarName' && rmdir -- '$remoteStage'; fi"
    if ($LASTEXITCODE -ne 0) { Write-Warning "Mi 6 staging cleanup failed: $remoteStage" }
  }
  if (Test-Path $tmpDir) {
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
