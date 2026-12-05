'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const scripts = path.join(__dirname, '../scripts/mi6-backup');
const source = fs.readFileSync(path.join(scripts, 'gaeru-full-restore.sh'), 'utf8').replace(/\r\n/g, '\n');
const producer = fs.readFileSync(path.join(scripts, 'gaeru-media-backup.sh'), 'utf8').replace(/\r\n/g, '\n');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const bashAvailable = spawnSync(bash, ['--version'], { windowsHide: true }).status === 0;
const python = ['python3', 'python'].map(command => {
  const result = spawnSync(command, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}).find(Boolean);
const available = { skip: !bashAvailable || !python ? 'Bash and Python 3 are required for private restore fixtures' : false };
const asBash = value => value.replace(/\\/g, '/').replace(/^([a-z]):/i, (_all, drive) => `/${drive.toLowerCase()}`);
const current = 'userdata/storage/apps/gaeru/current';
const normal = [{ name: 'userdata/storage/apps/gaeru/src/app.js', data: 'synthetic application' }];

function actualFunction(name) {
  const body = source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  assert.ok(body, `Missing actual source function ${name}`);
  return body;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-media-safety-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + 'gaeru-media-safety-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function run(body, extraEnv = {}) {
    const script = path.join(root, `run-${fs.readdirSync(root).length}.sh`);
    fs.writeFileSync(script, `set -euo pipefail\ncd "$FIXTURE_ROOT"\npython3() { "$FIXTURE_PYTHON" "$@"; }\ndie() { printf '%s\\n' "$*" >&2; exit 1; }\n${body}\n`);
    return spawnSync(bash, ['--noprofile', '--norc', asBash(script)], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
      env: { ...process.env, FIXTURE_ROOT: asBash(root), FIXTURE_PYTHON: asBash(python), ...extraEnv }
    });
  }
  function archive(entries) {
    const filename = path.join(root, `input-${fs.readdirSync(root).length}.tar.gz`);
    const result = spawnSync(python, ['-c', `
import io,json,sys,tarfile
with tarfile.open(sys.argv[1], 'w:gz') as archive:
    for entry in json.loads(sys.argv[2]):
        member = tarfile.TarInfo(entry['name'])
        member.mode = entry.get('mode', 0o644)
        kind = entry.get('type', 'file')
        member.type = {'file':tarfile.REGTYPE,'dir':tarfile.DIRTYPE,'symlink':tarfile.SYMTYPE,'hardlink':tarfile.LNKTYPE,'fifo':tarfile.FIFOTYPE,'char':tarfile.CHRTYPE}[kind]
        member.linkname = entry.get('target', '')
        member.pax_headers = entry.get('pax', {})
        data = entry.get('data', '').encode()
        member.size = len(data) if kind == 'file' else 0
        archive.addfile(member, io.BytesIO(data) if kind == 'file' else None)
`, filename, JSON.stringify(entries)], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    return path.basename(filename);
  }
  return { root, run, archive };
}

test('legacy deployment current link is dropped while normal code is validated and restored', available, t => {
  const f = fixture(t), input = f.archive([...normal, { name: `./${current}`, type: 'symlink', target: '/never-follow-this-target' }]);
  const result = f.run(`${actualFunction('prepare_media_archive')}
prepare_media_archive '${input}' safe.tar.gz
mkdir extracted
tar -xzf safe.tar.gz -C extracted
python3 - safe.tar.gz <<'PY'
import sys,tarfile
with tarfile.open(sys.argv[1]) as archive:
    assert all(not member.issym() and not member.islnk() for member in archive)
    assert 'userdata/storage/apps/gaeru/current' not in archive.getnames()
PY`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(f.root, 'extracted', normal[0].name), 'utf8'), 'synthetic application');
  assert.equal(fs.existsSync(path.join(f.root, 'extracted', current)), false);
});

for (const [label, entry] of [
  ['another symlink', { name: 'userdata/storage/apps/gaeru/link', type: 'symlink', target: '/outside' }],
  ['hardlink', { name: 'userdata/storage/apps/gaeru/hard', type: 'hardlink', target: normal[0].name }],
  ['FIFO', { name: 'userdata/storage/apps/gaeru/pipe', type: 'fifo' }],
  ['character device', { name: 'userdata/storage/apps/gaeru/device', type: 'char' }],
  ['parent traversal', { name: '../escaped.txt', data: 'bad' }],
  ['absolute path', { name: '/escaped.txt', data: 'bad' }],
  ['backslash path', { name: 'userdata\\escaped.txt', data: 'bad' }],
  ['current descendant', { name: `${current}/src/app.js`, data: 'bad' }],
  ['current as ordinary file', { name: current, data: 'bad' }]
]) {
  test(`archive rejects ${label} before any extraction`, available, t => {
    const f = fixture(t), input = f.archive([...normal, entry]);
    const result = f.run(`${actualFunction('prepare_media_archive')}
prepare_media_archive '${input}' safe.tar.gz
mkdir extracted
tar -xzf safe.tar.gz -C extracted`);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /Unsafe|Invalid runtime current/);
    assert.equal(fs.existsSync(path.join(f.root, 'safe.tar.gz')), false);
    assert.equal(fs.existsSync(path.join(f.root, 'extracted')), false);
    assert.equal(fs.existsSync(path.join(f.root, 'escaped.txt')), false);
  });
}

test('duplicate legacy current entries fail before extraction', available, t => {
  const f = fixture(t), entry = { name: current, type: 'symlink', target: 'release' };
  const input = f.archive([...normal, entry, { ...entry, name: `./${current}` }]);
  const result = f.run(`${actualFunction('prepare_media_archive')}
prepare_media_archive '${input}' safe.tar.gz`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Duplicate archive path/);
  assert.equal(fs.existsSync(path.join(f.root, 'safe.tar.gz')), false);
});

for (const forbidden of [`${current}/evil`, 'userdata/storage/apps/gaeru/node_modules/evil']) {
  test(`conflicting PAX sparse name cannot conceal ${forbidden}`, available, t => {
    const f = fixture(t), input = f.archive([{ name: 'header-safe', data: 'data', pax: {
      'GNU.sparse.name': forbidden, path: 'userdata/safe',
      'GNU.sparse.numblocks': '1', 'GNU.sparse.map': '0,4', 'GNU.sparse.size': '4'
    } }]);
    const result = f.run(`${actualFunction('prepare_media_archive')}
prepare_media_archive '${input}' safe.tar.gz`);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /Sparse archive members/);
    assert.equal(fs.existsSync(path.join(f.root, 'safe.tar.gz')), false);
  });
}

test('harmless long PAX filename round-trips through Python validation and actual tar extraction', available, t => {
  const f = fixture(t), name = `userdata/storage/apps/gaeru/media/${'a'.repeat(110)}.txt`;
  const input = f.archive([{ name, data: 'long PAX fixture', mode: 0o7777, pax: { comment: 'discard this extra metadata' } }]);
  const result = f.run(`${actualFunction('prepare_media_archive')}
prepare_media_archive '${input}' safe.tar.gz
mkdir extracted
tar -xzf safe.tar.gz -C extracted
python3 - safe.tar.gz <<'PY'
import sys,tarfile
with tarfile.open(sys.argv[1]) as archive:
    members = archive.getmembers()
    assert len(members) == 1
    assert members[0].isfile() and members[0].mode == 0o777
    assert 'comment' not in members[0].pax_headers
    assert not any(key.startswith('GNU.sparse.') for key in members[0].pax_headers)
PY`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(f.root, 'extracted', name), 'utf8'), 'long PAX fixture');
});

test('the actual producer tar command excludes current and preserves ordinary application files', available, t => {
  const f = fixture(t);
  const command = producer.match(/^tar --exclude='node_modules'[\s\S]*?"\$\{EXISTING_CFGS\[@\]\}"/m)?.[0];
  assert.ok(command, 'Actual producer tar command not found');
  const app = path.join(f.root, 'userdata/storage/apps/gaeru');
  fs.mkdirSync(path.join(app, 'media'), { recursive: true });
  fs.writeFileSync(path.join(app, 'current'), 'deployment metadata must be omitted');
  fs.writeFileSync(path.join(app, 'package.json'), '{}');
  fs.writeFileSync(path.join(app, 'media/current'), 'ordinary filename');
  const result = f.run(`EXISTING_CFGS=()
${command.replace('-C / userdata/', '-C "$FIXTURE_ROOT" userdata/')} > producer.tar.gz
python3 - producer.tar.gz <<'PY'
import sys,tarfile
with tarfile.open(sys.argv[1]) as archive:
    names = archive.getnames()
    assert 'userdata/storage/apps/gaeru/current' not in names
    assert 'userdata/storage/apps/gaeru/package.json' in names
    assert 'userdata/storage/apps/gaeru/media/current' in names
PY`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

function dependencyPrelude() {
  return `${actualFunction('rollback_media_dependencies')}
${actualFunction('finish_restore')}
${actualFunction('install_media_dependencies')}
RESTORE_MODE=media-code
MEDIA_MUTATION_STARTED=1
RESTART_ON_EXIT=1
NM_SWAP_PENDING=0
NM_HAD_OLD=0
NM_ACTIVE=''
NM_RECOVERY=''
cleanup_temp_files() { printf 'cleanup\\n' >> service.log; }
cleanup_deploy_lock() { printf 'unlock\\n' >> service.log; }
stop_gaeru_app() { printf 'stop\\n' >> service.log; }
initctl() { printf 'initctl %s\\n' "$*" >> service.log; return 1; }
trap finish_restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p app/node_modules stage/node_modules
printf 'old dependencies' > app/node_modules/identity
printf 'new dependencies' > stage/node_modules/identity
mv_count=0
mv() {
  mv_count=$((mv_count + 1))
  if [ "$SCENARIO" = second-failure ] && [ "$mv_count" -eq 2 ]; then return 71; fi
  if [ "$SCENARIO" = rollback-failure ] && [ "$mv_count" -ge 2 ]; then return 72; fi
  command mv "$@"
  if [ "$SCENARIO" = term-after-old ] && [ "$mv_count" -eq 1 ]; then kill -TERM "$$"; fi
}
install_media_dependencies stage app/node_modules`;
}

for (const scenario of ['second-failure', 'rollback-failure', 'term-after-old']) {
  test(`dependency ${scenario} runs EXIT recovery and never restarts the service`, available, t => {
    const f = fixture(t), result = f.run(dependencyPrelude(), { SCENARIO: scenario });
    assert.equal(result.status, scenario === 'term-after-old' ? 143 : scenario === 'second-failure' ? 71 : 72, result.stdout + result.stderr);
    const app = path.join(f.root, 'app');
    const recovery = fs.readdirSync(app).filter(name => name.startsWith('.gaeru-deps-recovery.'));
    assert.equal(recovery.length, 1);
    if (scenario === 'rollback-failure') {
      assert.equal(fs.existsSync(path.join(app, 'node_modules')), false);
      assert.equal(fs.readFileSync(path.join(app, recovery[0], 'previous/identity'), 'utf8'), 'old dependencies');
      assert.match(result.stderr, /Dependency recovery failed/);
    } else {
      assert.equal(fs.readFileSync(path.join(app, 'node_modules/identity'), 'utf8'), 'old dependencies');
    }
    const services = fs.readFileSync(path.join(f.root, 'service.log'), 'utf8');
    assert.match(services, /stop/);
    assert.doesNotMatch(services, /initctl start/);
    assert.match(services, /cleanup[\s\S]*unlock/);
  });
}

test('successful dependency swap keeps the old tree until explicitly committed', available, t => {
  const f = fixture(t), result = f.run(`${dependencyPrelude()}
[ "$NM_SWAP_PENDING" -eq 1 ]
[ "$(cat "$NM_ACTIVE/identity")" = 'new dependencies' ]
[ "$(cat "$NM_RECOVERY/previous/identity")" = 'old dependencies' ]
printf 'retained before commit' > retention-proof
NM_SWAP_PENDING=0
RESTART_ON_EXIT=0`, { SCENARIO: 'success' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(f.root, 'retention-proof'), 'utf8'), 'retained before commit');
  const app = path.join(f.root, 'app'), recovery = fs.readdirSync(app).find(name => name.startsWith('.gaeru-deps-recovery.'));
  assert.equal(fs.readFileSync(path.join(app, recovery, 'previous/identity'), 'utf8'), 'old dependencies');
});

test('failure after a successful swap restores old dependencies and leaves the app stopped', available, t => {
  const f = fixture(t), result = f.run(`${dependencyPrelude()}
[ "$(cat "$NM_ACTIVE/identity")" = 'new dependencies' ]
exit 73`, { SCENARIO: 'success' });
  assert.equal(result.status, 73, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(f.root, 'app/node_modules/identity'), 'utf8'), 'old dependencies');
  const services = fs.readFileSync(path.join(f.root, 'service.log'), 'utf8');
  assert.match(services, /stop/);
  assert.doesNotMatch(services, /initctl start/);
  assert.match(result.stderr, /node-app remains stopped/);
});

for (const scenario of ['success', 'config-failure', 'start-failure', 'readiness-failure']) {
  test(`private media/code workflow ${scenario} retains complete previous release through config and service validation`, { skip: process.platform !== 'linux' ? 'Atomic directory exchange requires Linux' : available.skip }, t => {
    const f = fixture(t), app = path.join(f.root, 'userdata/storage/apps/gaeru');
    fs.mkdirSync(path.join(app, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(app, 'node_modules/identity'), 'old dependencies');
    fs.mkdirSync(path.join(app, 'src'));
    fs.writeFileSync(path.join(app, 'src/app.js'), 'live newer application');
    fs.mkdirSync(path.join(f.root, 'bin'));
    fs.writeFileSync(path.join(f.root, 'bin/chroot'), `#!/bin/bash
set -euo pipefail
shopt -s nullglob
if [[ "$*" == *'npm ci'* ]]; then
  stages=("$FIXTURE_ROOT/userdata/storage/apps"/.gaeru-npm-stage.*)
  [ "\${#stages[@]}" -eq 1 ]
  mkdir -p "\${stages[0]}/node_modules/express" "\${stages[0]}/node_modules/pg"
  printf 'new dependencies' > "\${stages[0]}/node_modules/identity"
elif [[ "$*" == *"require('./src/config')"* ]]; then
  previous=("$FIXTURE_ROOT/userdata/storage/apps"/.gaeru-source-stage.*/node_modules/identity)
  [ "\${#previous[@]}" -eq 1 ]
  [ "$(cat "\${previous[0]}")" = 'old dependencies' ]
  printf 'old retained at config\\n' >> "$FIXTURE_ROOT/proof.log"
  [ "$SCENARIO" != config-failure ] || exit 75
else
  printf 'Unexpected private chroot invocation\\n' >&2; exit 90
fi
`, { mode: 0o700 });
    const tracked = [
      ...normal,
      { name: 'userdata/storage/apps/gaeru/package.json', data: '{"name":"synthetic"}' },
      { name: 'userdata/storage/apps/gaeru/package-lock.json', data: '{"lockfileVersion":3}' },
      { name: 'userdata/storage/apps/gaeru/.gitignore', data: 'node_modules/\nlogs/\n.env\napp.env\nmedia/\n' }
    ];
    const backupSource = path.join(f.root, 'backup-source');
    fs.mkdirSync(backupSource);
    for (const item of tracked) {
      const name = path.join(backupSource, item.name.slice('userdata/storage/apps/gaeru/'.length));
      fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, item.data);
    }
    for (const args of [['init', '-q', '--initial-branch=gaeru'], ['config', 'user.name', 'Synthetic fixture'], ['config', 'user.email', 'fixture@example.invalid'], ['add', '.'], ['commit', '-qm', 'synthetic recovery']]) {
      const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', backupSource, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    const helper = path.join(scripts, 'gaeru-source-recovery.sh');
    const metadata = path.join(f.root, 'source-v1.json');
    const created = spawnSync(bash, [helper, 'manifest', backupSource, metadata], { encoding: 'utf8' });
    assert.equal(created.status, 0, created.stderr);
    const input = f.archive([
      ...tracked,
      { name: 'gaeru-recovery/source-v1.json', data: fs.readFileSync(metadata, 'utf8') },
      { name: current, type: 'symlink', target: '/not-followed' }
    ]);
    // Signature authentication is covered with real keys in restore-signature;
    // this workflow fixture isolates source switching and service rollback.
    fs.writeFileSync(path.join(f.root, input + '.sig'), 'synthetic signature boundary');
    // Privileged boundaries are replaced explicitly; no original host path is run.
    const workflow = actualFunction('restore_media_code')
      .replace(/(^|[\s"'=])\/userdata\/storage/gm, '$1$FIXTURE_ROOT/userdata/storage')
      .replace('/usr/local/sbin/ubuntu-mount.sh', 'mount_fixture')
      .replaceAll('"$config_archive" /', '"$config_archive" "$FIXTURE_ROOT"');
    assert.doesNotMatch(workflow, /-C \/ |\/usr\/local\/sbin\/ubuntu-mount\.sh|"\/var\/tmp"/);
    const result = f.run(`${actualFunction('prepare_media_archive')}
${actualFunction('rollback_media_dependencies')}
${actualFunction('rollback_media_source')}
${actualFunction('finish_restore')}
${actualFunction('install_media_dependencies')}
${actualFunction('start_gaeru_app')}
${workflow}
RESTORE_MODE=restore
MEDIA_MUTATION_STARTED=0
RESTART_ON_EXIT=0
NM_SWAP_PENDING=0
NM_HAD_OLD=0
NM_ACTIVE=''
NM_RECOVERY=''
SOURCE_RECOVERY_HELPER='${helper}'
SOURCE_STAGE=''
SOURCE_STAGE_ID=''
SOURCE_ACTIVE=''
SOURCE_SWAP_PENDING=0
MEDIA_DIR=./userdata/storage/gaeru-media-backups
GAERU_TMP_CLEANUP_DIRS=()
GAERU_TMP_CLEANUP_FILES=()
export PATH="$FIXTURE_ROOT/bin:$PATH"
mkdir -p "$MEDIA_DIR" temporary
say() { :; }
mount_fixture() { :; }
assert_restore_source_parent() { :; } # Ownership boundary has separate DAC tests.
chown() { :; }
resolve_chroot() { printf 'private-not-a-real-chroot'; }
prepare_restore_input() { printf '%s' "$1"; }
create_media_tmp_dir() { mktemp -d ./temporary/.gaeru-restore-media.XXXXXX; }
curl() {
  case "\${*: -1}" in
    */readyz)
      if [ "$SCENARIO" = readiness-failure ]; then
        printf '{"isReady":false,"db":"ok"}'
      else
        printf '{"isReady":true,"db":"ok"}'
      fi
      ;;
    */api/health) printf '{"status":"ok"}' ;;
    *) return 92 ;;
  esac
}
acquire_deploy_lock() { printf 'lock\\n' >> service.log; }
cleanup_temp_files() { printf 'cleanup\\n' >> service.log; }
cleanup_deploy_lock() { printf 'unlock\\n' >> service.log; }
stop_gaeru_app() { printf 'stop\\n' >> service.log; }
initctl() {
  if [ "$1" = status ]; then printf 'node-app start/running\\n'; return 0; fi
  [ "$1" = start ] || return 91
  shopt -s nullglob
  previous=(./userdata/storage/apps/.gaeru-source-stage.*/node_modules/identity)
  [ "\${#previous[@]}" -eq 1 ]
  [ "$(cat "\${previous[0]}")" = 'old dependencies' ]
  printf 'old retained at start\\n' >> proof.log
  printf 'start attempt\\n' >> service.log
  [ "$SCENARIO" != start-failure ] || return 74
}
trap finish_restore EXIT
trap 'exit 143' TERM
GAERU_RESTORE_READY_TIMEOUT=2 restore_media_code '${input}'`, { SCENARIO: scenario });
    const exitCode = {success:0,'config-failure':75,'start-failure':74,'readiness-failure':1}[scenario];
    assert.equal(result.status, exitCode, result.stdout + result.stderr);
    const proof = fs.readFileSync(path.join(f.root, 'proof.log'), 'utf8');
    assert.match(proof, /old retained at config/);
    const services = fs.readFileSync(path.join(f.root, 'service.log'), 'utf8');
    if (scenario === 'success') {
      assert.match(proof, /old retained at config[\s\S]*old retained at start/);
      assert.equal(fs.readFileSync(path.join(app, 'node_modules/identity'), 'utf8'), 'new dependencies');
      assert.equal(fs.readdirSync(path.dirname(app)).some(name => name.startsWith('.gaeru-source-stage.')), false);
    } else {
      assert.equal(fs.readFileSync(path.join(app, 'node_modules/identity'), 'utf8'), 'old dependencies');
      assert.match(result.stderr, /node-app remains stopped/);
      if (scenario === 'config-failure') assert.doesNotMatch(services, /start attempt/);
      else assert.match(services, /start attempt[\s\S]*stop/);
      if (scenario === 'readiness-failure') assert.match(result.stderr, /did not pass readiness and API health probes/);
    }
    assert.equal(fs.readFileSync(path.join(app, 'src/app.js'), 'utf8'), scenario === 'success' ? 'synthetic application' : 'live newer application');
  });
}
