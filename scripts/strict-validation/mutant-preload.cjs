'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
if (process.env.STRICT_MUTANT_SPEC) {
  const spec = JSON.parse(fs.readFileSync(process.env.STRICT_MUTANT_SPEC, 'utf8'));
  const original = Module._extensions['.js'];
  Module._extensions['.js'] = function (module, filename) {
    if (path.resolve(filename) !== path.resolve(spec.target)) return original(module, filename);
    const source = fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n');
    if (source.split(spec.before).length !== 2) throw Error('STRICT_MUTANT_ANCHOR_COUNT');
    fs.writeFileSync(spec.proof, JSON.stringify({ target: filename, applied: true }));
    module._compile(source.replace(spec.before, spec.after), filename);
  };
}
