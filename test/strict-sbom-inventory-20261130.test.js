'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateSbom, parseIntegrity, buildPurl } = require('../scripts/generate-sbom');

function fixture(t, packages = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-sbom-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(path.join(root, 'infra/mi6/admin'), { recursive: true });
  t.after(() => { assert.ok(path.basename(base).startsWith('gaeru-sbom-')); fs.rmSync(base, { recursive: true, force: true }); });
  const write = (name, value) => {
    const filename = path.join(root, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, typeof value === 'string' ? value : JSON.stringify(value));
  };
  write('package.json', { name: 'fixture-app', version: '1.0.0' });
  write('package-lock.json', { lockfileVersion: 3, packages: { '': { name: 'fixture-app', version: '1.0.0', dependencies: { alpha: '1', beta: '1' } }, ...packages } });
  write('infra/mi6/admin/package-lock.json', { lockfileVersion: 3, packages: { '': { name: 'fixture-admin', version: '2.0.0' } } });
  return { root, base, write, generate: options => generateSbom({ rootDir: root, ...options }) };
}
const prop = (component, name) => component.properties?.find(row => row.name === 'gaeru:' + name)?.value;
const componentAt = (bom, location) => bom.components.find(component => prop(component, 'package-path') === location);
const children = (bom, component) => bom.dependencies.find(row => row.ref === component['bom-ref']).dependsOn;

test('SBOM keeps repeated locked instances and resolves each dependency from its actual installation context', t => {
  const f = fixture(t, {
    'node_modules/alpha': { version: '1.0.0', dependencies: { shared: '1' } },
    'node_modules/beta': { version: '1.0.0', dependencies: { shared: '1' } },
    'node_modules/shared': { version: '1.0.0', license: 'MIT' },
    'node_modules/alpha/node_modules/shared': { version: '1.0.0', license: 'MIT' }
  });
  const bom = f.generate();
  const allShared = bom.components.filter(row => row.name === 'shared');
  assert.equal(allShared.length, 2, 'same version at different paths may resolve different dependencies');
  assert.equal(new Set(allShared.map(row => row['bom-ref'])).size, 2);
  const alpha = componentAt(bom, 'node_modules/alpha'), beta = componentAt(bom, 'node_modules/beta');
  assert.deepEqual(children(bom, alpha), [componentAt(bom, 'node_modules/alpha/node_modules/shared')['bom-ref']]);
  assert.deepEqual(children(bom, beta), [componentAt(bom, 'node_modules/shared')['bom-ref']]);
  const refs = new Set([bom.metadata.component['bom-ref'], ...bom.components.map(row => row['bom-ref'])]);
  assert.ok(bom.dependencies.every(row => refs.has(row.ref) && row.dependsOn.every(ref => refs.has(ref))), 'no dangling dependency references');
});

test('SBOM represents optional/platform and isolated tool dependencies without calling them required runtime packages', t => {
  const f = fixture(t, { 'node_modules/platform': { version: '1.2.3', optional: true, os: ['linux'], cpu: ['arm64'] } });
  f.write('scripts/inventory/package-lock.json', { lockfileVersion: 3, packages: { '': { name: 'inventory-tool', version: '1.0.0', dependencies: { acorn: '8.19.0' } }, 'node_modules/acorn': { version: '8.19.0', license: 'MIT' } } });
  const bom = f.generate();
  assert.equal(componentAt(bom, 'node_modules/platform').scope, 'optional');
  assert.equal(prop(componentAt(bom, 'node_modules/platform'), 'platform-cpu'), '["arm64"]');
  const tool = bom.components.find(row => row.name === 'acorn');
  assert.equal(tool.scope, 'optional');
  assert.equal(prop(tool, 'usage'), 'build-tool');
  assert.match(prop(tool, 'lockfile'), /^scripts\/inventory\//);
  assert.ok(bom.dependencies.find(row => row.ref === bom.metadata.component['bom-ref']).dependsOn.some(ref => ref.startsWith('tool:')));
});

test('SBOM records unresolved declared dependencies instead of silently reporting a complete graph', t => {
  const f = fixture(t);
  const bom = f.generate();
  const warnings = bom.metadata.properties.filter(row => row.name === 'gaeru:unresolved-dependency-or-evidence').map(row => row.value);
  assert.ok(warnings.some(value => value.includes('declared dependency alpha')));
  assert.ok(warnings.some(value => value.includes('declared dependency beta')));
  assert.match(prop(bom.metadata, 'scope'), /not a deployed-runtime SBOM/);
});

test('SRI hashes preserve multiple valid algorithms and reject corrupt/truncated digest encodings', () => {
  const input = Buffer.from('the exact npm tarball bytes');
  const sha256 = crypto.createHash('sha256').update(input).digest();
  const sha512 = crypto.createHash('sha512').update(input).digest();
  const hashes = parseIntegrity(`sha512-${sha512.toString('base64')} sha256-${sha256.toString('base64')} sha256-YWJj malformed sha512-!`);
  assert.deepEqual(hashes, [{ alg: 'SHA-256', content: sha256.toString('hex') }, { alg: 'SHA-512', content: sha512.toString('hex') }]);
  assert.deepEqual(parseIntegrity('sha256-AAAA'), []);
  assert.deepEqual(parseIntegrity(null), []);
  assert.equal(buildPurl('@scope/package', '1.2.3'), 'pkg:npm/%40scope/package@1.2.3');
});

test('installed Sharp bundle libraries and missing license metadata retain exact local evidence without invented identities', t => {
  const f = fixture(t, { 'node_modules/@img/sharp-fixture': { version: '1.0.0', optional: true }, 'node_modules/alpha': { version: '1.0.0' } });
  const notice = 'Copyright Synthetic\nFixture-only permission and warranty terms.\n';
  f.write('node_modules/alpha/package.json', { name: 'alpha', version: '1.0.0' });
  f.write('node_modules/alpha/LICENSE', notice);
  f.write('node_modules/@img/sharp-fixture/package.json', { name: '@img/sharp-fixture', version: '1.0.0', license: 'Apache-2.0 AND LGPL-3.0-or-later' });
  f.write('node_modules/@img/sharp-fixture/versions.json', { vips: '8.18.7', webp: '1.6.0' });
  const bom = f.generate({ includeInstalled: true });
  const alpha = componentAt(bom, 'node_modules/alpha');
  assert.equal(Buffer.from(alpha.licenses[0].license.text.content, 'base64').toString(), notice);
  assert.equal(alpha.licenses[0].license.id, undefined, 'do not guess SPDX/legal approval from an unclassified notice');
  assert.equal(prop(alpha, 'notice-sha256'), crypto.createHash('sha256').update(notice).digest('hex'));
  const embedded = bom.components.filter(row => prop(row, 'bundled-in'));
  assert.deepEqual(embedded.map(row => [row.name, row.version]).sort(), [['vips', '8.18.7'], ['webp', '1.6.0']]);
  assert.ok(embedded.every(row => !row.purl && !row.cpe && !row.licenses));
  assert.ok(embedded.every(row => children(bom, componentAt(bom, 'node_modules/@img/sharp-fixture')).includes(row['bom-ref'])));
  assert.match(prop(bom.metadata, 'scope'), /observed installed/);
});

test('lock-only mode does not silently import platform-specific installed bundle data', t => {
  const f = fixture(t, { 'node_modules/@img/sharp-fixture': { version: '1.0.0' } });
  f.write('node_modules/@img/sharp-fixture/package.json', { name: '@img/sharp-fixture', version: '1.0.0' });
  f.write('node_modules/@img/sharp-fixture/versions.json', { vips: '8.18.7' });
  const bom = f.generate();
  assert.equal(bom.components.some(row => row.name === 'vips'), false);
  assert.equal(bom.metadata.lifecycles[0].phase, 'pre-build');
});

test('an installed version mismatch cannot be silently treated as matching locked native evidence', t => {
  const f = fixture(t, { 'node_modules/@img/sharp-fixture': { version: '1.0.0' } });
  f.write('node_modules/@img/sharp-fixture/package.json', { name: '@img/sharp-fixture', version: '9.0.0' });
  f.write('node_modules/@img/sharp-fixture/versions.json', { vips: '99.0.0' });
  const bom = f.generate({ includeInstalled: true });
  assert.equal(bom.components.some(row => row.name === 'vips'), false);
  assert.ok(bom.metadata.properties.some(row => row.value.includes('installed name/version differs')));
});

test('installed-package symlinks cannot import notice or bundled-version data outside node_modules', t => {
  const f = fixture(t, { 'node_modules/@img/sharp-fixture': { version: '1.0.0' } });
  const outside = path.join(f.base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'package.json'), JSON.stringify({ name: '@img/sharp-fixture', version: '1.0.0' }));
  fs.writeFileSync(path.join(outside, 'versions.json'), JSON.stringify({ secretMarker: 'PRIVATE-FIXTURE' }));
  fs.mkdirSync(path.join(f.root, 'node_modules/@img'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.root, 'node_modules/@img/sharp-fixture'), process.platform === 'win32' ? 'junction' : 'dir');
  const bom = f.generate({ includeInstalled: true });
  assert.equal(JSON.stringify(bom).includes('PRIVATE-FIXTURE'), false);
  assert.equal(bom.components.some(row => row.name === 'secretMarker'), false);
});

test('inventory content digest is stable for unchanged inputs and changes when lock/notice evidence changes', t => {
  const f = fixture(t, { 'node_modules/alpha': { version: '1.0.0', license: 'MIT' } });
  const a = f.generate(), b = f.generate();
  assert.deepEqual(a.components, b.components);
  assert.deepEqual(a.dependencies, b.dependencies);
  assert.equal(prop(a.metadata, 'inventory-sha256'), prop(b.metadata, 'inventory-sha256'));
  assert.notEqual(a.serialNumber, b.serialNumber, 'separate BOM documents retain distinct serial numbers');
  const lock = JSON.parse(fs.readFileSync(path.join(f.root, 'package-lock.json')));
  lock.packages['node_modules/alpha'].license = 'Apache-2.0';
  f.write('package-lock.json', lock);
  assert.notEqual(prop(a.metadata, 'inventory-sha256'), prop(f.generate().metadata, 'inventory-sha256'));
});

test('required lockfiles and matching root identities fail closed', t => {
  const f = fixture(t);
  f.write('package.json', { name: 'different-application', version: '1.0.0' });
  assert.throws(() => f.generate(), /identity differ/);
  f.write('package.json', { name: 'fixture-app', version: '1.0.0' });
  fs.unlinkSync(path.join(f.root, 'infra/mi6/admin/package-lock.json'));
  assert.throws(() => f.generate(), /Required lockfile missing/);
});
