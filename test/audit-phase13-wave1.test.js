'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('Phase 13 Wave 1 [P03-001/P11-001/P03-059]: sync-to-mi6.ps1 uses immutable root-owned releases, StrictHostKeyChecking, --ignore-scripts & auto-rollback; rollback-mi6.ps1 present', () => {
  const syncSrc = fs.readFileSync(path.join(ROOT, 'scripts/sync-to-mi6.ps1'), 'utf8');
  const lifecycleSrc = fs.readFileSync(path.join(ROOT, 'scripts/mi6-release-lifecycle.sh'), 'utf8');
  assert.match(syncSrc, /RELEASES_ROOT="\/storage\/releases"/);
  assert.match(syncSrc, /gaeru_secure_tree "\$STAGE_DIR"/);
  assert.match(syncSrc, /tar -tvzf "\$CODE_TAR" \| grep -qE '\^\[lhbcps\]/);
  assert.match(lifecycleSrc, /npm ci --omit=dev --ignore-scripts/);
  assert.match(lifecycleSrc, /trap gaeru_release_exit EXIT/);
  assert.match(lifecycleSrc, /if gaeru_restore_transaction; then/);
  assert.match(syncSrc, /Replace\("__LIFECYCLE_HELPERS__", \$lifecycle\)/);
  assert.match(syncSrc, /StrictHostKeyChecking=\$StrictHostKeyChecking/);
  assert.doesNotMatch(syncSrc, /\[string\]\$Mi6Host\s*=\s*"root@192\.168\.31\.59"/);

  const rollbackSrc = fs.readFileSync(path.join(ROOT, 'scripts/rollback-mi6.ps1'), 'utf8');
  assert.match(rollbackSrc, /RELEASES_ROOT="\/storage\/releases"/);
  assert.match(rollbackSrc, /RELEASE_DIR="\$RELEASES_ROOT\/\$TARGET_SHA"/);
  assert.match(rollbackSrc, /StrictHostKeyChecking=\$StrictHostKeyChecking/);
  assert.match(lifecycleSrc, /\/readyz/);

  const standaloneSrc = fs.readFileSync(path.join(ROOT, 'scripts/test-mi6-standalone.js'), 'utf8');
  assert.match(standaloneSrc, /GAERU_ALLOW_LIVE_MI6_TEST !== '1'/);
  assert.match(standaloneSrc, /StrictHostKeyChecking=yes/);
});

test('Phase 13 Wave 1 [P03-002/P03-018]: backup scripts stream encrypted dumps without plaintext flash files, check tar symlinks & verify detached signatures', () => {
  const pgSh = fs.readFileSync(path.join(ROOT, 'scripts/mi6-backup/gaeru-pg-backup.sh'), 'utf8');
  assert.equal(pgSh.includes('\r'), false);
  assert.match(pgSh, /gaeru_gpg_encrypt_stream "\$OUT_GPG"/);
  assert.match(pgSh, /gaeru_gpg_encrypt_stream "\$SQL_GPG"/);
  assert.doesNotMatch(pgSh, />\s*"\$TMP_RAW"/);

  const restoreSh = fs.readFileSync(path.join(ROOT, 'scripts/mi6-backup/gaeru-full-restore.sh'), 'utf8');
  assert.equal(restoreSh.includes('\r'), false);
  assert.match(restoreSh, /verify_backup_signature/);
  assert.match(restoreSh, /prepare_media_archive "\$archive" "\$safe_archive"/);
  assert.match(restoreSh, /if not \(member\.isfile\(\) or member\.isdir\(\)\):/);
  assert.match(restoreSh, /safe\.pax_headers = \{\}/);

  const gdSh = fs.readFileSync(path.join(ROOT, 'scripts/mi6-backup/gaeru-gdrive-sync.sh'), 'utf8');
  assert.equal(gdSh.includes('\r'), false);
  assert.match(gdSh, /^umask 077$/m);
  assert.match(gdSh, /mktemp "\$\{STATUS_FILE\}\.tmp\.XXXXXX"/);
});

test('Phase 13 Wave 1 [P03-003/P03-005/P03-014..016/P03-058/P01-002]: Mi 6 Admin Console, PTY helper & Upstart units hardened', () => {
  const adminSrc = fs.readFileSync(path.join(ROOT, 'infra/mi6/admin/server.js'), 'utf8');
  assert.match(adminSrc, /assertRegularNonSymlink/);
  assert.match(adminSrc, /runuser', '-u', 'www-data'/);
  assert.match(adminSrc, /'--ignore-scripts'/);
  assert.match(adminSrc, /hmac\.compare_digest/);
  assert.match(adminSrc, /scryptSync/);
  assert.match(adminSrc, /\^\[0-9a-f\]\{32,\}:\[0-9a-f\]\{64,\}\$/);
  assert.match(adminSrc, /O_EXCL/);
  assert.match(adminSrc, /server\.requestTimeout = 600000/);
  assert.match(adminSrc, /run\('initctl', args/);
  assert.doesNotMatch(adminSrc, /sh\(`initctl status/);

  const adminPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'infra/mi6/admin/package.json'), 'utf8'));
  for (const v of Object.values(adminPkg.dependencies)) {
    assert.doesNotMatch(v, /^[\^~]/, `Unpinned dependency version: ${v}`);
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'infra/mi6/admin/package-lock.json')), true);

  const ptySrc = fs.readFileSync(path.join(ROOT, 'scripts/pty_helper.py'), 'utf8');
  assert.match(ptySrc, /exec chroot \/storage\/ubuntu/);
  assert.doesNotMatch(ptySrc, /Đã trở lại Host OS/);
  assert.match(ptySrc, /MAX_FRAME_BYTES = 65536/);

  const dashConf = fs.readFileSync(path.join(ROOT, 'scripts/server-dashboard.conf'), 'utf8');
  assert.match(dashConf, /ulimit -n 65535/);
  assert.match(dashConf, /oom_score_adj/);

  assert.equal(fs.existsSync(path.join(ROOT, 'infra/mi6/init/node-apps.conf')), true);
  assert.match(fs.readFileSync(path.join(ROOT, 'infra/mi6/init/gaeru-gpu-ai.conf'), 'utf8'), /started postgresql-chroot/);
  assert.match(fs.readFileSync(path.join(ROOT, 'infra/mi6/init/gaeru-health.conf'), 'utf8'), /started postgresql-chroot/);
});

test('Phase 13 Wave 1 [P03-004/P03-017]: OpenCL ICD safe pointer lookup/NULL guards & GPU AI atomic CAS + NaN clamp', () => {
  const icdSrc = fs.readFileSync(path.join(ROOT, 'infra/mi6/gpu-ai/hybris_opencl_icd.c'), 'utf8');
  assert.match(icdSrc, /hy_lookup_locked/);
  assert.match(icdSrc, /obj->magic = 0;/);
  assert.match(icdSrc, /REQUIRE_REAL_INT/);
  assert.match(icdSrc, /REQUIRE_REAL_PTR/);

  const cppSrc = fs.readFileSync(path.join(ROOT, 'infra/mi6/gpu-ai/gaeru-gpu-ai.cpp'), 'utf8');
  assert.match(cppSrc, /std::isfinite\(raw_v\)/);
  assert.match(cppSrc, /compare_exchange_weak/);
});
