const {spawnSync} = require('node:child_process');
const {mkdtempSync,readFileSync,mkdirSync,writeFileSync,rmSync,realpathSync} = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const test = require('node:test');

const source = readFileSync(path.join(__dirname, '../scripts/mi6-release-lifecycle.sh'), 'utf8');
const verifier = source.split(/<<'GAERU_DEPENDENCY_CHECK'\r?\n/)[1].split(/\r?\nGAERU_DEPENDENCY_CHECK/)[0];

test('production dependency inspection walks the installed layout and validates nested packages', t => {
  const temp = realpathSync(os.tmpdir());
  const root = mkdtempSync(path.join(temp, 'gaeru-production-layout-'));
  t.after(() => { assert.ok(realpathSync(root).startsWith(temp + path.sep)); rmSync(root, {recursive: true, force: true}); });
  const modules = path.join(root, 'node_modules');
  const lock = path.join(root, 'package-lock.json');
  const packages = {
    '': {}, 'node_modules/express': {version: '1.0.0'}, 'node_modules/pg': {version: '1.1.0'},
    'node_modules/express/node_modules/@fixture/nested': {version: '2.0.0'},
    'node_modules/optional-platform': {version: '1.0.0', optional: true},
    'node_modules/ws': {version: '8.23.1', dev: true}
  };
  writeFileSync(lock, JSON.stringify({lockfileVersion: 3, packages}));
  function install(key, version) {
    const dir = path.join(root, key);
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: key.split('node_modules/').at(-1), version}));
    writeFileSync(path.join(dir, 'index.js'), 'module.exports = {};');
  }
  function validate() { return spawnSync(process.execPath, ['-', modules, lock], {input: verifier, encoding: 'utf8'}); }
  install('node_modules/express', '1.0.0');
  install('node_modules/pg', '1.1.0');
  const nested = 'node_modules/express/node_modules/@fixture/nested';
  assert.match(validate().stderr, /Missing production dependency/);
  install(nested, '2.0.0');
  assert.equal(validate().status, 0);
  install(nested, '2.1.0');
  assert.match(validate().stderr, /Lockfile mismatch/);
  install(nested, '2.0.0');
  install('node_modules/ws', '8.23.1');
  assert.match(validate().stderr, /Unexpected production dependency: node_modules\/ws/);
});
