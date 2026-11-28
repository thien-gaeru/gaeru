#!/usr/bin/env node
'use strict';

/**
 * GAERU Zero-Dependency Static Analysis, Security Lint & Export Consistency Gate
 * Runs cleanly without external network installs (`npm run lint` / `npm run typecheck`).
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const TYPECHECK_MODE = process.argv.includes('--typecheck');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.local-data', 'logs', 'backups', 'media',
  'dist-release', 'artifacts', 'screenshots', 'audit-screenshots', 'coverage', '.tmp-test', '__pycache__'
]);

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

const errors = [];
const warnings = [];
let syntaxChecked = 0;

function rel(filePath) {
  return path.relative(ROOT, filePath).replace(/\\/g, '/');
}

// 1. JavaScript syntax verification (Node vm.Script compilation)
const allFiles = walkFiles(ROOT);
const jsFiles = allFiles.filter((f) => /\.(?:js|cjs)$/i.test(f));

for (const file of jsFiles) {
  const r = rel(file);
  const src = fs.readFileSync(file, 'utf8');
  const code = src.replace(/^#![^\n]*\n/, '\n');
  try {
    // Wrap like CommonJS module so top-level `return` (e.g. cluster-master.js) is valid
    new vm.Script(`(function (exports, require, module, __filename, __dirname) {\n${code}\n})`, {
      filename: r
    });
    syntaxChecked++;
  } catch (err) {
    errors.push(`[SYNTAX] ${r}: ${err.message}`);
  }
}

// 2. GitHub Actions SHA pinning & LF line endings
const wfDir = path.join(ROOT, '.github', 'workflows');
if (fs.existsSync(wfDir)) {
  for (const name of fs.readdirSync(wfDir)) {
    if (!/\.ya?ml$/i.test(name)) continue;
    const full = path.join(wfDir, name);
    const r = rel(full);
    const content = fs.readFileSync(full, 'utf8');
    if (content.includes('\r\n')) {
      errors.push(`[LF] ${r} contains CRLF line endings; workflows must use pure LF`);
    }
    const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)];
    for (const m of usesMatches) {
      const ref = m[1];
      if (!ref.startsWith('./') && !/@[0-9a-f]{40}$/.test(ref)) {
        errors.push(`[SHA-PIN] ${r} has unpinned action reference: ${ref}`);
      }
    }
  }
}

// 3. POSIX shell script LF checks & unsafe SSH option check
const shFiles = allFiles.filter((f) => /\.sh$/i.test(f));
for (const file of shFiles) {
  const r = rel(file);
  const content = fs.readFileSync(file, 'utf8');
  if (content.includes('\r\n')) {
    errors.push(`[LF] ${r} contains CRLF line endings; POSIX shell scripts must use pure LF`);
  }
}

// 4. Security anti-pattern & secret-leak checks on runtime/ops code
const SECURITY_SCAN_EXTS = /\.(?:js|cjs|sh|ps1|py|ya?ml)$/i;
const PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/;
const UNSAFE_SSH_RE = /StrictHostKeyChecking\s*=\s*no\b/i;

for (const file of allFiles) {
  const r = rel(file);
  if (!SECURITY_SCAN_EXTS.test(r)) continue;
  if (r.startsWith('test/') || r === 'scripts/ci-static-check.js') continue;
  const content = fs.readFileSync(file, 'utf8');
  if (PRIVATE_KEY_RE.test(content)) {
    errors.push(`[SECRET] Private key header detected in ${r}`);
  }
  if (UNSAFE_SSH_RE.test(content)) {
    errors.push(`[SSH] StrictHostKeyChecking=no is forbidden in ${r}`);
  }
}

// 5. Lockfile integrity checks
for (const lockRel of ['package-lock.json', 'infra/mi6/admin/package-lock.json']) {
  const full = path.join(ROOT, lockRel);
  if (!fs.existsSync(full)) {
    errors.push(`[SUPPLY-CHAIN] Missing required lockfile: ${lockRel}`);
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!parsed.lockfileVersion || !parsed.packages) {
        errors.push(`[SUPPLY-CHAIN] Malformed lockfile: ${lockRel}`);
      }
    } catch (err) {
      errors.push(`[SUPPLY-CHAIN] Invalid JSON in ${lockRel}: ${err.message}`);
    }
  }
}

// 6. Optional --typecheck mode: verify core module interfaces & config/migration invariants
if (TYPECHECK_MODE) {
  const requiredExports = [
    ['src/config.js', ['loadConfig']],
    ['src/migrate.js', ['migrateDatabase', 'MIGRATION_FILES']],
    ['src/lib/readiness-gate.js', ['setReady', 'setStartupError', 'isAppReady', 'readinessMiddleware', 'createReadinessMiddleware']],
    ['src/totp.js', ['hash', 'base32', 'totp', 'verify', 'seal', 'open', 'equal']],
    ['src/traffic-tracker.js', ['createTrafficTracker', 'flushPendingVisits', 'getTrafficSummary']]
  ];
  for (const [modRel, keys] of requiredExports) {
    try {
      const mod = require(path.join(ROOT, modRel));
      for (const key of keys) {
        if (mod[key] === undefined) {
          errors.push(`[TYPECHECK] ${modRel} missing expected export: ${key}`);
        }
      }
    } catch (err) {
      errors.push(`[TYPECHECK] Failed loading ${modRel}: ${err.message}`);
    }
  }
}

if (warnings.length) {
  for (const w of warnings) console.warn(w);
}

if (errors.length) {
  for (const e of errors) console.error(e);
  console.error(`\nGAERU static check FAILED (${errors.length} error(s), ${syntaxChecked} JS files parsed).`);
  process.exit(1);
}

console.log(`GAERU static check PASSED (${syntaxChecked} JS files, mode=${TYPECHECK_MODE ? 'typecheck' : 'lint'}, 0 errors).`);
