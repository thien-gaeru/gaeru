'use strict';
// Runs only two extracted verification functions against synthetic private files.
// Does not source the full restore entry point or access any production path.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const out = path.resolve(process.argv[2] || path.join(root, '../strict-completion-evidence/traceability'));
const sourcePath = 'scripts/mi6-backup/gaeru-full-restore.sh';
const source = fs.readFileSync(path.join(root, sourcePath), 'utf8').replace(/\r\n/g, '\n');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const asBash = value => value.replaceAll('\\', '/').replace(/^([a-z]):/i, (_all, drive) => '/' + drive.toLowerCase());
const actualFunction = name => {
  const match = source.match(new RegExp('^' + name + '\\(\\) \\{[\\s\\S]*?^\\}', 'm'));
  if (!match) throw new Error('Missing actual source function ' + name);
  return { text: match[0], line: source.slice(0, match.index).split('\n').length };
};
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-envelope-capability-'));
let report;
try {
  const payload = 'Synthetic plaintext, deliberately not an OpenPGP envelope.\n';
  fs.writeFileSync(path.join(fixture, 'input.gpg'), payload);
  fs.writeFileSync(path.join(fixture, 'input.gpg.sha256'), hash(payload) + '  input.gpg\n');
  const checksum = actualFunction('assert_sha256_companion');
  const envelope = actualFunction('verify_gpg_envelope');
  const script = [
    'set -euo pipefail', 'cd "$FIXTURE_ROOT"',
    'die() { printf "%s\\n" "$*" >&2; exit 1; }',
    // Simulate the real missing-tool branch while retaining real sha256sum behavior.
    'command() { if [ "${1:-}" = "-v" ] && [ "${2:-}" = "gpg" ]; then return 1; fi; builtin command "$@"; }',
    checksum.text, envelope.text,
    'verify_gpg_envelope input.gpg', 'printf "ENVELOPE_FUNCTION_RETURNED_SUCCESS\\n"'
  ].join('\n') + '\n';
  const scriptFile = path.join(fixture, 'run.sh');
  fs.writeFileSync(scriptFile, script);
  const result = spawnSync(bash, ['--noprofile', '--norc', asBash(scriptFile)], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, FIXTURE_ROOT: asBash(fixture) }
  });
  report = { issue: 'TRACE-OPS-001', sourcePath, sourceSha256LF: hash(source), functions: [checksum, envelope].map(row => ({ line: row.line, sha256: hash(row.text) })), scenario: 'Matching real SHA256 of plaintext .gpg; command lookup simulates gpg unavailable', expected: 'NONZERO_EXIT_MISSING_REQUIRED_ENVELOPE_CAPABILITY', observed: { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error?.message || null }, status: result.error ? 'BLOCKED' : result.status === 0 ? 'FAIL' : 'PASS', limitation: 'Focused extracted actual verification functions only, no full restore or real encrypted-backup acceptance.' };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, report.status === 'PASS' ? 'restore-missing-gpg-green.json' : 'restore-missing-gpg-reproduction.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  const resolved = path.resolve(fixture);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'gaeru-envelope-capability-')) throw new Error('Unsafe fixture cleanup path');
  fs.rmSync(resolved, { recursive: true, force: true });
}
process.exitCode = report?.status === 'PASS' ? 0 : 1;
