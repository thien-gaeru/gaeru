'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const source = fs.readFileSync(path.resolve(__dirname, '../mi6-backup/gaeru-full-restore.sh'), 'utf8').replace(/\r\n/g, '\n');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const gpg = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/gpg.exe' : 'gpg';
const asBash = value => value.replaceAll('\\', '/').replace(/^([a-z]):/i, (_all, drive) => '/' + drive.toLowerCase());
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const actualFunction = name => {
  const result = source.match(new RegExp('^' + name + '\\(\\) \\{[\\s\\S]*?^\\}', 'm'))?.[0];
  assert.ok(result, 'Missing actual restore function ' + name);
  return result;
};
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-envelope-regression-'));
  const home = path.join(root, 'gnupg');
  fs.mkdirSync(home, { mode: 0o700 });
  t.after(() => {
    const gpgconf = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/gpgconf.exe' : 'gpgconf';
    spawnSync(gpgconf, ['--homedir', process.platform === 'win32' ? asBash(home) : home, '--kill', 'gpg-agent'], { windowsHide: true, timeout: 10000 });
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + 'gaeru-envelope-regression-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function checksum() {
    fs.writeFileSync(path.join(root, 'input.gpg.sha256'), sha(fs.readFileSync(path.join(root, 'input.gpg'))) + '  input.gpg\n');
  }
  function verify({ missingGpg = false } = {}) {
    const file = path.join(root, 'run.sh');
    const lines = ['set -euo pipefail', 'cd "$FIXTURE_ROOT"', 'die() { printf "%s\\n" "$*" >&2; exit 1; }'];
    if (missingGpg) lines.push('command() { if [ "${1:-}" = "-v" ] && [ "${2:-}" = "gpg" ]; then return 1; fi; builtin command "$@"; }');
    lines.push(actualFunction('assert_sha256_companion'), actualFunction('verify_gpg_envelope'), 'verify_gpg_envelope input.gpg');
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return spawnSync(bash, ['--noprofile', '--norc', asBash(file)], { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, FIXTURE_ROOT: asBash(root), GNUPGHOME: asBash(home) } });
  }
  function invokeGpg(args) {
    const actualArgs = process.platform === 'win32' ? args.map(arg => /^[a-z]:[\\/]/i.test(arg) ? asBash(arg) : arg) : args;
    const result = spawnSync(gpg, ['--homedir', process.platform === 'win32' ? asBash(home) : home, '--batch', '--yes', '--pinentry-mode', 'loopback', ...actualArgs], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result;
  }
  return { root, home, checksum, verify, invokeGpg };
}

test('missing gpg fails envelope verification even when a plaintext .gpg has a matching real checksum', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'input.gpg'), 'Synthetic plaintext is not OpenPGP.');
  f.checksum();
  const result = f.verify({ missingGpg: true });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /gpg.*required/i);
});

test('available gpg rejects matching-checksum plaintext and checksum mismatch', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'input.gpg'), 'Synthetic plaintext is not OpenPGP.');
  f.checksum();
  const malformed = f.verify();
  assert.notEqual(malformed.status, 0, malformed.stdout + malformed.stderr);
  assert.match(malformed.stderr, /not a valid OpenPGP/);
  fs.appendFileSync(path.join(f.root, 'input.gpg'), 'corruption');
  const mismatch = f.verify();
  assert.notEqual(mismatch.status, 0, mismatch.stdout + mismatch.stderr);
  assert.match(mismatch.stderr, /SHA-256 checksum mismatch/);
});

test('valid encrypted envelope verifies with only the synthetic public key available', t => {
  const f = fixture(t);
  const identity = 'GAERU Synthetic Envelope <envelope@example.invalid>';
  f.invokeGpg(['--passphrase', '', '--quick-generate-key', identity, 'rsa2048', 'encr', '1d']);
  const listing = f.invokeGpg(['--with-colons', '--list-keys', identity]);
  const fingerprint = listing.stdout.split(/\r?\n/).find(line => line.startsWith('fpr:'))?.split(':')[9];
  assert.match(fingerprint || '', /^[0-9A-F]{40,64}$/);
  const plaintext = path.join(f.root, 'synthetic.txt');
  fs.writeFileSync(plaintext, 'Synthetic envelope test only; no recovery data.');
  f.invokeGpg(['--trust-model', 'always', '--recipient', fingerprint, '--output', path.join(f.root, 'input.gpg'), '--encrypt', plaintext]);
  f.invokeGpg(['--delete-secret-keys', fingerprint]);
  assert.doesNotMatch(f.invokeGpg(['--with-colons', '--list-secret-keys']).stdout, /^sec:/m);
  f.checksum();
  const result = f.verify();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
