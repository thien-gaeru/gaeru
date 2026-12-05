'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scriptPath = path.join(__dirname, '../scripts/mi6-backup/gaeru-full-restore.sh');
const source = fs.readFileSync(scriptPath, 'utf8').replace(/\r\n/g, '\n');
const available = process.platform === 'linux' && process.getuid() === 0 &&
  ['gpg', 'gpgv', 'python3', 'bash'].every(command => spawnSync(command, ['--version']).status === 0);
const options = { skip: available ? false : 'Requires isolated Linux root fixture and GnuPG/Python/Bash' };
const functions = ['verify_backup_signature', 'verify_restore_input', 'assert_sha256_companion',
  'snapshot_restore_input', 'prepare_restore_input', 'stream_restore_input'].map(name => {
  const body = source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  assert.ok(body, name);
  return body;
}).join('\n');

test('recovery authenticates an immutable snapshot against a root-controlled signer keyring', options, async t => {
  // /run is root-controlled; no host config, production paths or real keys are read.
  const root = fs.mkdtempSync('/run/gaeru-signature-fixture-');
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'gnupg');
  fs.mkdirSync(home, { mode: 0o700 });
  const keyring = path.join(root, 'signers.gpg');
  const input = path.join(root, 'synthetic.dump');
  const env = { ...process.env, GNUPGHOME: home, GAERU_BACKUP_TRUSTED_KEYRING: keyring };
  function command(program, args) {
    const r = spawnSync(program, args, { encoding: 'utf8', timeout: 30000, env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r;
  }
  for (const name of ['approved@example.invalid', 'untrusted@example.invalid']) {
    command('gpg', ['--batch', '--pinentry-mode', 'loopback', '--passphrase', '', '--quick-generate-key', name, 'rsa2048', 'sign,encrypt', '0']);
  }
  command('gpg', ['--batch', '--output', keyring, '--export', 'approved@example.invalid']);
  fs.chmodSync(keyring, 0o600);
  function sign(name = 'approved@example.invalid', target = input) {
    command('gpg', ['--batch', '--yes', '--pinentry-mode', 'loopback', '--passphrase', '', '--local-user', name, '--detach-sign', target]);
  }
  function run(body, extra = {}) {
    return spawnSync('bash', ['--noprofile', '--norc', '-c', `set -euo pipefail\numask 077\ndie() { printf '%s\\n' "$*" >&2; exit 1; }\n${functions}\n${body}`], {
      encoding: 'utf8', timeout: 15000, env: { ...env, INPUT: input, FIXTURE_ROOT: root, ...extra }
    });
  }
  fs.writeFileSync(input, 'synthetic original bytes');
  await t.test('unsigned input is rejected even with the old bypass flags', () => {
    const r = run('verify_restore_input "$INPUT"', { GAERU_REQUIRE_BACKUP_SIGNATURE: '0', GAERU_ALLOW_UNSIGNED_EMERGENCY: '1' });
    assert.notEqual(r.status, 0); assert.match(r.stderr, /Missing mandatory detached backup signature/);
  });
  await t.test('approved detached signature is accepted', () => {
    sign(); const r = run('verify_restore_input "$INPUT"');
    assert.equal(r.status, 0, r.stderr);
  });
  await t.test('altered bytes fail signature verification', () => {
    fs.appendFileSync(input, ' altered'); const r = run('verify_restore_input "$INPUT"');
    assert.notEqual(r.status, 0); assert.match(r.stderr, /invalid or not made by an approved/);
    fs.writeFileSync(input, 'synthetic original bytes');
  });
  await t.test('a key present in the invoking default keyring is still untrusted', () => {
    sign('untrusted@example.invalid'); const r = run('verify_restore_input "$INPUT"');
    assert.notEqual(r.status, 0); assert.match(r.stderr, /invalid or not made by an approved/); sign();
  });
  await t.test('a checksum for another file cannot substitute for the restore input', () => {
    const { createHash } = require('node:crypto');
    fs.writeFileSync(input + '.sha256', createHash('sha256').update(fs.readFileSync(input)).digest('hex') + '  other.dump\n');
    const r = run('verify_restore_input "$INPUT"');
    assert.notEqual(r.status, 0); assert.match(r.stderr, /invalid companion/);
    fs.unlinkSync(input + '.sha256');
  });
  await t.test('missing, symlinked or writable trust keyrings are rejected', () => {
    const link = path.join(root, 'linked.gpg'); fs.symlinkSync(keyring, link);
    for (const ring of [path.join(root, 'missing.gpg'), link]) {
      assert.notEqual(run('verify_restore_input "$INPUT"', { GAERU_BACKUP_TRUSTED_KEYRING: ring }).status, 0);
    }
    fs.chmodSync(keyring, 0o666); assert.notEqual(run('verify_restore_input "$INPUT"').status, 0);
    fs.chmodSync(keyring, 0o600);
    fs.chmodSync(root, 0o777); assert.notEqual(run('verify_restore_input "$INPUT"').status, 0);
    fs.chmodSync(root, 0o700);
  });
  await t.test('plaintext recovery reads the verified snapshot after original replacement', () => {
    const r = run('copy=$(prepare_restore_input "$INPUT" "$FIXTURE_ROOT/output")\n[ "$copy" != "$INPUT" ]\nprintf replaced > "$INPUT"\nstream_restore_input "$copy"');
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, 'synthetic original bytes');
    fs.writeFileSync(input, 'synthetic original bytes');
  });
  await t.test('snapshot failures stop even inside command substitutions', () => {
    const marker = path.join(root, 'cp-called');
    const failure = 'mktemp() { return 23; }\ncp() { printf called > "$FIXTURE_ROOT/cp-called"; return 24; }';
    const failedDirectory = run(failure + '\ncopy=$(prepare_restore_input "$INPUT" "$FIXTURE_ROOT/output")\nprintf MUTATION_SENTINEL');
    assert.notEqual(failedDirectory.status, 0); assert.equal(fs.existsSync(marker), false, 'copy must not start after mktemp failure');
    const failedCopy = run('cp() { return 24; }\ncopy=$(prepare_restore_input "$INPUT" "$FIXTURE_ROOT/output")\nprintf MUTATION_SENTINEL');
    assert.notEqual(failedCopy.status, 0); assert.doesNotMatch(failedCopy.stdout, /MUTATION_SENTINEL/);
  });
  await t.test('encrypted recovery verifies the ciphertext signature before decrypting', () => {
    const encrypted = input + '.gpg';
    command('gpg', ['--batch', '--yes', '--trust-model', 'always', '--recipient', 'approved@example.invalid', '--output', encrypted, '--encrypt', input]);
    sign('approved@example.invalid', encrypted);
    const { createHash } = require('node:crypto');
    fs.writeFileSync(encrypted + '.sha256', createHash('sha256').update(fs.readFileSync(encrypted)).digest('hex') + '  ' + path.basename(encrypted) + '\n');
    const r = run('copy=$(prepare_restore_input "$INPUT" "$FIXTURE_ROOT/decrypted")\ncat "$copy"', { INPUT: encrypted });
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, 'synthetic original bytes');
    fs.unlinkSync(encrypted + '.sig');
    assert.notEqual(run('prepare_restore_input "$INPUT" "$FIXTURE_ROOT/decrypted"', { INPUT: encrypted }).status, 0);
  });
  await t.test('both real CLI restore entrypoints reject unsigned input before live operations', () => {
    fs.unlinkSync(input + '.sig');
    for (const mode of ['--restore-db', '--restore-media-code']) {
      const r = spawnSync('bash', [scriptPath, mode, input], { env, encoding: 'utf8', timeout: 10000 });
      assert.notEqual(r.status, 0); assert.match(r.stderr, /Missing mandatory detached backup signature/);
    }
  });
});
