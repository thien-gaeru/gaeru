'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const source = fs.readFileSync(path.join(__dirname, '../scripts/mi6-backup/gaeru-full-restore.sh'), 'utf8').replace(/\r\n/g, '\n');
const entry = source.indexOf('\ncase "${1:---help}" in');
assert.ok(entry > 0, 'source the function declarations without invoking a restore command');
const library = source.slice(0, entry);
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';

function model(mode) {
  // Every process/service/sleep command is replaced. This never sends signals,
  // opens a database or invokes the restore entrypoint on the test machine.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-quiescence-model-'));
  const counter = path.join(directory, 'checks').replace(/\\/g, '/');
  fs.writeFileSync(path.join(directory, 'checks'), '0');
  const quotedCounter = "'" + counter.replace(/'/g, "'\\''") + "'";
  const script = `${library}\ntrap - EXIT INT TERM
mode=${mode}
live=1
kills=0
counter=${quotedCounter}
initctl() {
  if [ "$1" = status ]; then
    case "$mode" in
      service-running) printf 'node-app (gaeru) start/running, process 424242\\n'; return 0 ;;
      service-error) printf 'cannot contact service manager\\n'; return 2 ;;
      unknown-instance) printf 'initctl: Unknown instance: node-app\\n'; return 1 ;;
      unknown-job) printf 'initctl: Unknown job: node-app\\n'; return 1 ;;
      *) printf 'node-app (gaeru) stop/waiting\\n'; return 0 ;;
    esac
  fi
  if [ "$mode" = stop-success ]; then live=0; return 0; fi
  return 1
}
inspect_model() {
  checks=$(cat "$counter")
  checks=$((checks + 1))
  printf '%s' "$checks" > "$counter"
  if [ "$mode" = scan-error ]; then return 2; fi
  case "$mode" in absent|service-running|service-error|unknown-instance|unknown-job) return 1 ;; esac
  if [ "$mode" = graceful-exit ] && [ "$checks" -ge 3 ]; then live=0; fi
  if [ "$mode" = delayed-term ] && [ "$kills" -gt 0 ] && [ "$checks" -ge 25 ]; then live=0; fi
  if [ "$mode" = scan-error-after-term ] && [ "$kills" -gt 0 ]; then return 2; fi
  [ "$live" -eq 1 ]
}
pgrep() { inspect_model; }
gaeru_app_pids() {
  if inspect_model; then printf '424242\\n'; return 0; else status=$?; fi
  [ "$status" -eq 1 ] && return 0
  return "$status"
}
kill() {
  kills=$((kills + 1))
  printf 'TERM_ATTEMPT\\n'
  case "$mode" in
    term-success) live=0; return 0 ;;
    kill-error-exited) live=0; return 1 ;;
    kill-error) return 1 ;;
  esac
  return 0
}
pkill() { kill; }
sleep() { return 0; }
stop_gaeru_app
printf 'AFTER_STOP kills=%s\\n' "$kills"
`;
  try {
    return spawnSync(bash, ['--noprofile', '--norc', '-s'], { input: script, encoding: 'utf8', timeout: 15000, windowsHide: true });
  } finally {
    const actual = fs.realpathSync(directory), temp = fs.realpathSync(os.tmpdir());
    assert.ok(actual.startsWith(temp + path.sep));
    fs.rmSync(actual, { recursive: true, force: true });
  }
}

for (const mode of ['absent', 'stop-success', 'graceful-exit', 'term-success', 'delayed-term', 'kill-error-exited', 'unknown-instance', 'unknown-job']) {
  test('restore quiescence proceeds only after confirmed absence: ' + mode, () => {
    const result = model(mode);
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /AFTER_STOP/);
    if (['absent', 'stop-success', 'graceful-exit', 'unknown-instance', 'unknown-job'].includes(mode)) assert.doesNotMatch(result.stdout, /TERM_ATTEMPT/);
    else assert.match(result.stdout, /TERM_ATTEMPT/);
  });
}
for (const mode of ['survives-term', 'kill-error', 'scan-error', 'scan-error-after-term', 'service-running', 'service-error']) {
  test('restore quiescence blocks the following mutation: ' + mode, () => {
    const result = model(mode);
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, 'must fail closed while stopping cannot be verified');
    assert.doesNotMatch(result.stdout, /AFTER_STOP/, 'following mutation sentinel must not be reached');
    assert.match(result.stderr, /ERROR:/);
    if (!['scan-error', 'service-running', 'service-error'].includes(mode)) assert.match(result.stdout, /TERM_ATTEMPT/);
  });
}

test('restore process identity passes independent metadata regressions without reading real processes', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, [path.join(__dirname, 'restore-process-identity.py'), '--source', path.join(__dirname, '../scripts/mi6-backup/gaeru-full-restore.sh')], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout.trim());
  assert.equal(report.status, 'PASS');
  assert.ok(report.caseCount >= 34);
  assert.equal(report.passes, report.caseCount);
  assert.deepEqual(report.failures, []);
  assert.equal(report.sourceStillSame, true);
});
