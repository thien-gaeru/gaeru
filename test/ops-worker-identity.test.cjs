'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
const posix = value => process.platform === 'win32' ? value.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase()) : value;
const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
const helper = fs.readFileSync(path.join(__dirname, '../scripts/mi6-release-lifecycle.sh'), 'utf8');

test('release verification rejects stale, incomplete or failed worker identities using the actual checker', () => {
  assert.ok(fs.existsSync(bash), 'Bash is required for the release identity gate');
  const tempRoot = fs.realpathSync(os.tmpdir());
  const fixture = fs.mkdtempSync(path.join(tempRoot, 'gaeru-worker-identity-'));
  const sha = '1'.repeat(40);
  const worker = { alive: true, ready: true, releaseSha: sha, pid: process.pid };
  const scenarios = [
    { name: 'ready restart', data: { numWorkers: 1, workers: [worker] }, pass: true },
    { name: 'ready rolling reload', data: { numWorkers: 1, workers: [worker], reloadSeq: 2, status: 'succeeded' }, rolling: true, pass: true },
    { name: 'stale SHA', data: { numWorkers: 1, workers: [{ ...worker, releaseSha: '2'.repeat(40) }] } },
    { name: 'worker not ready', data: { numWorkers: 1, workers: [{ ...worker, ready: false }] } },
    { name: 'worker marked dead', data: { numWorkers: 1, workers: [{ ...worker, alive: false }] } },
    { name: 'missing PID', data: { numWorkers: 1, workers: [{ ...worker, pid: null }] } },
    { name: 'missing worker slot', data: { numWorkers: 2, workers: [worker] } },
    { name: 'unexpected worker', data: { numWorkers: 1, workers: [worker, worker] } },
    { name: 'zero workers', data: { numWorkers: 0, workers: [] } },
    { name: 'stale reload sequence', data: { numWorkers: 1, workers: [worker], reloadSeq: 1, status: 'succeeded' }, rolling: true },
    { name: 'failed reload', data: { numWorkers: 1, workers: [worker], reloadSeq: 2, status: 'failed' }, rolling: true },
    { name: 'invalid status JSON', text: '{' }
  ];
  try {
    fs.mkdirSync(path.join(fixture, 'logs'));
    const status = path.join(fixture, 'logs/cluster-reload-status.json');
    for (const scenario of scenarios) {
      fs.writeFileSync(status, scenario.text ?? JSON.stringify(scenario.data));
      const program = 'set -euo pipefail\nAPP_DIR=' + quote(posix(fixture)) + '\n' + helper + '\ngaeru_verify_workers ' + quote(sha) + ' 1 ' + (scenario.rolling ? '1' : '0') + '\n';
      const result = cp.spawnSync(bash, ['-s'], { input: program, encoding: 'utf8', windowsHide: true, timeout: 10000 });
      assert.equal(result.error, undefined, scenario.name + ': ' + result.error?.message);
      assert.equal(result.status === 0, scenario.pass === true, scenario.name + ': ' + result.stderr);
    }
  } finally {
    assert.equal(path.dirname(fs.realpathSync(fixture)), tempRoot);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
