'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const source = fs.readFileSync(path.join(__dirname, '../scripts/mi6-backup/gaeru-gdrive-sync.sh'), 'utf8').replace(/\r\n/g, '\n');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const available = { skip: spawnSync(bash, ['--version'], { windowsHide: true }).status === 0 ? false : 'Bash required for isolated backup operation fixtures' };
const asBash = value => value.replace(/\\/g, '/').replace(/^([a-z]):/i, (_all, drive) => `/${drive.toLowerCase()}`);

function actualFunction(name) {
  const body = source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  assert.ok(body, `Missing actual function ${name}`);
  return body;
}

function runPrune(t, failure, priorStatus = 'ok') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-strict-prune-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + 'gaeru-strict-prune-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const footer = source.slice(source.indexOf('STAMP_UTC=$(date -u'));
  assert.ok(footer.startsWith('STAMP_UTC='), 'Use the real atomic status writer and final exit policy');
  const script = `set -euo pipefail
cd "$FIXTURE_ROOT"
MODE=media
REMOTE_ROOT='mock:GAERU_Backups'
REMOTE_RETENTION_AGE=48h
COMMON_FLAGS=(--transfers 1 --checkers 2)
STATUS_FILE="$FIXTURE_ROOT/status.json"
SYNC_STATUS="$PRIOR_STATUS"
SYNC_WARNINGS=()
log() { printf '%s\\n' "$*"; }
run_rclone() {
  printf 'CALL' >> calls.txt
  printf '\\t%s' "$@" >> calls.txt
  printf '\\n' >> calls.txt
  local trashed=0
  for arg in "$@"; do [ "$arg" != --drive-trashed-only ] || trashed=1; done
  if [ "$FAILURE" = first ] && [ "$trashed" = 0 ]; then return 9; fi
  if [ "$FAILURE" = second ] && [ "$trashed" = 1 ]; then return 13; fi
  if [ "$FAILURE" = both ]; then return 17; fi
  return 0
}
${actualFunction('prune_remote_subdir')}
if prune_remote_subdir media --filter '- newest.tar.gz.gpg' --filter '- newest.tar.gz.gpg.sha256'; then
  printf 'PRUNE_RESULT=success\\n'
else
  printf 'PRUNE_RESULT=failure\\n'
fi
${footer}
`;
  const scriptPath = path.join(root, 'probe.sh');
  fs.writeFileSync(scriptPath, script);
  const result = spawnSync(bash, ['--noprofile', '--norc', asBash(scriptPath)], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
    env: { ...process.env, FIXTURE_ROOT: asBash(root), FAILURE: failure, PRIOR_STATUS: priorStatus }
  });
  return { ...result, exitCode: result.status, status: JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8')), calls: fs.readFileSync(path.join(root, 'calls.txt'), 'utf8').trim().split('\n').map(line => line.split('\t').slice(1)), root };
}

test('verified retention prune succeeds and preserves active newest-pair exclusions', available, t => {
  const result = runPrune(t, 'none');
  assert.equal(result.status.status, 'ok');
  assert.equal(result.status.remote_retention_age, '48h');
  assert.equal(result.status.permanent_delete, true);
  assert.deepEqual(result.status.warnings, []);
  assert.equal(result.status.mode, 'media');
  assert.equal(result.status.remote, 'mock:GAERU_Backups');
  assert.equal(result.status.encrypted_only, true);
  assert.equal(result.status.last_sync_utc.length, 20);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.calls.length, 2);
  assert.ok(result.calls.every(args => args[0] === 'delete' && args[1] === 'mock:GAERU_Backups/media'));
  assert.ok(result.calls.every(args => args.includes('--drive-use-trash=false') && args.includes('48h')));
  assert.ok(result.calls[0].includes('- newest.tar.gz.gpg'));
  assert.ok(result.calls[0].includes('- newest.tar.gz.gpg.sha256'));
  assert.ok(result.calls[1].includes('--drive-trashed-only'));
  assert.match(result.stdout, /PRUNE_RESULT=success/);
});

for (const [failure, warnings] of [
  ['first', ['media_remote_prune_failed']],
  ['second', ['media_remote_trash_prune_failed']],
  ['both', ['media_remote_prune_failed', 'media_remote_trash_prune_failed']]
]) {
  test(`${failure} deletion failure is persisted and makes the final task fail`, available, t => {
    const result = runPrune(t, failure);
    assert.equal(result.status.status, 'prune_failed');
    assert.deepEqual(result.status.warnings, warnings);
    assert.equal(result.calls.length, 2);
    assert.match(result.stdout, /PRUNE_RESULT=failure/);
    assert.match(result.stdout, /WARN/);
    assert.match(result.stdout, /Finished with status=prune_failed/);
    // spawnSync's numeric status is retained separately from parsed JSON below.
    assert.equal(result.exitCode, 2);
  });
}

test('prune failure does not replace an earlier verification failure', available, t => {
  const result = runPrune(t, 'second', 'verify_failed');
  assert.equal(result.status.status, 'verify_failed');
  assert.deepEqual(result.status.warnings, ['media_remote_trash_prune_failed']);
  assert.equal(result.exitCode, 2);
});

function runBackupWorkflow(t, failure, mode = 'media') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-strict-prune-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + 'gaeru-strict-prune-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'media'));
  const newest = 'gaeru-media-config-20261130T031200.tar.gz.gpg';
  fs.writeFileSync(path.join(root, 'media', newest), 'synthetic encrypted fixture');
  fs.writeFileSync(path.join(root, 'media', newest + '.sha256'), 'synthetic manifest');
  fs.mkdirSync(path.join(root, 'pg'));
  const stamp = '20261130T031200';
  const pgFiles = [`gaeru_store-${stamp}.dump.gpg`, `gaeru_store-${stamp}.sql.gz.gpg`, `gaeru_store-globals-${stamp}.sql.gz.gpg`];
  for (const name of pgFiles) {
    fs.writeFileSync(path.join(root, 'pg', name), 'synthetic encrypted fixture');
    fs.writeFileSync(path.join(root, 'pg', name + '.sha256'), 'synthetic manifest');
  }
  // Run the actual sync functions, real remote-verification control flow, dispatch,
  // atomic status writer and exit policy. Only host paths/rclone are fixture boundaries.
  const start = source.indexOf('COMMON_FLAGS=(');
  assert.ok(start > 0);
  const workflow = source.slice(start)
    .replaceAll('/userdata/storage/gaeru-media-backups', '${FIXTURE_ROOT}/media')
    .replaceAll('/storage/gaeru-media-backups', '${FIXTURE_ROOT}/media')
    .replaceAll('/userdata/storage/gaeru-pg-backups', '${FIXTURE_ROOT}/pg')
    .replaceAll('/storage/gaeru-pg-backups', '${FIXTURE_ROOT}/pg')
    .replaceAll('/var/lib/gaeru-gdrive-daily-pg.date', '${FIXTURE_ROOT}/daily-pg.date');
  const script = `set -euo pipefail
cd "$FIXTURE_ROOT"
MODE="$FIXTURE_MODE"
REMOTE_ROOT='mock:GAERU_Backups'
REMOTE_RETENTION_AGE=48h
STATUS_FILE="$FIXTURE_ROOT/status.json"
log() { printf '%s\\n' "$*"; }
run_rclone() {
  printf 'CALL' >> calls.txt
  printf '\\t%s' "$@" >> calls.txt
  printf '\\n' >> calls.txt
  local trashed=0 selected=''
  for arg in "$@"; do
    [ "$arg" != --drive-trashed-only ] || trashed=1
    case "$arg" in '+ '*) selected="\${arg#+ }" ;; esac
  done
  case "$1" in
    ls) printf '100 %s\\n' "$selected" ;;
    check) if [ "$FAILURE" = verify ]; then return 7; fi ;;
    delete)
      if [ "$FAILURE" = first ] && [ "$trashed" = 0 ]; then return 9; fi
      if [ "$FAILURE" = second ] && [ "$trashed" = 1 ]; then return 13; fi
      ;;
  esac
  return 0
}
${workflow}
`;
  const scriptPath = path.join(root, 'workflow.sh');
  fs.writeFileSync(scriptPath, script);
  const result = spawnSync(bash, ['--noprofile', '--norc', asBash(scriptPath)], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
    env: { ...process.env, FIXTURE_ROOT: asBash(root), FAILURE: failure, FIXTURE_MODE: mode }
  });
  assert.ok(fs.existsSync(path.join(root, 'status.json')), result.stderr + result.stdout);
  return { ...result, exitCode: result.status, status: JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8')), calls: fs.readFileSync(path.join(root, 'calls.txt'), 'utf8').trim().split('\n').map(line => line.split('\t').slice(1)), newest, pgFiles };
}

test('media copy and content verification precede successful retention cleanup', available, t => {
  const result = runBackupWorkflow(t, 'none');
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.status.status, 'ok');
  assert.deepEqual(result.calls.map(args => args[0]), ['copy', 'ls', 'check', 'ls', 'check', 'delete', 'delete']);
  const activeDelete = result.calls.find(args => args[0] === 'delete');
  assert.ok(activeDelete.includes('- ' + result.newest));
  assert.ok(activeDelete.includes('- ' + result.newest + '.sha256'));
  assert.match(result.stdout, /backup push to Google Drive OK/);
});

for (const failure of ['first', 'second']) {
  test(`media workflow ${failure} prune failure reaches final status without a false success log`, available, t => {
    const result = runBackupWorkflow(t, failure);
    assert.equal(result.exitCode, 2, result.stderr);
    assert.equal(result.status.status, 'prune_failed');
    assert.equal(result.calls.filter(args => args[0] === 'delete').length, 2);
    assert.doesNotMatch(result.stdout, /backup push to Google Drive OK/);
    assert.match(result.stdout, /Backup push verified, but remote retention cleanup failed/);
  });
}

test('media content verification failure preserves remote backups without any prune attempt', available, t => {
  const result = runBackupWorkflow(t, 'verify');
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.status.status, 'verify_failed');
  assert.deepEqual(result.status.warnings, ['media_remote_verify_failed']);
  assert.equal(result.calls.filter(args => args[0] === 'delete').length, 0);
  assert.doesNotMatch(result.stdout, /backup push to Google Drive OK/);
});

test('PG copy verifies every complete dump/sql/globals pair before preserving them during prune', available, t => {
  const result = runBackupWorkflow(t, 'none', 'pg');
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.status.status, 'ok');
  const operations = result.calls.map(args => args[0]);
  assert.equal(operations[0], 'copy');
  assert.deepEqual(operations.slice(1, -2), Array.from({ length: 6 }, () => ['ls', 'check']).flat());
  assert.deepEqual(operations.slice(-2), ['delete', 'delete']);
  const activeDelete = result.calls.find(args => args[0] === 'delete');
  assert.equal(activeDelete[1], 'mock:GAERU_Backups/pg');
  assert.ok(activeDelete.includes('- *-latest.*'));
  assert.ok(activeDelete.includes('- *-latest.*.*'));
  for (const name of result.pgFiles) {
    assert.ok(activeDelete.includes('- ' + name));
    assert.ok(activeDelete.includes('- ' + name + '.sha256'));
  }
  assert.match(result.stdout, /backup push to Google Drive OK \(verified 6 files\)/);
});

for (const [failure, warning] of [['first', 'pg_remote_prune_failed'], ['second', 'pg_remote_trash_prune_failed']]) {
  test(`PG workflow ${failure} prune failure reaches final status without a false success log`, available, t => {
    const result = runBackupWorkflow(t, failure, 'pg');
    assert.equal(result.exitCode, 2, result.stderr);
    assert.equal(result.status.status, 'prune_failed');
    assert.deepEqual(result.status.warnings, [warning]);
    assert.equal(result.calls.filter(args => args[0] === 'delete').length, 2);
    assert.doesNotMatch(result.stdout, /backup push to Google Drive OK/);
    assert.match(result.stdout, /Backup push verified, but remote retention cleanup failed/);
  });
}

test('PG content verification failure preserves remote sets without any prune attempt', available, t => {
  const result = runBackupWorkflow(t, 'verify', 'pg');
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.status.status, 'verify_failed');
  assert.deepEqual(result.status.warnings, ['pg_remote_verify_failed']);
  assert.equal(result.calls.filter(args => args[0] === 'delete').length, 0);
  assert.doesNotMatch(result.stdout, /backup push to Google Drive OK/);
});
