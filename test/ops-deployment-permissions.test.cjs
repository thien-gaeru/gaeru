'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
const helper = fs.readFileSync(path.join(ROOT, 'scripts/mi6-release-lifecycle.sh'), 'utf8').replace(/\r\n/g, '\n');
const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
const posix = value => process.platform === 'win32' ? value.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase()) : value;
const write = (filename, content) => { fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, content); };
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-deploy-permissions-'));
  t.after(() => {
    const actual = fs.realpathSync(directory), temp = fs.realpathSync(os.tmpdir());
    assert.ok(actual.startsWith(temp + path.sep));
    fs.rmSync(actual, { recursive: true, force: true });
  });
  const app = path.join(directory, 'storage/apps/gaeru'), releases = path.join(directory, 'storage/releases');
  const source = path.join(releases, 'target');
  write(path.join(source, 'src/deep/app.js'), 'published');
  write(path.join(app, 'src/deep/app.js'), 'previous');
  write(path.join(app, '.git/config'), 'metadata');
  for (const runtime of ['media', 'logs', 'node_modules']) write(path.join(app, runtime, 'keep'), runtime);
  for (const runtime of ['.env', 'app.env']) write(path.join(app, runtime), runtime);
  write(path.join(directory, 'storage/apps/sibling/keep'), 'sibling');
  const list = path.join(directory, 'files'); write(list, 'src/deep/app.js\n');
  return { directory, app, releases, source, list };
}
function bash(script, timeout = 30000) {
  const result = cp.spawnSync(BASH, ['-s'], { input: script, encoding: 'utf8', timeout, windowsHide: true });
  assert.equal(result.error, undefined, result.stderr);
  return result;
}
function variables(f) {
  return `APP_DIR=${quote(posix(f.app))}\nRELEASES_ROOT=${quote(posix(f.releases))}\nFROM=${quote(posix(f.source))}\nLIST=${quote(posix(f.list))}\n`;
}
function extract(name) {
  const start = helper.indexOf(name + '() {');
  assert.notEqual(start, -1);
  const end = helper.indexOf('\n}\n', start);
  assert.ok(end > start);
  return helper.slice(start, end + 3);
}

test('metadata extraction removes archive write permissions before privileged Git reads it', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts/sync-to-mi6.ps1'), 'utf8').replace(/\r\n/g, '\n');
  const program = source.split("$remoteTemplate = @'\n")[1].split("\n'@")[0];
  const firstGit = program.indexOf('git -c core.fsmonitor=false');
  const normalize = program.indexOf('gaeru_secure_tree "$STAGE_DIR"');
  assert.ok(normalize > 0 && normalize < firstGit);
  assert.match(program, /umask 077; tar[^\n]+--no-same-permissions[^\n]+"\$CODE_TAR"/);
  assert.match(program, /umask 077; tar[^\n]+--no-same-permissions[^\n]+"\$GIT_TAR"/);
  assert.doesNotMatch(program, /chmod -R g\+rX,o-rwx/);
  assert.doesNotMatch(program, /(?:chown|chmod)[^\n]+\$APP_DIR\/\$runtime_env/);
  // Parse the embedded remote program without executing it.
  const parsed = cp.spawnSync(BASH, ['-n'], { input: program.replace('__LIFECYCLE_HELPERS__', helper), encoding: 'utf8', windowsHide: true });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test('source-copy fixture protects every parent before tar and leaves runtime leaves untouched', t => {
  const f = fixture(t), log = path.join(f.directory, 'calls');
  const script = `set -euo pipefail\n${variables(f)}${helper}\n` +
    `gaeru_assert_external_directory(){ return 0; }\n` +
    `chown(){ printf 'owner %s\\n' "$*" >> ${quote(posix(log))}; }\n` +
    `chmod(){ printf 'mode %s\\n' "$*" >> ${quote(posix(log))}; }\n` +
    `tar(){ printf 'tar\\n' >> ${quote(posix(log))}; command tar "$@"; }\n` +
    `gaeru_secure_tree "$APP_DIR/.git"\ngaeru_copy_files "$FROM" "$APP_DIR" "$LIST"\n`;
  const result = bash(script);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(f.app, 'src/deep/app.js'), 'utf8'), 'published');
  const calls = fs.readFileSync(log, 'utf8').split('\n'), tar = calls.indexOf('tar');
  assert.ok(tar > 0);
  for (const directory of [path.dirname(f.app), f.app, path.join(f.app, 'src'), path.join(f.app, 'src/deep'), f.releases, f.source, path.join(f.source, 'src'), path.join(f.source, 'src/deep')]) {
    const expected = 'owner root:www-data ' + posix(directory);
    assert.ok(calls.indexOf(expected) >= 0 && calls.indexOf(expected) < tar, expected + ' must precede tar');
  }
  for (const runtime of ['media', 'logs', 'node_modules', '.env', 'app.env']) {
    assert.ok(!calls.some(line => line.includes(posix(path.join(f.app, runtime)))), 'runtime leaf must not be normalized: ' + runtime);
  }
  assert.ok(!calls.some(line => line.includes('/sibling')), 'other apps must not be normalized');
  assert.ok(calls.some(line => line === 'mode u+rw,g+rX,go-w,o-rwx,u-s,g-s ' + posix(path.join(f.app, '.git/config'))));
});

test('external ancestry trusts only root and the exact Mi6 administrator storage anchor', () => {
  const cases = [
    { owner: 0, mode: '755', directory: '/userdata', pass: true },
    { owner: 33, mode: '755', directory: '/userdata', pass: false },
    { owner: 32011, mode: '755', directory: '/userdata/storage', pass: true },
    { owner: 32011, mode: '755', directory: '/userdata', pass: false },
    { owner: 32011, mode: '775', directory: '/userdata/storage', pass: false },
    { owner: 0, mode: '777', directory: '/userdata', pass: false }
  ];
  for (const row of cases) {
    const result = bash(`set -euo pipefail\nGAERU_STORAGE_ADMIN_UID=32011\n` +
      `[(){ if [[ "$1" = -d ]] || [[ "$1" = '!' && "$2" = -L ]]; then return 0; fi; builtin [ "$@"; }\nstat(){ printf '%s\\n' ${quote(row.owner + ' ' + row.mode)}; }\n` +
      extract('gaeru_assert_external_directory') + `\ngaeru_assert_external_directory ${quote(row.directory)}\n`);
    assert.equal(result.status === 0, row.pass, JSON.stringify(row) + ': ' + result.stderr);
  }
});

test('Linux DAC: runtime cannot rename protected source paths or write Git metadata; runtime data stays writable', t => {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) { t.skip('Requires real Linux root, UID 33, and runuser; Windows mocks cannot prove Linux DAC'); return; }
  const account = cp.spawnSync('id', ['-u', 'www-data'], { encoding: 'utf8' });
  if (account.status !== 0 || account.stdout.trim() !== '33' || cp.spawnSync('runuser', ['--version']).status !== 0) { t.skip('Requires the Mi6 runtime principal www-data UID 33 and runuser'); return; }
  const f = fixture(t), temp = posix(os.tmpdir());
  const mapped = helper.replace(/(?<![A-Za-z0-9_.-])\/(storage|userdata)(?=[/"'\s|:]|$)/g, (_, prefix) => posix(f.directory) + '/' + prefix)
    .replace('gaeru_assert_external_directory() {', 'gaeru_assert_external_directory_real() {');
  const script = `set -euo pipefail\n${variables(f)}${mapped}\n` +
    // Only the test's sticky temporary ancestor is exempted; its root-owned
    // fixture child cannot be renamed by UID 33. All managed permissions are real.
    `gaeru_assert_external_directory(){ if [ "$1" = ${quote(temp)} ]; then [ "$(stat -c '%u %a' "$1")" = '0 1777' ]; else gaeru_assert_external_directory_real "$1"; fi; }\n` +
    `chown 32011:32011 ${quote(posix(path.join(f.directory, 'storage')))}\n` +
    `chown 33:33 ${quote(posix(path.dirname(f.app)))}\n` +
    `chown -R 33:33 "$APP_DIR/src" "$APP_DIR/.git" "$APP_DIR/media" "$APP_DIR/logs" "$APP_DIR/node_modules" "$APP_DIR/.env" "$APP_DIR/app.env" ${quote(posix(path.join(f.directory, 'storage/apps/sibling')))}\n` +
    `chmod -R 0777 "$APP_DIR/src" "$APP_DIR/.git" "$FROM/src"\n` +
    `chmod 0660 "$APP_DIR/.env" "$APP_DIR/app.env"\n` +
    `chmod 0755 ${quote(posix(f.directory))} ${quote(posix(path.join(f.directory, 'storage')))} ${quote(posix(path.dirname(f.app)))}\n` +
    `before=$(stat -c '%u:%g:%a' "$APP_DIR/.env" "$APP_DIR/app.env" "$APP_DIR/media" "$APP_DIR/logs" "$APP_DIR/node_modules" ${quote(posix(path.join(f.directory, 'storage/apps/sibling')))} ${quote(posix(path.join(f.directory, 'storage')))})\n` +
    `gaeru_secure_tree "$APP_DIR/.git"\n` +
    `tar(){
      if runuser -u www-data -- sh -c 'mv "$1/src" "$1/src-attack"' _ "$APP_DIR" 2>/dev/null; then return 91; fi
      if runuser -u www-data -- sh -c 'mv "$1/src/deep" "$1/src/deep-attack"' _ "$APP_DIR" 2>/dev/null; then return 92; fi
      if runuser -u www-data -- sh -c 'printf attack >> "$1/.git/config"' _ "$APP_DIR" 2>/dev/null; then return 93; fi
      if runuser -u www-data -- sh -c 'mv "$1/src" "$1/src-attack"' _ "$FROM" 2>/dev/null; then return 94; fi
      command tar "$@"
    }\n` +
    `gaeru_copy_files "$FROM" "$APP_DIR" "$LIST"\n` +
    `after=$(stat -c '%u:%g:%a' "$APP_DIR/.env" "$APP_DIR/app.env" "$APP_DIR/media" "$APP_DIR/logs" "$APP_DIR/node_modules" ${quote(posix(path.join(f.directory, 'storage/apps/sibling')))} ${quote(posix(path.join(f.directory, 'storage')))})\n` +
    `[ "$before" = "$after" ]\n` +
    `runuser -u www-data -- sh -c 'for item in .env app.env media/keep logs/keep node_modules/keep; do printf runtime >> "$1/$item" || exit 1; done' _ "$APP_DIR"\n` +
    `[ "$(stat -c %u ${quote(posix(path.dirname(f.app)))})" = 0 ]\n` +
    `[ "$(stat -c %u "$APP_DIR/src/deep")" = 0 ]\n` +
    `[ "$(cat "$APP_DIR/src/deep/app.js")" = published ]\n`;
  const result = bash(script);
  assert.equal(result.status, 0, result.stderr);
});
