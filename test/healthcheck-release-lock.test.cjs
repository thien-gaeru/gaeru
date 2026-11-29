'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

test('health recovery checks a held release lock rather than a persistent filename', () => {
  const file = fs.readFileSync(path.join(__dirname, '../infra/mi6/sbin/gaeru-healthcheck.sh'), 'utf8');
  const start = file.indexOf('is_release_operation_active() {');
  const end = file.indexOf('\ncheck_once()', start);
  assert.ok(start >= 0 && end > start);
  const fn = file.slice(start, end);
  const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
  const script = fn + `
# Fixture files and flock outcomes only: no host paths or process operations.
test() { builtin test "$@"; }
[() { if builtin test "\${1:-}" = -e; then builtin test "$2" != /fixture/absent; else builtin test "$@"; fi; }
flock() { builtin test "$1" = -n && builtin test "$2" = /fixture/lock && builtin test "$3" = true || return 2; return "$LOCK_RESULT"; }
LOCK_RESULT=0
if is_release_operation_active /fixture/absent; then exit 10; fi
if is_release_operation_active /fixture/lock; then exit 11; fi
LOCK_RESULT=1
is_release_operation_active /fixture/lock || exit 12
LOCK_RESULT=2
is_release_operation_active /fixture/lock || exit 13
`;
  const run = cp.spawnSync(bash, ['-s'], { input: script, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
  assert.match(file, /is_release_operation_active && deploying=1/);
});
