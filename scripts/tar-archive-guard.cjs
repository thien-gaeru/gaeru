'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');

const BLOCK_SIZE = 512;
const MAX_GNU_LONG_BYTES = 64 * 1024;
const MAX_PAX_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MEDIA_PREFIX = 'userdata/storage/apps/gaeru/media';
const PUBLIC_UPLOADS_PREFIX = 'userdata/storage/apps/gaeru/public/uploads';
const LEGACY_CURRENT_SYMLINK = 'userdata/storage/apps/gaeru/current';
const SOURCE_MANIFEST_PATH = 'gaeru-recovery/source-v1.json';

function isAllZero(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function readCString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop++;
  return buf.subarray(start, stop).toString('utf8');
}

function parseOctalField(buf, start, length) {
  const raw = buf.subarray(start, start + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid octal field in tar header: ${JSON.stringify(raw)}`);
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Tar octal field exceeds safe integer range');
  }
  return value;
}

function parseSizeField(buf, start, length) {
  const first = buf[start];
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) {
      throw new Error('Negative GNU base-256 size is forbidden in tar header');
    }
    let val = BigInt(first & 0x7f);
    for (let i = start + 1; i < start + length; i++) {
      val = (val << 8n) | BigInt(buf[i]);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Tar entry size exceeds safe integer limit');
    }
    return Number(val);
  }
  return parseOctalField(buf, start, length);
}

function verifyHeaderChecksum(header) {
  const stored = parseOctalField(header, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    const byte = (i >= 148 && i < 156) ? 0x20 : header[i];
    unsignedSum += byte;
    signedSum += (byte >= 128 ? byte - 256 : byte);
  }
  if (stored !== unsignedSum && stored !== signedSum) {
    throw new Error(`Tar header checksum mismatch (stored=${stored}, computed=${unsignedSum})`);
  }
}

function parsePaxRecords(buf) {
  const records = Object.create(null);
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx === -1) {
      throw new Error('Malformed PAX header record: missing length delimiter');
    }
    const lenStr = buf.subarray(offset, spaceIdx).toString('ascii');
    if (!/^[1-9][0-9]*$/.test(lenStr)) {
      throw new Error(`Malformed PAX header record length: ${lenStr}`);
    }
    const recLen = Number.parseInt(lenStr, 10);
    if (recLen <= (spaceIdx - offset) + 2 || offset + recLen > buf.length) {
      throw new Error('Malformed PAX header record: length out of bounds');
    }
    if (buf[offset + recLen - 1] !== 0x0a) {
      throw new Error('Malformed PAX header record: missing trailing newline');
    }
    const body = buf.subarray(spaceIdx + 1, offset + recLen - 1).toString('utf8');
    const eqIdx = body.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error('Malformed PAX header record: missing key=value separator');
    }
    const key = body.slice(0, eqIdx);
    const val = body.slice(eqIdx + 1);
    if (key.startsWith('GNU.sparse')) {
      throw new Error(`Sparse tar member is forbidden (${key})`);
    }
    if (key === 'path' || key === 'linkpath') {
      records[key] = val;
    } else if (key === 'size') {
      if (!/^[0-9]+$/.test(val)) {
        throw new Error(`Invalid PAX size value: ${val}`);
      }
      const parsedSize = Number.parseInt(val, 10);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
        throw new Error('PAX size exceeds safe integer range');
      }
      records.size = parsedSize;
    }
    offset += recLen;
  }
  return records;
}

function validateAndNormalizeTarPath(rawName, isDir) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new Error('Empty path entry detected in tar archive');
  }
  if (/[\x00-\x1f\x7f]/.test(rawName)) {
    throw new Error(`Control character detected in archive path: ${JSON.stringify(rawName)}`);
  }
  if (rawName.includes('\\')) {
    throw new Error(`Backslash path entry detected in archive: ${rawName}`);
  }
  if (rawName.startsWith('/')) {
    throw new Error(`Absolute path entry detected in archive: ${rawName}`);
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Drive-prefixed path entry detected in archive: ${rawName}`);
  }

  let candidate = rawName;
  while (candidate.endsWith('/')) {
    candidate = candidate.slice(0, -1);
  }
  if (candidate === '.' && isDir) {
    return null;
  }
  if (candidate.startsWith('./')) {
    candidate = candidate.slice(2);
    if (candidate === '' && isDir) {
      return null;
    }
  }
  if (!candidate) {
    throw new Error(`Unsafe empty path entry detected in archive: ${rawName}`);
  }

  const parts = candidate.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`Unsafe path entry detected in archive: ${rawName}`);
    }
  }

  const normalized = parts.join('/');
  const isWindowsExtractedSubtree = (
    normalized === MEDIA_PREFIX
    || normalized.startsWith(`${MEDIA_PREFIX}/`)
    || normalized === PUBLIC_UPLOADS_PREFIX
    || normalized.startsWith(`${PUBLIC_UPLOADS_PREFIX}/`)
  );
  if (isWindowsExtractedSubtree && normalized.includes(':')) {
    throw new Error(`Unsafe colon character in Windows-extracted path: ${rawName}`);
  }

  return normalized;
}

function inspectTarGz(archivePath, options = {}) {
  const allowLegacyCurrentSymlink = options.allowLegacyCurrentSymlink !== false;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      fileStream.destroy();
      gunzip.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const fileStream = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();

    let state = 'HEADER';
    let buffer = Buffer.alloc(0);
    let zeroBlocks = 0;

    let remainingPayload = 0;
    let remainingPadding = 0;
    let captureKind = null;
    let captureChunks = [];
    let captureSize = 0;

    let pendingGnuLongName = null;
    let pendingGnuLongLink = null;
    let pendingPax = null;
    let globalPax = Object.create(null);

    const seenTypes = new Map();
    const implicitDirs = new Set();
    const entries = [];
    const skippedLegacyEntries = [];
    let hasMedia = false;
    let mediaFileCount = 0;
    let hasPublicUploadsFiles = false;
    let sourceManifestBuf = null;
    let sourceManifestOversize = false;

    function finishCapture() {
      const data = Buffer.concat(captureChunks, captureSize);
      const kind = captureKind;
      captureChunks = [];
      captureSize = 0;
      captureKind = null;

      if (kind === 'GNU_LONGNAME') {
        pendingGnuLongName = data.toString('utf8').replace(/\0+$/, '');
      } else if (kind === 'GNU_LONGLINK') {
        pendingGnuLongLink = data.toString('utf8').replace(/\0+$/, '');
      } else if (kind === 'PAX_NEXT') {
        pendingPax = parsePaxRecords(data);
      } else if (kind === 'PAX_GLOBAL') {
        globalPax = { ...globalPax, ...parsePaxRecords(data) };
      } else if (kind === 'SOURCE_MANIFEST') {
        sourceManifestBuf = data;
      }
    }

    function processHeader(header) {
      if (isAllZero(header)) {
        zeroBlocks++;
        return;
      }
      if (zeroBlocks > 0) {
        throw new Error('Unexpected non-zero tar block after EOF marker');
      }

      verifyHeaderChecksum(header);

      const rawType = header[156];
      const typeflag = rawType === 0 ? '0' : String.fromCharCode(rawType);
      const headerSize = parseSizeField(header, 124, 12);
      const magic = readCString(header, 257, 263);
      const baseName = readCString(header, 0, 100);
      const prefix = magic.startsWith('ustar') ? readCString(header, 345, 500) : '';
      const ustarName = prefix ? `${prefix}/${baseName}` : baseName;

      if (typeflag === 'L' || typeflag === 'K') {
        if (headerSize > MAX_GNU_LONG_BYTES) {
          throw new Error(`GNU long metadata entry too large (${headerSize} bytes)`);
        }
        remainingPayload = headerSize;
        remainingPadding = (BLOCK_SIZE - (headerSize % BLOCK_SIZE)) % BLOCK_SIZE;
        captureKind = typeflag === 'L' ? 'GNU_LONGNAME' : 'GNU_LONGLINK';
        captureChunks = [];
        captureSize = 0;
        state = remainingPayload > 0 ? 'PAYLOAD' : (remainingPadding > 0 ? 'PADDING' : 'HEADER');
        if (state !== 'PAYLOAD') finishCapture();
        return;
      }

      if (typeflag === 'x' || typeflag === 'g') {
        if (headerSize > MAX_PAX_BYTES) {
          throw new Error(`PAX metadata entry too large (${headerSize} bytes)`);
        }
        remainingPayload = headerSize;
        remainingPadding = (BLOCK_SIZE - (headerSize % BLOCK_SIZE)) % BLOCK_SIZE;
        captureKind = typeflag === 'x' ? 'PAX_NEXT' : 'PAX_GLOBAL';
        captureChunks = [];
        captureSize = 0;
        state = remainingPayload > 0 ? 'PAYLOAD' : (remainingPadding > 0 ? 'PADDING' : 'HEADER');
        if (state !== 'PAYLOAD') finishCapture();
        return;
      }

      const effPax = pendingPax || Object.create(null);
      const effName = effPax.path ?? pendingGnuLongName ?? globalPax.path ?? ustarName;
      const effSize = effPax.size ?? globalPax.size ?? headerSize;
      pendingPax = null;
      pendingGnuLongName = null;
      pendingGnuLongLink = null;

      if (typeflag === 'S') {
        throw new Error(`Sparse tar member is forbidden: ${effName}`);
      }
      if (typeflag === '1') {
        throw new Error(`Hardlink entry is forbidden in archive: ${effName}`);
      }
      if (typeflag === '2') {
        const normLinkName = validateAndNormalizeTarPath(effName, false);
        if (allowLegacyCurrentSymlink && normLinkName === LEGACY_CURRENT_SYMLINK) {
          skippedLegacyEntries.push(normLinkName);
          remainingPayload = effSize;
          remainingPadding = (BLOCK_SIZE - (effSize % BLOCK_SIZE)) % BLOCK_SIZE;
          captureKind = null;
          state = remainingPayload > 0 ? 'PAYLOAD' : (remainingPadding > 0 ? 'PADDING' : 'HEADER');
          return;
        }
        throw new Error(`Symlink entry is forbidden in archive: ${effName}`);
      }
      if (typeflag !== '0' && typeflag !== '5') {
        throw new Error(`Unsupported tar entry type '${typeflag}' in archive: ${effName}`);
      }

      const isDir = typeflag === '5';
      if (isDir && effSize !== 0) {
        throw new Error(`Directory tar entry has non-zero payload size: ${effName}`);
      }

      const normalized = validateAndNormalizeTarPath(effName, isDir);
      if (normalized !== null) {
        const existingType = seenTypes.get(normalized);
        if (existingType) {
          if (!(existingType === 'dir' && isDir)) {
            throw new Error(`Duplicate or conflicting path entry detected in archive: ${normalized}`);
          }
        } else {
          const segments = normalized.split('/');
          for (let i = 1; i < segments.length; i++) {
            const ancestor = segments.slice(0, i).join('/');
            if (seenTypes.get(ancestor) === 'file') {
              throw new Error(`Conflicting file/directory ancestor in archive: ${normalized}`);
            }
            implicitDirs.add(ancestor);
          }
          if (!isDir && implicitDirs.has(normalized)) {
            throw new Error(`Conflicting file/directory ancestor in archive: ${normalized}`);
          }
          seenTypes.set(normalized, isDir ? 'dir' : 'file');
          entries.push(normalized);

          if (normalized === MEDIA_PREFIX || normalized.startsWith(`${MEDIA_PREFIX}/`)) {
            hasMedia = true;
            if (!isDir && normalized.startsWith(`${MEDIA_PREFIX}/`)) {
              mediaFileCount++;
            }
          }
          if (!isDir
            && normalized.startsWith(`${PUBLIC_UPLOADS_PREFIX}/`)
            && normalized !== `${PUBLIC_UPLOADS_PREFIX}/.gitkeep`) {
            hasPublicUploadsFiles = true;
          }
        }
      }

      remainingPayload = effSize;
      remainingPadding = (BLOCK_SIZE - (effSize % BLOCK_SIZE)) % BLOCK_SIZE;
      if (!isDir && normalized === SOURCE_MANIFEST_PATH) {
        if (effSize <= MAX_MANIFEST_BYTES) {
          captureKind = 'SOURCE_MANIFEST';
          captureChunks = [];
          captureSize = 0;
        } else {
          sourceManifestOversize = true;
          captureKind = null;
        }
      } else {
        captureKind = null;
      }

      if (remainingPayload > 0) {
        state = 'PAYLOAD';
      } else {
        if (captureKind) finishCapture();
        state = remainingPadding > 0 ? 'PADDING' : 'HEADER';
      }
    }

    function drainBuffer() {
      let offset = 0;
      while (offset < buffer.length) {
        if (state === 'HEADER') {
          if (buffer.length - offset < BLOCK_SIZE) break;
          const header = buffer.subarray(offset, offset + BLOCK_SIZE);
          offset += BLOCK_SIZE;
          processHeader(header);
        } else if (state === 'PAYLOAD') {
          const take = Math.min(remainingPayload, buffer.length - offset);
          if (captureKind && take > 0) {
            captureChunks.push(Buffer.from(buffer.subarray(offset, offset + take)));
            captureSize += take;
          }
          offset += take;
          remainingPayload -= take;
          if (remainingPayload === 0) {
            if (captureKind) finishCapture();
            state = remainingPadding > 0 ? 'PADDING' : 'HEADER';
          }
        } else if (state === 'PADDING') {
          const skip = Math.min(remainingPadding, buffer.length - offset);
          offset += skip;
          remainingPadding -= skip;
          if (remainingPadding === 0) {
            state = 'HEADER';
          }
        }
      }
      buffer = offset > 0 ? buffer.subarray(offset) : buffer;
    }

    gunzip.on('data', (chunk) => {
      if (settled) return;
      try {
        buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
        drainBuffer();
      } catch (err) {
        fail(err);
      }
    });

    gunzip.on('end', () => {
      if (settled) return;
      try {
        drainBuffer();
        if (state !== 'HEADER' || buffer.length !== 0 || remainingPayload !== 0 || remainingPadding !== 0) {
          throw new Error('Truncated tar stream detected');
        }
        if (zeroBlocks < 2) {
          throw new Error('Tar archive missing standard EOF zero blocks');
        }
        if (pendingPax || pendingGnuLongName || pendingGnuLongLink) {
          throw new Error('Dangling tar extended metadata header at EOF');
        }
        let sourceCommit = null;
        let sourceManifestState = 'missing';
        if (sourceManifestOversize) {
          sourceManifestState = 'oversize';
        } else if (sourceManifestBuf) {
          sourceManifestState = 'invalid';
          try {
            const parsed = JSON.parse(sourceManifestBuf.toString('utf8'));
            if (parsed && typeof parsed.commit === 'string' && /^[0-9a-f]{40}$/i.test(parsed.commit)) {
              sourceCommit = parsed.commit.toLowerCase();
              sourceManifestState = 'valid';
            }
          } catch (_) {
            sourceCommit = null;
            sourceManifestState = 'invalid';
          }
        }
        settled = true;
        resolve({
          entryCount: entries.length,
          entries,
          hasMedia,
          mediaFileCount,
          hasPublicUploadsFiles,
          sourceCommit,
          sourceManifestState,
          skippedLegacyEntries
        });
      } catch (err) {
        fail(err);
      }
    });

    fileStream.on('error', fail);
    gunzip.on('error', fail);
    fileStream.pipe(gunzip);
  });
}

async function main(argv) {
  const args = argv.slice(2);
  let outputMode = 'lines';
  let archivePath = '';
  for (const arg of args) {
    if (arg === '--json') outputMode = 'json';
    else if (arg === '--summary-json') outputMode = 'summary-json';
    else if (!archivePath) archivePath = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!archivePath) {
    throw new Error('Usage: node tar-archive-guard.cjs <archive.tar.gz> [--json|--summary-json]');
  }
  const result = await inspectTarGz(archivePath);
  if (outputMode === 'json') {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (outputMode === 'summary-json') {
    const { entries: _omitted, ...summary } = result;
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } else {
    for (const entry of result.entries) {
      process.stdout.write(`${entry}\n`);
    }
  }
}

if (require.main === module) {
  main(process.argv).catch((err) => {
    process.stderr.write(`${err?.message || 'Tar archive verification failed.'}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  inspectTarGz,
  validateAndNormalizeTarPath,
  parsePaxRecords,
  parseSizeField
};
