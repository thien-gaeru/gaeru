#!/usr/bin/env node
'use strict';

/**
 * GAERU Deterministic CycloneDX 1.5 SBOM Generator (Zero external deps)
 * Scans root package-lock.json and infra/mi6/admin/package-lock.json.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

function parseIntegrity(integrity) {
  if (typeof integrity !== 'string' || !integrity.includes('-')) return [];
  const [algRaw, b64] = integrity.split('-', 2);
  const algMap = { sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256', sha1: 'SHA-1' };
  const alg = algMap[algRaw.toLowerCase()];
  if (!alg || !b64) return [];
  try {
    const hex = Buffer.from(b64, 'base64').toString('hex');
    if (!hex) return [];
    return [{ alg, content: hex }];
  } catch (_) {
    return [];
  }
}

function buildPurl(name, version) {
  if (!name || !version) return undefined;
  const encoded = name.startsWith('@')
    ? `%40${name.slice(1).split('/').map(encodeURIComponent).join('/')}`
    : encodeURIComponent(name);
  return `pkg:npm/${encoded}@${encodeURIComponent(version)}`;
}

function formatCycloneDxLicense(rawLicense) {
  const val = String(rawLicense || '').trim();
  if (!val) return null;
  if (/[()]/.test(val) || /\s+(?:AND|OR|WITH)\s+/i.test(val)) {
    return { expression: val };
  }
  if (/^SEE LICENSE\b/i.test(val) || /^UNLICENSED$/i.test(val) || /^CUSTOM$/i.test(val) || /\s/.test(val)) {
    return { license: { name: val } };
  }
  return { license: { id: val } };
}

function collectLockfileComponents(lockRel, scopeTag) {
  const full = path.join(ROOT, lockRel);
  if (!fs.existsSync(full)) return [];
  const lock = JSON.parse(fs.readFileSync(full, 'utf8'));
  const pkgs = lock.packages || {};
  const list = [];

  for (const [pkgPath, meta] of Object.entries(pkgs)) {
    if (!pkgPath || pkgPath === '' || !meta || !meta.version) continue;
    const match = pkgPath.match(/node_modules\/(.+)$/);
    const name = meta.name || (match ? match[1].replace(/.*node_modules\//, '') : pkgPath);
    const purl = buildPurl(name, meta.version);
    const hashes = parseIntegrity(meta.integrity);
    const comp = {
      type: 'library',
      'bom-ref': `${scopeTag}:${name}@${meta.version}`,
      name,
      version: meta.version,
      scope: meta.dev ? 'optional' : 'required',
      purl,
      properties: [
        { name: 'gaeru:lockfile', value: lockRel },
        { name: 'gaeru:package-path', value: pkgPath }
      ]
    };
    if (meta.license) {
      const lic = formatCycloneDxLicense(meta.license);
      if (lic) comp.licenses = [lic];
    }
    if (hashes.length) comp.hashes = hashes;
    list.push(comp);
  }
  return list;
}

function generateSbom() {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const rootComps = collectLockfileComponents('package-lock.json', 'root');
  const mi6Comps = collectLockfileComponents('infra/mi6/admin/package-lock.json', 'mi6-admin');

  const dedup = new Map();
  for (const comp of [...rootComps, ...mi6Comps]) {
    if (!dedup.has(comp['bom-ref'])) dedup.set(comp['bom-ref'], comp);
  }
  const components = [...dedup.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']));

  const digest = crypto.createHash('sha256')
    .update(components.map((c) => `${c['bom-ref']}:${c.hashes?.[0]?.content || ''}`).join('\n'))
    .digest('hex');

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [
        {
          vendor: 'GAERU',
          name: 'gaeru-generate-sbom',
          version: '1.0.0'
        }
      ],
      component: {
        type: 'application',
        'bom-ref': `root:${rootPkg.name}@${rootPkg.version}`,
        name: rootPkg.name,
        version: rootPkg.version,
        description: rootPkg.description || 'GAERU Storefront & Admin'
      }
    },
    components
  };
}

if (require.main === module) {
  const outPath = process.argv[2];
  const sbom = generateSbom();
  const json = JSON.stringify(sbom, null, 2) + '\n';
  if (outPath) {
    const abs = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, json, 'utf8');
    console.log(`Generated CycloneDX 1.5 SBOM (${sbom.components.length} components) -> ${abs}`);
  } else {
    process.stdout.write(json);
  }
}

module.exports = { generateSbom, formatCycloneDxLicense };
