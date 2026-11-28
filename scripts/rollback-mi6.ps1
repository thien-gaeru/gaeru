<#
.SYNOPSIS
  1-command atomic application rollback on Xiaomi Mi 6 using immutable /storage/releases/<sha> directories.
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
[ -d "$RELEASE_DIR" ] || { echo "ERROR: Release directory not found: $RELEASE_DIR" >&2; exit 1; }
ln -sfn "$RELEASE_DIR" "$APP_DIR/current"
cp -a "$RELEASE_DIR/." "$APP_DIR/"
MASTER_PID=$(pgrep -f 'node src/cluster(-master)?\.js' | head -n 1 || true)
if [ -n "$MASTER_PID" ]; then
  kill -HUP "$MASTER_PID"
else
  initctl restart node-app APP=gaeru || initctl start node-app APP=gaeru
fi
for i in $(seq 1 20); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3000/readyz 2>/dev/null || echo 000)
  if [ "$CODE" = "200" ]; then
    echo "ROLLBACK_VERIFIED=$TARGET_SHA readyz=200"
    exit 0
  fi
  sleep 2
done
echo "ERROR: /readyz did not return 200 after rollback to $TARGET_SHA" >&2
exit 1
'@.Replace("__TARGET_SHA__", $TargetSha)

$remote | & ssh @sshOpts $Mi6Host "sed '1s/^\xEF\xBB\xBF//' | tr -d '\r' | bash -s"
if ($LASTEXITCODE -ne 0) { throw "Rollback failed with exit code $LASTEXITCODE" }
