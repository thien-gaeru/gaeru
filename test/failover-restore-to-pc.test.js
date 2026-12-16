'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const { inspectTarGz } = require('../scripts/tar-archive-guard.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts');
const FAILOVER_PS1 = path.join(SCRIPTS_DIR, 'failover-restore-to-pc.ps1');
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

test('tar-archive-guard accepts valid Mi 6 media archive with source manifest, PAX/GNU long names, and skipped legacy current symlink', async (t) => {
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
  assert.deepEqual(res.skippedLegacyEntries, ['userdata/storage/apps/gaeru/current']);
  assert.equal(res.entries.includes('userdata/storage/apps/gaeru/current'), false);
  assert.equal(res.entries.includes(longMediaPath), true);

  const cli = spawnSync(process.execPath, [TAR_GUARD, archivePath, '--summary-json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, 0, cli.stderr);
  const summary = JSON.parse(cli.stdout);
  assert.equal(summary.entryCount, res.entryCount);
  assert.equal(summary.mediaFileCount, 3);
  assert.equal(summary.sourceCommit, commitSha);
  assert.equal('entries' in summary, false, '--summary-json must omit huge entries array for PowerShell MaxJsonLength safety');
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

test('failover-restore-to-pc.ps1 static invariants & recovery-kit wiring', () => {
  const psSrc = fs.readFileSync(FAILOVER_PS1, 'utf8');
  assert.match(psSrc, /function Resolve-GaeruMediaRoot/);
  assert.match(psSrc, /function Assert-LoopbackPgHost/);
  assert.match(psSrc, /function Stop-GaeruProcessesOrdered/);
  assert.match(psSrc, /function Assert-OpenPgpEnvelope/);
  assert.match(psSrc, /tar-archive-guard\.cjs/);
  assert.match(psSrc, /robocopy \$extractedMedia \$mediaDest \/E \/PURGE/);
  assert.doesNotMatch(psSrc, /robocopy \$extractedMedia \(Join-Path \$repoRoot "media"\)/);
  assert.match(psSrc, /src\/schema-contract\.js/);
  assert.match(psSrc, /Set-EnvFileValue -EnvFile \$envPath -Key 'NODE_ENV' -Value 'production'/);
  assert.match(psSrc, /pg_terminate_backend\(pid\)/);
  assert.doesNotMatch(psSrc, /C:\\Users\\imdot\\gaeru/);

  const pullSrc = fs.readFileSync(PULL_PS1, 'utf8');
  assert.match(pullSrc, /"tar-archive-guard\.cjs"/);

  const storeApiSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'store-api.js'), 'utf8');
  assert.match(storeApiSrc, /const attemptReviewMessage = "Chưa xác minh được lượt đặt trước\. Vui lòng tải lại trang, tra cứu đơn hoặc liên hệ GAERU trước khi gửi lại\.";/);
});

const windowsOnly = { skip: process.platform !== 'win32' };

function runPowerShellHelper(psBody, envOverrides = {}) {
  const quotedFailover = FAILOVER_PS1.replaceAll("'", "''");
  const quotedScripts = SCRIPTS_DIR.replaceAll("'", "''");
  const driver = `
$ErrorActionPreference = 'Stop'
$scriptRoot = '${quotedScripts}'
$src = Get-Content -LiteralPath '${quotedFailover}' -Raw
$startIdx = $src.IndexOf('function Find-GpgTool')
$endIdx = $src.IndexOf('if ($Mode -eq "TestDatabaseRestore")')
if ($startIdx -lt 0 -or $endIdx -le $startIdx) { throw 'Could not slice helper functions from failover-restore-to-pc.ps1' }
Invoke-Expression ($src.Substring($startIdx, $endIdx - $startIdx))
${psBody}
`;
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', driver], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    env: { ...process.env, ...envOverrides }
  });
}

test('failover-restore-to-pc.ps1 PowerShell helpers: Resolve-GaeruMediaRoot, EnvFileValue, LoopbackPgHost, Assert-SafeTarArchive', windowsOnly, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-ps-dr-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeRepo = path.join(tmpDir, 'repo');
  const customMedia = path.join(tmpDir, 'GAERU_Media');
  fs.mkdirSync(fakeRepo, { recursive: true });
  fs.mkdirSync(customMedia, { recursive: true });

  const envWithMedia = path.join(fakeRepo, '.env');
  fs.writeFileSync(envWithMedia, [
    'NODE_ENV=development',
    `MEDIA_ROOT="${customMedia}" # persisted external volume`,
    'ALLOW_PC_SUPERVISOR=false',
    ''
  ].join('\n'), 'utf8');

  const envNoMedia = path.join(tmpDir, 'no-media.env');
  fs.writeFileSync(envNoMedia, 'NODE_ENV=development\n', 'utf8');

  const envBadRelative = path.join(tmpDir, 'bad-rel.env');
  fs.writeFileSync(envBadRelative, 'MEDIA_ROOT=relative\\media\n', 'utf8');

  const envBadRoot = path.join(tmpDir, 'bad-root.env');
  fs.writeFileSync(envBadRoot, 'MEDIA_ROOT=C:\\\n', 'utf8');

  const envBadSrc = path.join(tmpDir, 'bad-src.env');
  fs.writeFileSync(envBadSrc, `MEDIA_ROOT="${path.join(fakeRepo, 'src')}"\n`, 'utf8');

  const validTar = path.join(tmpDir, 'ok.tar.gz');
  buildTarGz(validTar, [
    { name: 'userdata/storage/apps/gaeru/media/products/k9.webp', content: 'ok' },
    { name: 'gaeru-recovery/source-v1.json', content: JSON.stringify({ version: 1, commit: 'a'.repeat(40) }) }
  ]);
  const badTar = path.join(tmpDir, 'symlink.tar.gz');
  buildTarGz(badTar, [
    { name: 'userdata/storage/apps/gaeru/media/evil', typeflag: '2', linkname: 'C:\\Windows\\win.ini' }
  ]);

  const q = (p) => p.replaceAll("'", "''");
  const res = runPowerShellHelper(`
$resolved = Resolve-GaeruMediaRoot -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envWithMedia)}'
if ($resolved -ine '${q(customMedia)}') { throw "Expected custom MEDIA_ROOT, got: $resolved" }

$env:MEDIA_ROOT = ''
$fallback = Resolve-GaeruMediaRoot -RepoRoot '${q(fakeRepo)}' -EnvFile '${q(envNoMedia)}'
if ($fallback -ine '${q(path.join(fakeRepo, 'media'))}') { throw "Expected fallback media dir, got: $fallback" }

foreach ($badEnv in @('${q(envBadRelative)}', '${q(envBadRoot)}', '${q(envBadSrc)}')) {
    $threw = $false
    try { Resolve-GaeruMediaRoot -RepoRoot '${q(fakeRepo)}' -EnvFile $badEnv | Out-Null } catch { $threw = $true }
    if (-not $threw) { throw "Expected Resolve-GaeruMediaRoot to reject $badEnv" }
}

Set-EnvFileValue -EnvFile '${q(envWithMedia)}' -Key 'NODE_ENV' -Value 'production'
Set-EnvFileValue -EnvFile '${q(envWithMedia)}' -Key 'ALLOW_PC_SUPERVISOR' -Value 'true'
Set-EnvFileValue -EnvFile '${q(envWithMedia)}' -Key 'TEST_DOLLAR' -Value 'a$1b$$c'
Set-EnvFileValue -EnvFile '${q(envWithMedia)}' -Key 'TEST_DOLLAR' -Value 'x$1y$$z'
if ((Get-EnvFileValue -EnvFile '${q(envWithMedia)}' -Key 'NODE_ENV') -ne 'production') { throw 'NODE_ENV update failed' }
if ((Get-EnvFileValue -EnvFile '${q(envWithMedia)}' -Key 'ALLOW_PC_SUPERVISOR') -ne 'true') { throw 'ALLOW_PC_SUPERVISOR update failed' }
if ((Get-EnvFileValue -EnvFile '${q(envWithMedia)}' -Key 'TEST_DOLLAR') -ne 'x$1y$$z') { throw 'Dollar escaping failed' }

Assert-LoopbackPgHost -PgHost 'localhost' -ContextLabel 'Test'
Assert-LoopbackPgHost -PgHost '127.0.0.1' -ContextLabel 'Test'
Assert-LoopbackPgHost -PgHost '::1' -ContextLabel 'Test'
$remoteThrew = $false
try { Assert-LoopbackPgHost -PgHost '192.168.31.59' -ContextLabel 'Test' } catch { $remoteThrew = $true }
if (-not $remoteThrew) { throw 'Expected Assert-LoopbackPgHost to reject remote IP' }

$meta = Assert-SafeTarArchive -ArchivePath '${q(validTar)}' -ReturnMetadata
if ($meta.mediaFileCount -ne 1 -or $meta.sourceCommit -ne '${'a'.repeat(40)}') { throw 'Unexpected tar metadata' }
$entries = Assert-SafeTarArchive -ArchivePath '${q(validTar)}'
if ($entries.Count -ne 2) { throw "Expected 2 entries, got $($entries.Count)" }

$badTarThrew = $false
try { Assert-SafeTarArchive -ArchivePath '${q(badTar)}' | Out-Null } catch { $badTarThrew = $true }
if (-not $badTarThrew) { throw 'Expected Assert-SafeTarArchive to reject symlink tar' }

Write-Output 'PS_HELPERS_ALL_OK'
`, { MEDIA_ROOT: '' });

  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /PS_HELPERS_ALL_OK/);
});
