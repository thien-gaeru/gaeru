'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const { inspectTarGz } = require('../scripts/tar-archive-guard.cjs');
const { observeDatabaseIdentity } = require('../src/schema-contract');
const { createReadinessMiddleware, resetReadinessForTesting, setReady } = require('../src/lib/readiness-gate');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts');
const FAILOVER_PS1 = path.join(SCRIPTS_DIR, 'failover-restore-to-pc.ps1');
const DB_BACKUP_PS1 = path.join(SCRIPTS_DIR, 'database-backup.ps1');
const PULL_PS1 = path.join(SCRIPTS_DIR, 'pull-mi6-backups.ps1');
const TAR_GUARD = path.join(SCRIPTS_DIR, 'tar-archive-guard.cjs');

function writeOctal(buf, offset, length, value) {
  const oct = value.toString(8).padStart(length - 1, '0');
  buf.write(oct, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function makeTarHeader({
  name,
  typeflag = '0',
  size = 0,
  linkname = '',
  prefix = '',
  corruptChecksum = false
}) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  writeOctal(header, 100, 8, typeflag === '5' ? 0o755 : 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  if (linkname) {
    header.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname)), 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix)), 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  if (corruptChecksum) sum += 1;
  const chk = sum.toString(8).padStart(6, '0');
  header.write(chk, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function makePaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (true) {
    const candidate = `${len}${body}`;
    const byteLen = Buffer.byteLength(candidate);
    if (byteLen === len) return Buffer.from(candidate, 'utf8');
    len = byteLen;
  }
}

function padBlock(buf) {
  const rem = buf.length % 512;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function buildTarGz(filePath, entries, { truncateEof = false } = {}) {
  const chunks = [];
  for (const item of entries) {
    if (item.pax) {
      const paxPayload = Buffer.concat(Object.entries(item.pax).map(([k, v]) => makePaxRecord(k, v)));
      chunks.push(makeTarHeader({ name: 'PaxHeaders/entry', typeflag: 'x', size: paxPayload.length }));
      chunks.push(padBlock(paxPayload));
    }
    if (item.gnuLongName) {
      const longBuf = Buffer.from(`${item.gnuLongName}\0`, 'utf8');
      chunks.push(makeTarHeader({ name: '././@LongLink', typeflag: 'L', size: longBuf.length }));
      chunks.push(padBlock(longBuf));
    }
    const payload = item.content !== undefined
      ? (Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content, 'utf8'))
      : Buffer.alloc(0);
    chunks.push(makeTarHeader({
      name: item.name,
      typeflag: item.typeflag || '0',
      size: payload.length,
      linkname: item.linkname || '',
      prefix: item.prefix || '',
      corruptChecksum: Boolean(item.corruptChecksum)
    }));
    if (payload.length > 0) chunks.push(padBlock(payload));
  }
  if (!truncateEof) {
    chunks.push(Buffer.alloc(1024, 0));
  }
  fs.writeFileSync(filePath, zlib.gzipSync(Buffer.concat(chunks)));
}

test('tar-archive-guard reports manifest states (valid, missing, invalid) and validates Mi 6 archives', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-tar-ok-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const commitSha = '50b663e7cacdb3a689a5b053eead57c705488a7b';
  const longMediaPath = `userdata/storage/apps/gaeru/media/products/${'long-segment-'.repeat(10)}img.webp`;
  const archivePath = path.join(tmpDir, 'valid.tar.gz');
  buildTarGz(archivePath, [
    { name: 'userdata/storage/apps/gaeru/media/', typeflag: '5' },
    { name: 'userdata/storage/apps/gaeru/media/products/hero.webp', content: 'RIFF-fake-webp' },
    { name: 'userdata/storage/apps/gaeru/media/pax-placeholder', pax: { path: longMediaPath }, content: 'pax-img' },
    { name: 'userdata/storage/apps/gaeru/media/gnu-placeholder', gnuLongName: `userdata/storage/apps/gaeru/media/chat/${'gnu-'.repeat(30)}file.png`, content: 'gnu-img' },
    { name: 'userdata/storage/apps/gaeru/public/uploads/.gitkeep', content: '' },
    { name: 'userdata/storage/apps/gaeru/current', typeflag: '2', linkname: '/userdata/storage/apps/gaeru/releases/old' },
    { name: 'gaeru-recovery/source-v1.json', content: JSON.stringify({ version: 1, commit: commitSha }) }
  ]);

  const res = await inspectTarGz(archivePath);
  assert.equal(res.hasMedia, true);
  assert.equal(res.mediaFileCount, 3);
  assert.equal(res.hasPublicUploadsFiles, false);
  assert.equal(res.sourceCommit, commitSha);
  assert.equal(res.sourceManifestState, 'valid');
  assert.deepEqual(res.skippedLegacyEntries, ['userdata/storage/apps/gaeru/current']);
  assert.equal(res.entries.includes('userdata/storage/apps/gaeru/current'), false);
  assert.equal(res.entries.includes(longMediaPath), true);

  const cli = spawnSync(process.execPath, [TAR_GUARD, archivePath, '--summary-json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, 0, cli.stderr);
  const summary = JSON.parse(cli.stdout);
  assert.equal(summary.entryCount, res.entryCount);
  assert.equal(summary.mediaFileCount, 3);
  assert.equal(summary.sourceCommit, commitSha);
  assert.equal(summary.sourceManifestState, 'valid');
  assert.equal('entries' in summary, false, '--summary-json must omit huge entries array for PowerShell MaxJsonLength safety');

  // Missing manifest state
  const missingManifestTar = path.join(tmpDir, 'no-manifest.tar.gz');
  buildTarGz(missingManifestTar, [
    { name: 'userdata/storage/apps/gaeru/media/a.jpg', content: 'ok' }
  ]);
  const missingRes = await inspectTarGz(missingManifestTar);
  assert.equal(missingRes.sourceCommit, null);
  assert.equal(missingRes.sourceManifestState, 'missing');

  // Invalid JSON manifest state
  const invalidJsonTar = path.join(tmpDir, 'bad-json.tar.gz');
  buildTarGz(invalidJsonTar, [
    { name: 'userdata/storage/apps/gaeru/media/a.jpg', content: 'ok' },
    { name: 'gaeru-recovery/source-v1.json', content: '{not-valid-json' }
  ]);
  const badJsonRes = await inspectTarGz(invalidJsonTar);
  assert.equal(badJsonRes.sourceCommit, null);
  assert.equal(badJsonRes.sourceManifestState, 'invalid');

  // Invalid non-40-hex commit in manifest
  const badShaTar = path.join(tmpDir, 'bad-sha.tar.gz');
  buildTarGz(badShaTar, [
    { name: 'userdata/storage/apps/gaeru/media/a.jpg', content: 'ok' },
    { name: 'gaeru-recovery/source-v1.json', content: JSON.stringify({ version: 1, commit: 'shortsha' }) }
  ]);
  const badShaRes = await inspectTarGz(badShaTar);
  assert.equal(badShaRes.sourceCommit, null);
  assert.equal(badShaRes.sourceManifestState, 'invalid');
});

test('tar-archive-guard detects non-gitkeep files under public/uploads', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-tar-up-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const archivePath = path.join(tmpDir, 'uploads.tar.gz');
  buildTarGz(archivePath, [
    { name: 'userdata/storage/apps/gaeru/media/a.jpg', content: 'jpg' },
    { name: 'userdata/storage/apps/gaeru/public/uploads/.gitkeep', content: '' },
    { name: 'userdata/storage/apps/gaeru/public/uploads/invoice.pdf', content: '%PDF-1.7' }
  ]);

  const res = await inspectTarGz(archivePath);
  assert.equal(res.hasPublicUploadsFiles, true);
});

test('tar-archive-guard rejects symlinks, hardlinks, devices, FIFOs, sparse members, traversal, Windows paths, duplicates, and corrupt streams', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-tar-bad-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const badCases = [
    { label: 'media symlink', entries: [{ name: 'userdata/storage/apps/gaeru/media/evil', typeflag: '2', linkname: '/etc/passwd' }], match: /Symlink entry is forbidden/i },
    { label: 'hardlink', entries: [{ name: 'userdata/storage/apps/gaeru/media/hl', typeflag: '1', linkname: 'userdata/storage/apps/gaeru/media/a.jpg' }], match: /Hardlink entry is forbidden/i },
    { label: 'FIFO node', entries: [{ name: 'userdata/storage/apps/gaeru/media/pipe', typeflag: '6' }], match: /Unsupported tar entry type/i },
    { label: 'char device', entries: [{ name: 'userdata/storage/apps/gaeru/media/dev', typeflag: '3' }], match: /Unsupported tar entry type/i },
    { label: 'GNU sparse typeflag', entries: [{ name: 'userdata/storage/apps/gaeru/media/sp', typeflag: 'S' }], match: /Sparse tar member is forbidden/i },
    { label: 'PAX GNU.sparse header', entries: [{ name: 'userdata/storage/apps/gaeru/media/sp', pax: { 'GNU.sparse.major': '1' }, content: 'x' }], match: /Sparse tar member is forbidden/i },
    { label: 'dot-dot traversal', entries: [{ name: 'userdata/storage/apps/gaeru/media/../../evil.txt', content: 'x' }], match: /Unsafe path entry/i },
    { label: 'leading slash', entries: [{ name: '/etc/shadow', content: 'x' }], match: /Absolute path entry/i },
    { label: 'backslash path', entries: [{ name: 'userdata\\storage\\evil.txt', content: 'x' }], match: /Backslash path entry/i },
    { label: 'drive letter path', entries: [{ name: 'C:evil.txt', content: 'x' }], match: /Drive-prefixed path entry/i },
    { label: 'control char in name', entries: [{ name: 'userdata/storage/apps/gaeru/media/bad\x07.jpg', content: 'x' }], match: /Control character/i },
    { label: 'NTFS ADS colon in media', entries: [{ name: 'userdata/storage/apps/gaeru/media/a.jpg:stream', content: 'x' }], match: /Unsafe colon character/i },
    { label: 'duplicate file', entries: [
      { name: 'userdata/storage/apps/gaeru/media/a.jpg', content: '1' },
      { name: 'userdata/storage/apps/gaeru/media/a.jpg', content: '2' }
    ], match: /Duplicate or conflicting path/i },
    { label: 'file then descendant conflict', entries: [
      { name: 'userdata/storage/apps/gaeru/media/a', content: '1' },
      { name: 'userdata/storage/apps/gaeru/media/a/b.jpg', content: '2' }
    ], match: /Conflicting file\/directory ancestor/i },
    { label: 'descendant then file conflict', entries: [
      { name: 'userdata/storage/apps/gaeru/media/a/b.jpg', content: '1' },
      { name: 'userdata/storage/apps/gaeru/media/a', content: '2' }
    ], match: /Conflicting file\/directory ancestor/i },
    { label: 'corrupt checksum', entries: [{ name: 'userdata/storage/apps/gaeru/media/a.jpg', content: '1', corruptChecksum: true }], match: /checksum mismatch/i },
    { label: 'truncated EOF', entries: [{ name: 'userdata/storage/apps/gaeru/media/a.jpg', content: '1' }], opts: { truncateEof: true }, match: /EOF zero blocks/i }
  ];

  for (const [idx, tc] of badCases.entries()) {
    const file = path.join(tmpDir, `bad-${idx}.tar.gz`);
    buildTarGz(file, tc.entries, tc.opts);
    await assert.rejects(() => inspectTarGz(file), tc.match, `Expected rejection for ${tc.label}`);
  }
});

test('DR-PC-SCHEMA-TARGET-01 (Node): observeDatabaseIdentity, strict CLI target check, and direct-loopback boot ID header', async (t) => {
  const mockPool = {
    async query() {
      return { rows: [{ db_name: 'gaeru_store', server_addr: '127.0.0.1', server_port: '5433', db_oid: '16384' }] };
    }
  };
  const ident = await observeDatabaseIdentity(mockPool);
  assert.equal(ident.token, 'gaeru_store|5433|16384');

  // Verify readiness-gate emits X-Gaeru-Boot-Id ONLY on direct loopback, never on proxied requests.
  const prevBootId = process.env.GAERU_CLUSTER_BOOT_ID;
  t.after(() => {
    if (prevBootId === undefined) delete process.env.GAERU_CLUSTER_BOOT_ID;
    else process.env.GAERU_CLUSTER_BOOT_ID = prevBootId;
    resetReadinessForTesting();
  });
  process.env.GAERU_CLUSTER_BOOT_ID = 'dr-test-boot-123';
  resetReadinessForTesting();
  setReady(true);
  const mw = createReadinessMiddleware({ dbProbe: async () => true });

  async function callReadyz(headers = {}, remoteAddress = '127.0.0.1') {
    const outHeaders = {};
    let statusCode = 0;
    let body = null;
    await new Promise((resolve) => {
      mw(
        { path: '/readyz', query: {}, headers, socket: { remoteAddress } },
        {
          setHeader(k, v) { outHeaders[k.toLowerCase()] = v; },
          status(code) { statusCode = code; return this; },
          json(payload) { body = payload; resolve(); }
        },
        () => resolve()
      );
    });
    return { statusCode, body, headers: outHeaders };
  }

  const direct = await callReadyz({}, '127.0.0.1');
  assert.equal(direct.statusCode, 200);
  assert.equal(direct.body.isReady, true);
  assert.equal(direct.headers['x-gaeru-boot-id'], 'dr-test-boot-123');

  const proxied = await callReadyz({ 'cf-ray': 'abc123', 'x-forwarded-for': '203.0.113.5' }, '127.0.0.1');
  assert.equal(proxied.statusCode, 200);
  assert.equal(proxied.headers['x-gaeru-boot-id'], undefined, 'Proxied requests must never expose X-Gaeru-Boot-Id');
});

test('failover-restore-to-pc.ps1 static invariants & recovery-kit wiring', () => {
  const psSrc = fs.readFileSync(FAILOVER_PS1, 'utf8');
  assert.match(psSrc, /function Resolve-GaeruMediaRoot/);
  assert.match(psSrc, /function Assert-DedicatedMediaDirectory/);
  assert.match(psSrc, /function Resolve-FailoverEffectiveConfig/);
  assert.match(psSrc, /function Assert-BackupCommitMatch/);
  assert.match(psSrc, /function Acquire-FailoverMaintenanceLock/);
  assert.match(psSrc, /function Assert-LoopbackPgHost/);
  assert.match(psSrc, /function Stop-GaeruProcessesOrdered/);
  assert.match(psSrc, /function Assert-OpenPgpEnvelope/);
  assert.match(psSrc, /tar-archive-guard\.cjs/);
  assert.match(psSrc, /robocopy \$extractedMedia \$mediaDest \/E \/PURGE \/XJ/);
  assert.doesNotMatch(psSrc, /robocopy \$extractedMedia \(Join-Path \$repoRoot "media"\)/);
  assert.match(psSrc, /src\/schema-contract\.js/);
  assert.match(psSrc, /--strict-env-file --expected-db-identity/);
  assert.match(psSrc, /Set-EnvFileValue -EnvFile \$envPath -Key 'NODE_ENV' -Value 'production'/);
  assert.match(psSrc, /pg_terminate_backend\(pid\)/);
  assert.match(psSrc, /X-Gaeru-Boot-Id/);
  assert.doesNotMatch(psSrc, /C:\\Users\\imdot\\gaeru/);

  const pullSrc = fs.readFileSync(PULL_PS1, 'utf8');
  assert.match(pullSrc, /"tar-archive-guard\.cjs"/);

  const storeApiSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'store-api.js'), 'utf8');
  assert.match(storeApiSrc, /const attemptReviewMessage = "Chưa xác minh được lượt đặt trước\. Vui lòng tải lại trang, tra cứu đơn hoặc liên hệ GAERU trước khi gửi lại\.";/);
});

const windowsOnly = { skip: process.platform !== 'win32' };

function runPowerShellHelper(psBody, envOverrides = {}) {
  const quotedFailover = FAILOVER_PS1.replaceAll("'", "''");
  const quotedDbBackup = DB_BACKUP_PS1.replaceAll("'", "''");
  const quotedScripts = SCRIPTS_DIR.replaceAll("'", "''");
  const driver = `
$ErrorActionPreference = 'Stop'
$scriptRoot = '${quotedScripts}'
. '${quotedDbBackup}'
$src = Get-Content -LiteralPath '${quotedFailover}' -Raw
$startIdx = $src.IndexOf('function Find-GpgTool')
$endIdx = $src.IndexOf('if ($Mode -eq "TestDatabaseRestore")')
if ($startIdx -lt 0 -or $endIdx -le $startIdx) { throw 'Could not slice helper functions from failover-restore-to-pc.ps1' }
Invoke-Expression ($src.Substring($startIdx, $endIdx - $startIdx))
${psBody}
`;
  const env = { ...process.env };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = v;
  }
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', driver], {
    encoding: 'utf8',
    timeout: 25000,
    windowsHide: true,
    env
  });
}

test('DR-PC-MEDIA-PURGE-01 (Windows behavioral): blocks repo parent, drive-relative, UNC, junctions, backup overlap, and non-dedicated dirs', windowsOnly, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-ps-media-'));
  t.after(() => {
    // Remove junctions cleanly before recursive delete
    try {
      for (const rel of ['junction-dest', path.join('tree-with-junction', 'sub-link'), path.join('Work', 'repo', 'public', 'uploads', 'evil-link')]) {
        const p = path.join(tmpDir, rel);
        if (fs.existsSync(p)) spawnSync('cmd.exe', ['/c', 'rmdir', p], { windowsHide: true });
      }
    } catch (_) {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const workParent = path.join(tmpDir, 'Work');
  const fakeRepo = path.join(workParent, 'repo');
  const siblingRepo2 = path.join(workParent, 'repo2');
  const backupRoot = path.join(tmpDir, 'Backups');
  const stagingRoot = path.join(tmpDir, 'Staging');
  const dedicatedMedia = path.join(tmpDir, 'GAERU_Media');
  const nonDedicatedMedia = path.join(tmpDir, 'UserDocs');
  const junctionTarget = path.join(tmpDir, 'OutsideTarget');
  const junctionDest = path.join(tmpDir, 'junction-dest');
  const treeWithJunction = path.join(tmpDir, 'tree-with-junction');
  const uploadsDir = path.join(fakeRepo, 'public', 'uploads');

  for (const d of [fakeRepo, siblingRepo2, backupRoot, stagingRoot, dedicatedMedia, nonDedicatedMedia, junctionTarget, treeWithJunction, uploadsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const validSentinel = 'GAERU_STORAGE_CHECK_V1:6f6a31ff-d16a-42a7-9ca4-99b3c2c4077e\n';
  fs.writeFileSync(path.join(dedicatedMedia, '.gaeru-storage-check'), validSentinel, 'utf8');
  fs.writeFileSync(path.join(siblingRepo2, '.gaeru-storage-check'), validSentinel, 'utf8');
  fs.writeFileSync(path.join(nonDedicatedMedia, 'important-work.docx'), 'user-data', 'utf8');
  fs.writeFileSync(path.join(treeWithJunction, '.gaeru-storage-check'), validSentinel, 'utf8');

  // Create real NTFS junctions in temp dir
  const mk1 = spawnSync('cmd.exe', ['/c', 'mklink', '/J', junctionDest, junctionTarget], { windowsHide: true });
  const mk2 = spawnSync('cmd.exe', ['/c', 'mklink', '/J', path.join(treeWithJunction, 'sub-link'), junctionTarget], { windowsHide: true });
  assert.equal(mk1.status, 0);
  assert.equal(mk2.status, 0);

  const envDedicated = path.join(fakeRepo, '.env');
  fs.writeFileSync(envDedicated, `MEDIA_ROOT="${dedicatedMedia}"\n`, 'utf8');
  const envParent = path.join(tmpDir, 'parent.env');
  fs.writeFileSync(envParent, `MEDIA_ROOT="${workParent}"\n`, 'utf8');
  const envDriveRel = path.join(tmpDir, 'driverel.env');
  fs.writeFileSync(envDriveRel, 'MEDIA_ROOT=C:relative_dir\n', 'utf8');
  const envUnc = path.join(tmpDir, 'unc.env');
  fs.writeFileSync(envUnc, 'MEDIA_ROOT=\\\\server\\share\\media\n', 'utf8');
  const envBackupOverlap = path.join(tmpDir, 'backup-overlap.env');
  fs.writeFileSync(envBackupOverlap, `MEDIA_ROOT="${path.join(backupRoot, 'media')}"\n`, 'utf8');
  const envSibling = path.join(tmpDir, 'sibling.env');
  fs.writeFileSync(envSibling, `MEDIA_ROOT="${siblingRepo2}"\n`, 'utf8');
  const envJunction = path.join(tmpDir, 'junction.env');
  fs.writeFileSync(envJunction, `MEDIA_ROOT="${junctionDest}"\n`, 'utf8');
  const envTreeJunction = path.join(tmpDir, 'tree-junction.env');
  fs.writeFileSync(envTreeJunction, `MEDIA_ROOT="${treeWithJunction}"\n`, 'utf8');

  const q = (p) => p.replaceAll("'", "''");
  const res = runPowerShellHelper(`
# DR-A-02: dedicated external dir with valid sentinel passes
$ok = Resolve-GaeruMediaRoot -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envDedicated)}' -BackupRoot '${q(backupRoot)}' -StagingRoot '${q(stagingRoot)}'
if ($ok -ine '${q(dedicatedMedia)}') { throw "Expected dedicated media, got $ok" }
Assert-DedicatedMediaDirectory -MediaDest $ok -RepoRoot '${q(fakeRepo)}' -AllowEmptyNew

# DR-A-05: sibling repo2 is not confused as repo ancestor and passes with valid sentinel
$sib = Resolve-GaeruMediaRoot -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envSibling)}' -BackupRoot '${q(backupRoot)}' -StagingRoot '${q(stagingRoot)}'
if ($sib -ine '${q(siblingRepo2)}') { throw "Expected sibling repo2, got $sib" }
Assert-DedicatedMediaDirectory -MediaDest $sib -RepoRoot '${q(fakeRepo)}' -AllowEmptyNew

# DR-A-03, DR-A-04, DR-A-06, DR-A-07: all unsafe paths must fail closed
foreach ($badEnv in @('${q(envParent)}', '${q(envDriveRel)}', '${q(envUnc)}', '${q(envBackupOverlap)}', '${q(envJunction)}', '${q(envTreeJunction)}')) {
  $threw = $false
  try { Resolve-GaeruMediaRoot -RepoRoot '${q(fakeRepo)}' -EnvFile $badEnv -BackupRoot '${q(backupRoot)}' -StagingRoot '${q(stagingRoot)}' | Out-Null } catch { $threw = $true }
  if (-not $threw) { throw "Expected Resolve-GaeruMediaRoot to reject $badEnv" }
}

# DR-A-08: non-empty external dir without valid sentinel MUST be refused before /PURGE
$noSentinelThrew = $false
try { Assert-DedicatedMediaDirectory -MediaDest '${q(nonDedicatedMedia)}' -RepoRoot '${q(fakeRepo)}' -AllowEmptyNew } catch { $noSentinelThrew = $true }
if (-not $noSentinelThrew) { throw 'Expected Assert-DedicatedMediaDirectory to reject non-dedicated user dir' }

# DR-A-09: conflict between process env MEDIA_ROOT and .env MUST fail closed
$env:MEDIA_ROOT = '${q(siblingRepo2)}'
$conflictThrew = $false
try { Resolve-GaeruMediaRoot -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envDedicated)}' | Out-Null } catch { $conflictThrew = $true }
$env:MEDIA_ROOT = ''
if (-not $conflictThrew) { throw 'Expected MEDIA_ROOT env conflict to throw' }

# DR-A-20: public/uploads safe when clean, blocked when containing a junction
Assert-SafeUploadsDirectory -UploadsDest '${q(uploadsDir)}' -RepoRoot '${q(fakeRepo)}' -MediaDest '${q(dedicatedMedia)}' -BackupRoot '${q(backupRoot)}'
cmd.exe /c mklink /J '${q(path.join(uploadsDir, 'evil-link'))}' '${q(junctionTarget)}' | Out-Null
$uploadsLinkThrew = $false
try { Assert-SafeUploadsDirectory -UploadsDest '${q(uploadsDir)}' -RepoRoot '${q(fakeRepo)}' -MediaDest '${q(dedicatedMedia)}' -BackupRoot '${q(backupRoot)}' } catch { $uploadsLinkThrew = $true }
if (-not $uploadsLinkThrew) { throw 'Expected Assert-SafeUploadsDirectory to reject junction inside uploads' }

Write-Output 'DR_MEDIA_PURGE_OK'
`, { MEDIA_ROOT: '' });

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /DR_MEDIA_PURGE_OK/);
});

test('DR-PC-SCHEMA-TARGET-01 (Windows behavioral): rejects inherited DATABASE_URL, PG*, PORT, and DOTENV_CONFIG_PATH mismatches without leaking secrets', windowsOnly, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-ps-dbtarget-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeRepo = path.join(tmpDir, 'repo');
  const mediaDir = path.join(tmpDir, 'media_vol');
  fs.mkdirSync(fakeRepo, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });
  const envPath = path.join(fakeRepo, '.env');
  fs.writeFileSync(envPath, [
    'PORT=3000',
    `MEDIA_ROOT="${mediaDir}"`,
    'DATABASE_URL="postgresql://gaeru:TopSecretPass999@127.0.0.1:5433/gaeru_store"',
    ''
  ].join('\n'), 'utf8');

  const q = (p) => p.replaceAll("'", "''");
  const res = runPowerShellHelper(`
# DR-B-01: clean shell succeeds
$cfg = Resolve-FailoverEffectiveConfig -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envPath)}'
if ($cfg.Target.Port -ne '5433' -or $cfg.Target.Database -ne 'gaeru_store') { throw 'Unexpected target summary' }

# DR-B-02/03/04/05: different port, db name, remote host, or alias host must fail closed AND never leak password
foreach ($badUrl in @(
  'postgresql://gaeru:ShellSecret888@127.0.0.1:5439/gaeru_store',
  'postgresql://gaeru:ShellSecret888@127.0.0.1:5433/other_db',
  'postgresql://gaeru:ShellSecret888@192.168.31.59:5433/gaeru_store',
  'postgresql://gaeru:ShellSecret888@localhost:5433/gaeru_store',
  'postgresql://gaeru:ShellSecret888@127.0.0.1:5433/gaeru_store?sslmode=require'
)) {
  $env:DATABASE_URL = $badUrl
  $errMsg = ''
  try { Resolve-FailoverEffectiveConfig -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envPath)}' | Out-Null } catch { $errMsg = $_.Exception.Message }
  $env:DATABASE_URL = $null
  if (-not $errMsg) { throw "Expected conflict failure for URL" }
  if ($errMsg -match 'TopSecretPass999|ShellSecret888') { throw "Secret leaked in error message: $errMsg" }
}

# DR-B-06: conflicting DOTENV_CONFIG_PATH or PGPORT must fail closed
$env:PGPORT = '5499'
$pgThrew = $false
try { Resolve-FailoverEffectiveConfig -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envPath)}' | Out-Null } catch { $pgThrew = $true }
$env:PGPORT = $null
if (-not $pgThrew) { throw 'Expected PGPORT conflict to throw' }

$env:DOTENV_CONFIG_PATH = '${q(path.join(tmpDir, 'other.env'))}'
$dotenvThrew = $false
try { Resolve-FailoverEffectiveConfig -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envPath)}' | Out-Null } catch { $dotenvThrew = $true }
$env:DOTENV_CONFIG_PATH = $null
if (-not $dotenvThrew) { throw 'Expected DOTENV_CONFIG_PATH conflict to throw' }

# Scoped env must isolate DATABASE_URL & PG* and restore cleanly
$env:DATABASE_URL = 'postgresql://old:old@127.0.0.1:5999/old'
$saved = Set-ScopedFailoverEnvironment -Connection $cfg.Connection -DatabaseUrl $cfg.DatabaseUrl -MediaRoot $cfg.MediaRoot
if ($env:DATABASE_URL -ne $cfg.DatabaseUrl -or $env:PGPORT -ne '5433') { throw 'Scoped failover env did not set canonical target' }
Restore-ScopedEnvironment -Saved $saved
if ($env:DATABASE_URL -ne 'postgresql://old:old@127.0.0.1:5999/old') { throw 'Restore-ScopedEnvironment failed to restore DATABASE_URL' }

Write-Output 'DR_SCHEMA_TARGET_OK'
`, { DATABASE_URL: null, PGHOST: null, PGPORT: null, PGDATABASE: null, MEDIA_ROOT: null, PORT: null, DOTENV_CONFIG_PATH: null });

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /DR_SCHEMA_TARGET_OK/);
});

test('DR-PC-QUIESCE-01 (Windows behavioral): fail-closed teardown preserves PID/signal files on CLI/CIM/listener failure and locks exclusively', windowsOnly, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-ps-quiesce-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeRepo = path.join(tmpDir, 'repo');
  const logsDir = path.join(fakeRepo, 'logs');
  const watchdog = path.join(fakeRepo, 'scripts', 'watchdog-supervisor.js');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(path.dirname(watchdog), { recursive: true });
  fs.writeFileSync(watchdog, '// stub', 'utf8');

  const q = (p) => p.replaceAll("'", "''");
  const res = runPowerShellHelper(`
$logsDir = '${q(logsDir)}'
function Reset-StateFiles {
  Set-Content -LiteralPath (Join-Path $logsDir 'supervisor.pid') -Value '999991'
  Set-Content -LiteralPath (Join-Path $logsDir 'stop.signal') -Value 'pending-stop'
  Set-Content -LiteralPath (Join-Path $logsDir 'reload.signal') -Value 'pending-reload'
}

# DR-B-10a: watchdog stop CLI returns nonzero -> MUST throw, 0 stop-process calls, PID/signal preserved
Reset-StateFiles
$stopCount = 0
$threw = $false
try {
  Stop-GaeruProcessesOrdered -RepoRoot '${q(fakeRepo)}' -WatchdogPath '${q(watchdog)}' -Port 3000 \`
    -StopCliRunner { return 1 } \`
    -ProcessEnumerator { return @() } \`
    -ProcessStopper { param($id) $script:stopCount++ } \`
    -ListenerEnumerator { return @() } -WaitSeconds 1 -PortWaitSeconds 1
} catch { $threw = $true }
if (-not $threw) { throw 'Expected nonzero stop CLI to fail closed' }
if ($stopCount -ne 0) { throw "Expected 0 process stops after CLI fail, got $stopCount" }
if (-not (Test-Path (Join-Path $logsDir 'supervisor.pid')) -or -not (Test-Path (Join-Path $logsDir 'stop.signal'))) {
  throw 'PID/stop.signal files must be preserved when CLI stop fails'
}

# DR-B-10b: CIM enumeration throws Access Denied -> MUST throw, PID/signal preserved
Reset-StateFiles
$threw = $false
try {
  Stop-GaeruProcessesOrdered -RepoRoot '${q(fakeRepo)}' -WatchdogPath '${q(watchdog)}' -Port 3000 \`
    -StopCliRunner { return 0 } \`
    -ProcessEnumerator { throw 'Access denied querying Win32_Process' } \`
    -ListenerEnumerator { return @() } -WaitSeconds 1 -PortWaitSeconds 1
} catch { $threw = $true }
if (-not $threw) { throw 'Expected CIM error to fail closed' }
if (-not (Test-Path (Join-Path $logsDir 'supervisor.pid')) -or -not (Test-Path (Join-Path $logsDir 'stop.signal'))) {
  throw 'PID/stop.signal files must be preserved on CIM error'
}

# DR-B-11: listener still active on port -> MUST throw, PID/signal preserved
Reset-StateFiles
$threw = $false
try {
  Stop-GaeruProcessesOrdered -RepoRoot '${q(fakeRepo)}' -WatchdogPath '${q(watchdog)}' -Port 3000 \`
    -StopCliRunner { return 0 } \`
    -ProcessEnumerator { return @() } \`
    -ListenerEnumerator { return @([pscustomobject]@{ OwningProcess = 42424 }) } -WaitSeconds 1 -PortWaitSeconds 1
} catch { $threw = $true }
if (-not $threw) { throw 'Expected lingering listener to fail closed' }
if (-not (Test-Path (Join-Path $logsDir 'supervisor.pid')) -or -not (Test-Path (Join-Path $logsDir 'stop.signal'))) {
  throw 'PID/stop.signal files must be preserved while port is still listening'
}

# Clean quiescence (0 processes + 0 listeners) -> succeeds and removes verified stale PID/signal files
Reset-StateFiles
Stop-GaeruProcessesOrdered -RepoRoot '${q(fakeRepo)}' -WatchdogPath '${q(watchdog)}' -Port 3000 \`
  -StopCliRunner { return 0 } \`
  -ProcessEnumerator { return @() } \`
  -ListenerEnumerator { return @() } -WaitSeconds 1 -PortWaitSeconds 1
if ((Test-Path (Join-Path $logsDir 'supervisor.pid')) -or (Test-Path (Join-Path $logsDir 'stop.signal'))) {
  throw 'Stale PID/signal files should be removed only after verified quiescence'
}

# DR-B-13: exclusive maintenance lock blocks concurrent second owner and releases cleanly
$lock1 = Acquire-FailoverMaintenanceLock -RepoRoot '${q(fakeRepo)}'
$secondThrew = $false
try { Acquire-FailoverMaintenanceLock -RepoRoot '${q(fakeRepo)}' | Out-Null } catch { $secondThrew = $true }
if (-not $secondThrew) { throw 'Expected concurrent Acquire-FailoverMaintenanceLock to fail closed' }
Release-FailoverMaintenanceLock -LockInfo $lock1
if (Test-Path $lock1.Path) { throw 'Release-FailoverMaintenanceLock did not remove owned lock' }

Write-Output 'DR_QUIESCE_OK'
`);

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /DR_QUIESCE_OK/);
});

test('DR-PC-STRICT-COMMIT-01 (Windows behavioral): -StrictCommitMatch fails closed on missing/invalid/oversize manifest, missing git, git error, or mismatch', windowsOnly, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-ps-commit-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const q = (p) => p.replaceAll("'", "''");
  const res = runPowerShellHelper(`
$repo = '${q(tmpDir)}'

# DR-A-11: strict + valid matching SHA -> passes
$ok = Assert-BackupCommitMatch -TarMeta ([pscustomobject]@{ sourceManifestState = 'valid'; sourceCommit = '${shaA}' }) -RepoRoot $repo -Strict -GitRunner { return @{ ExitCode = 0; Output = '${shaA}' } }
if (-not $ok.Matched) { throw 'Expected matched=true' }

# DR-A-12: strict + mismatch -> throws
$threw = $false
try { Assert-BackupCommitMatch -TarMeta ([pscustomobject]@{ sourceManifestState = 'valid'; sourceCommit = '${shaA}' }) -RepoRoot $repo -Strict -GitRunner { return @{ ExitCode = 0; Output = '${shaB}' } } | Out-Null } catch { $threw = $true }
if (-not $threw) { throw 'Expected strict commit mismatch to throw' }

# DR-A-13: strict + missing/invalid/oversize manifest -> throws
foreach ($badState in @('missing', 'invalid', 'oversize')) {
  $threw = $false
  try { Assert-BackupCommitMatch -TarMeta ([pscustomobject]@{ sourceManifestState = $badState; sourceCommit = $null }) -RepoRoot $repo -Strict -GitRunner { return @{ ExitCode = 0; Output = '${shaA}' } } | Out-Null } catch { $threw = $true }
  if (-not $threw) { throw "Expected strict $badState manifest to throw" }
}

# DR-A-14: strict + missing git / nonzero git / empty output -> throws
$threw = $false
try { Assert-BackupCommitMatch -TarMeta ([pscustomobject]@{ sourceManifestState = 'valid'; sourceCommit = '${shaA}' }) -RepoRoot $repo -Strict -GitExeOverride 'C:\\nonexistent\\missing-git.exe' | Out-Null } catch { $threw = $true }
if (-not $threw) { throw 'Expected strict missing git to throw' }

foreach ($badGit in @(@{ ExitCode = 128; Output = '' }, @{ ExitCode = 0; Output = '' }, @{ ExitCode = 0; Output = 'not-a-sha' })) {
  $threw = $false
  try { Assert-BackupCommitMatch -TarMeta ([pscustomobject]@{ sourceManifestState = 'valid'; sourceCommit = '${shaA}' }) -RepoRoot $repo -Strict -GitRunner { return $badGit } | Out-Null } catch { $threw = $true }
  if (-not $threw) { throw 'Expected strict invalid git HEAD to throw' }
}

# DR-A-15: non-strict + missing manifest warns without throwing
$warnRes = Assert-BackupCommitMatch -TarMeta ([pscustomobject]@{ sourceManifestState = 'missing'; sourceCommit = $null }) -RepoRoot $repo -GitRunner { return @{ ExitCode = 0; Output = '${shaA}' } } 3>$null
if ($warnRes.Matched -or $warnRes.Verified) { throw 'Expected non-strict missing manifest to report unverified' }

Write-Output 'DR_STRICT_COMMIT_OK'
`);

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /DR_STRICT_COMMIT_OK/);
});
