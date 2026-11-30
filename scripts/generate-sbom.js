#!/usr/bin/env node
'use strict';

// Lockfile inventory is deliberately distinct from an installed/runtime SBOM.
// --include-installed adds observed package notices and bundled Sharp metadata
// for this machine only. It does not assert target-platform or legal acceptance.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

function parseIntegrity(integrity) {
  const algorithms = { sha1: ['SHA-1', 20], sha256: ['SHA-256', 32], sha384: ['SHA-384', 48], sha512: ['SHA-512', 64] };
  const values = new Map();
  for (const token of typeof integrity === 'string' ? integrity.trim().split(/\s+/) : []) {
    const match = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(token);
    if (!match) continue;
    const [alg, length] = algorithms[match[1]];
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length !== length || bytes.toString('base64').replace(/=+$/, '') !== match[2].replace(/=+$/, '')) continue;
    const content = bytes.toString('hex');
    values.set(alg + ':' + content, { alg, content });
  }
  return [...values.values()].sort((a, b) => a.alg.localeCompare(b.alg) || a.content.localeCompare(b.content));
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

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function property(name, value) { return { name: 'gaeru:' + name, value: String(value) }; }
function inside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
}

function installedFile(base, pkgPath, filename) {
  const moduleRoot = path.resolve(base, 'node_modules');
  const pkg = path.resolve(base, pkgPath);
  const target = path.resolve(pkg, filename);
  if (!inside(moduleRoot, target) || !inside(pkg, target) || !fs.existsSync(target)) return null;
  const realRoot = fs.realpathSync(moduleRoot), realPkg = fs.realpathSync(pkg), realTarget = fs.realpathSync(target);
  if (!inside(realRoot, realPkg) || !inside(realPkg, realTarget)) return null;
  const stat = fs.statSync(realTarget);
  return stat.isFile() && stat.size <= 1024 * 1024 ? fs.readFileSync(realTarget) : null;
}

function observeInstalled(base, pkgPath, component, meta, additions, graph, warnings) {
  const manifestBytes = installedFile(base, pkgPath, 'package.json');
  if (!manifestBytes) return;
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.name !== component.name || manifest.version !== meta.version) {
    warnings.push(`${component['bom-ref']}: installed name/version differs from lock; no installed evidence imported`);
    return;
  }
  component.properties.push(property('installed-manifest-sha256', sha256(manifestBytes)), property('installed-evidence', 'name/version matched; not full installed-file integrity verification'));
  if (!component.licenses) {
    const declared = formatCycloneDxLicense(manifest.license);
    if (declared) component.licenses = [declared];
  }
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'COPYING']) {
    const notice = installedFile(base, pkgPath, name);
    if (!notice) continue;
    component.properties.push(property('notice-file', name), property('notice-sha256', sha256(notice)));
    if (!component.licenses) component.licenses = [{ license: { name: `License notice (${name}); SPDX identifier not verified`, text: { contentType: 'text/plain', encoding: 'base64', content: notice.toString('base64') } } }];
    break;
  }
  if (!component.name.startsWith('@img/sharp-')) return;
  const versionsBytes = installedFile(base, pkgPath, 'versions.json');
  if (!versionsBytes) return;
  const versions = JSON.parse(versionsBytes.toString('utf8'));
  if (!versions || Array.isArray(versions) || typeof versions !== 'object') throw new Error('Invalid bundled native versions metadata');
  component.properties.push(property('bundled-versions-sha256', sha256(versionsBytes)));
  for (const [name, version] of Object.entries(versions).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof version !== 'string' || !version || version.length > 200 || !/^[A-Za-z0-9_.+-]{1,100}$/.test(name)) throw new Error('Invalid bundled native component');
    const ref = `bundled:${component['bom-ref']}:${name}@${encodeURIComponent(version)}`;
    additions.push({ type: 'library', 'bom-ref': ref, name, version, scope: component.scope, properties: [property('bundled-in', component['bom-ref']), property('reported-by', `${pkgPath}/versions.json`), property('evidence-sha256', sha256(versionsBytes)), property('identity-scope', 'upstream bundle-reported name/version; no inferred CPE/purl or per-library license approval')] });
    graph.get(component['bom-ref']).add(ref);
    graph.set(ref, new Set());
  }
}

function resolveDependency(packages, pkgPath, name) {
  let current = pkgPath;
  for (;;) {
    const candidate = (current ? current + '/' : '') + 'node_modules/' + name;
    if (packages.has(candidate)) return candidate;
    if (!current) return null;
    const index = current.lastIndexOf('/node_modules/');
    current = index >= 0 ? current.slice(0, index) : '';
  }
}

function collectLockfile(root, lockRel, scopeTag, includeInstalled, installedRoots, usage = 'application') {
  const full = path.join(root, lockRel);
  if (!fs.existsSync(full)) throw new Error(`Required lockfile missing: ${lockRel}`);
  const bytes = fs.readFileSync(full), lock = JSON.parse(bytes.toString('utf8'));
  if (!lock.packages || typeof lock.packages !== 'object') throw new Error(`Unsupported lockfile package inventory: ${lockRel}`);
  const components = [], graph = new Map(), byPath = new Map(), warnings = [];
  const main = lock.packages[''];
  if (!main?.name || !main?.version) throw new Error(`Missing lockfile application identity: ${lockRel}`);
  const rootRef = `${scopeTag}:application:${main.name}@${main.version}`;
  graph.set(rootRef, new Set());
  if (scopeTag !== 'root') components.push({ type: 'application', 'bom-ref': rootRef, name: main.name, version: main.version, scope: usage === 'build-tool' ? 'optional' : 'required', properties: [property('lockfile', lockRel), property('usage', usage)] });
  for (const [pkgPath, meta] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
    if (!pkgPath || !meta || !meta.version) continue;
    if (!pkgPath.startsWith('node_modules/') || pkgPath.includes('\\') || pkgPath.split('/').some(part => part === '..' || part === '.')) throw new Error('Unsafe lockfile package path');
    const name = meta.name || pkgPath.split('node_modules/').at(-1);
    if (!name || !pkgPath.includes('node_modules/')) throw new Error('Unsupported lockfile package location');
    const component = { type: 'library', 'bom-ref': `${scopeTag}:npm:${encodeURIComponent(pkgPath)}@${encodeURIComponent(meta.version)}`, name, version: meta.version, scope: usage === 'build-tool' || meta.dev || meta.optional ? 'optional' : 'required', purl: buildPurl(name, meta.version), properties: [property('lockfile', lockRel), property('package-path', pkgPath), property('usage', usage), property('declared-dev', Boolean(meta.dev)), property('declared-optional', Boolean(meta.optional))] };
    for (const key of ['os', 'cpu', 'libc']) if (meta[key]) component.properties.push(property('platform-' + key, JSON.stringify(meta[key])));
    const license = formatCycloneDxLicense(meta.license);
    if (license) component.licenses = [license];
    const hashes = parseIntegrity(meta.integrity);
    if (hashes.length) component.hashes = hashes;
    components.push(component);
    byPath.set(pkgPath, component);
    graph.set(component['bom-ref'], new Set());
  }
  for (const [pkgPath, meta] of Object.entries(lock.packages)) {
    const from = pkgPath ? byPath.get(pkgPath)?.['bom-ref'] : rootRef;
    if (!from) continue;
    for (const name of [...new Set([...Object.keys(meta.dependencies || {}), ...Object.keys(meta.optionalDependencies || {}), ...Object.keys(meta.peerDependencies || {})])].sort()) {
      const target = resolveDependency(byPath, pkgPath, name);
      if (target) graph.get(from).add(byPath.get(target)['bom-ref']);
      else warnings.push(`${from}: unresolved ${meta.optionalDependencies?.[name] || meta.peerDependenciesMeta?.[name]?.optional ? 'optional' : 'declared'} dependency ${name}`);
    }
  }
  if (includeInstalled) {
    const installation = path.resolve(installedRoots[scopeTag] || path.dirname(full));
    const additions = [];
    for (const [pkgPath, component] of byPath) observeInstalled(installation, pkgPath, component, lock.packages[pkgPath], additions, graph, warnings);
    components.push(...additions);
  }
  return { components, graph, rootRef, name: main.name, version: main.version, warnings, lockSha256: sha256(bytes) };
}

function toolLockfiles(root) {
  const results = [];
  const walk = directory => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === 'package-lock.json') results.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(path.join(root, 'scripts'));
  return results.sort();
}

function generateSbom({ rootDir = ROOT, includeInstalled = false, installedRoots = {}, timestamp = new Date().toISOString() } = {}) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const root = collectLockfile(rootDir, 'package-lock.json', 'root', includeInstalled, installedRoots);
  const admin = collectLockfile(rootDir, 'infra/mi6/admin/package-lock.json', 'mi6-admin', includeInstalled, installedRoots);
  if (rootPkg.name !== root.name || rootPkg.version !== root.version) throw new Error('package.json and root lock identity differ');
  const tools = toolLockfiles(rootDir).map(lockRel => collectLockfile(rootDir, lockRel, 'tool:' + path.posix.dirname(lockRel), includeInstalled, installedRoots, 'build-tool'));
  const inventories = [root, admin, ...tools];
  const components = inventories.flatMap(inventory => inventory.components).sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']));
  for (const inventory of inventories.slice(1)) root.graph.get(root.rootRef).add(inventory.rootRef);
  const dependencies = inventories.flatMap(inventory => [...inventory.graph]).map(([ref, children]) => ({ ref, dependsOn: [...children].sort() })).sort((a, b) => a.ref.localeCompare(b.ref));
  const digest = sha256(JSON.stringify({ components, dependencies, locks: inventories.map(inventory => inventory.lockSha256) }));
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${crypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp,
      lifecycles: [{ phase: includeInstalled ? 'build' : 'pre-build' }],
      properties: [property('inventory-sha256', digest), property('scope', includeInstalled ? 'lockfiles plus observed installed notices/Sharp bundles on this machine' : 'lockfile graph, all locked platform candidates; not a deployed-runtime SBOM'), property('root-lock-sha256', root.lockSha256), property('admin-lock-sha256', admin.lockSha256), property('tool-lockfiles', JSON.stringify(toolLockfiles(rootDir))), ...(includeInstalled ? [property('observed-platform', `${process.platform}/${process.arch}`)] : []), ...inventories.flatMap(inventory => inventory.warnings).sort().map(value => property('unresolved-dependency-or-evidence', value))],
      tools: [
        {
          vendor: 'GAERU',
          name: 'gaeru-generate-sbom',
          version: '2.0.0'
        }
      ],
      component: {
        type: 'application',
        'bom-ref': root.rootRef,
        name: rootPkg.name,
        version: rootPkg.version,
        description: rootPkg.description || 'GAERU Storefront & Admin'
      }
    },
    components,
    dependencies
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const includeInstalled = args.includes('--include-installed');
  const paths = args.filter(value => value !== '--include-installed');
  if (paths.length > 1) throw new Error('Usage: generate-sbom.js [output.json] [--include-installed]');
  const outPath = paths[0];
  const sbom = generateSbom({ includeInstalled });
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

module.exports = { generateSbom, formatCycloneDxLicense, parseIntegrity, buildPurl };
