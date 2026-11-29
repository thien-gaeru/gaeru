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
$lifecycle = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'mi6-release-lifecycle.sh'), [System.Text.Encoding]::UTF8).Replace("`r`n", "`n")
$remote = @'
set -Eeuo pipefail
export LC_ALL=C
APP_DIR="/storage/apps/gaeru"
TARGET_SHA="__TARGET_SHA__"
EXPECTED_SHA="$TARGET_SHA"
RELEASES_ROOT="/storage/releases"
RELEASE_DIR="$RELEASES_ROOT/$TARGET_SHA"
DEPLOY_LOCK="/run/gaeru-deploy.lock"
__LIFECYCLE_HELPERS__
gaeru_lock
gaeru_prepare_transaction
gaeru_stage_dependencies
gaeru_apply_release
gaeru_activate_release restart
gaeru_commit_transaction
echo "ROLLBACK_VERIFIED=$TARGET_SHA readyz=200"
'@.Replace("__TARGET_SHA__", $TargetSha).Replace("__LIFECYCLE_HELPERS__", $lifecycle)

$prevEnc = $OutputEncoding
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  $remote | & ssh @sshOpts $Mi6Host "sed '1s/^\xEF\xBB\xBF//' | tr -d '\r' | bash -s"
  if ($LASTEXITCODE -ne 0) { throw "Rollback failed with exit code $LASTEXITCODE" }
} finally {
  $OutputEncoding = $prevEnc
}
