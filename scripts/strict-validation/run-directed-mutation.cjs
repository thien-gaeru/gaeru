'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const args = process.argv.slice(2);
const option = name => args.find(value => value.startsWith('--' + name + '='))?.split('=').slice(1).join('=');
const output = path.resolve(option('output') || path.join(root, '.tmp-test/strict-directed-mutation'));
const minimum = Number(option('minimum') || 95);
const approvalPath = option('equivalence');
if (!Number.isFinite(minimum) || minimum < 95 || minimum > 100) throw Error('Directed Tier A threshold must be between 95 and 100');
if (fs.existsSync(output)) throw Error('Refuse to overwrite prior mutation evidence; choose a fresh output directory');
fs.mkdirSync(output, { recursive: true });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const target = 'infra/mi6/admin/server.js';
const uploadOld = ['test/admin-upload-lifecycle.test.js'];
const uploadNew = ['test/strict-validation-upload-boundaries.test.cjs'];
const loyalty = ['test/loyalty-basis-points.test.js'];
const loyaltyState = ['test/strict-validation-loyalty-state-model.test.cjs'];
const cases = [
  ['L01-float-rounding', 'src/loyalty-api.js', 'Number(BigInt(effectiveEarnBaseVnd) * BigInt(earnBasisPoints) / 10000n)', 'Math.floor(effectiveEarnBaseVnd * (earnBasisPoints / 10000))', loyalty],
  ['L02-tenfold-rate', 'src/loyalty-api.js', '/ 10000n)', '/ 1000n)', loyalty],
  ['L03-zero-earn', 'src/loyalty-api.js', 'Number(BigInt(effectiveEarnBaseVnd) * BigInt(earnBasisPoints) / 10000n)', '0', loyalty],
  ['L04-ignore-refund', 'src/loyalty-api.js', 'effectiveEarnBaseVnd = Math.max(0, effectiveEarnBaseVnd - refundedVnd);', 'effectiveEarnBaseVnd = Math.max(0, effectiveEarnBaseVnd);', loyalty],
  ['L05-override-round-up', 'src/loyalty-api.js', 'Math.floor(effectiveEarnBaseVnd * ratio)', 'Math.ceil(effectiveEarnBaseVnd * ratio)', loyalty],
  ['U01-no-exclusive', target, 'const tmp = f + `.upload.${crypto.randomUUID()}`;\n      const ws = fs.createWriteStream(tmp, {\n        flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0)', 'const tmp = f + `.upload.${crypto.randomUUID()}`;\n      const ws = fs.createWriteStream(tmp, {\n        flags: fs.constants.O_WRONLY | fs.constants.O_CREAT', uploadOld],
  ['U02-no-cleanup', target, 'if (created) { try { fs.unlinkSync(tmp); } catch {} }', 'if (false) { try { fs.unlinkSync(tmp); } catch {} }', uploadNew],
  ['U03-ignore-limit', target, 'if (uploaded > MAX_UPLOAD_BYTES)', 'if (false)', uploadOld],
  ['U04-private-final', target, 'mode: 0o666 & ~process.umask(), ...statPreserveOpts(f)', 'mode: 0o600, ...statPreserveOpts(f)', uploadNew],
  ['U05-redundant-await', target, 'ws.destroy();\n        await closed;', 'ws.destroy();', [...uploadOld, ...uploadNew]]
];
const keys = new Set(['PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'NODE_PATH']);
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.has(key.toUpperCase())));
environment.NO_COLOR = '1';
const observedPaths = [...new Set([...loyaltyState, ...cases.flatMap(([, file, , , tests]) => [file, ...tests])])];
const sourceHashes = () => Object.fromEntries(observedPaths.map(file => [file, hash(fs.readFileSync(path.join(root, file)))]));
const git = cp.spawnSync('git', ['-c', 'safe.directory=' + root.replace(/\\/g, '/'), '-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true });
const result = { startedUTC: new Date().toISOString(), commit: git.status === 0 ? git.stdout.trim() : null, runtime: process.version, platform: process.platform, corpus: 'The original10directed single-edit mutants; not a global/module-complete mutation operator set.', environment: 'OS allowlist + optional explicit NODE_PATH; non-loopback Node socket guard; no production service credentials.', sourceHashesBefore: sourceHashes(), runs: [], approvedEquivalentMutants: [], limits: ['Windows chmod-call assertion is a contract-boundary check; physical Unix mode semantics require the same fixture on Unix.', 'Timeout/error/uncovered mutants are never counted as killed.', 'All10 original mutants remain in the result, including approved equivalents.'] };
function persist() { fs.writeFileSync(path.join(output, 'mutation-results.json'), JSON.stringify(result, null, 2)); }
function run(name, tests, spec) {
  const argv = ['--require', path.join(__dirname, 'loopback-guard.cjs'), '--require', path.join(__dirname, 'mutant-preload.cjs'), '--test', '--test-isolation=none', '--test-reporter=tap', ...tests];
  const started = Date.now();
  const execution = cp.spawnSync(process.execPath, argv, { cwd: root, env: { ...environment, ...(spec ? { STRICT_MUTANT_SPEC: spec } : {}) }, timeout: 45000, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const log = (execution.stdout || '') + (execution.stderr || '');
  fs.writeFileSync(path.join(output, name + '.log'), log);
  const row = { name, argv: [process.execPath, ...argv], exitCode: execution.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : execution.status, signal: execution.signal, error: execution.error?.message || null, elapsedMs: Date.now() - started, logSha256: hash(log) };
  result.runs.push(row);
  persist();
  return { row, log };
}
for (const [name, tests] of [['baseline-loyalty', loyalty], ['baseline-loyalty-state-model', loyaltyState], ['baseline-upload-existing', uploadOld], ['baseline-upload-focused', uploadNew]]) {
  const { row } = run(name, tests);
  if (row.exitCode !== 0) throw Error('Baseline failed: ' + name);
}
for (const [name, file, before, after, tests] of cases) {
  const source = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
  if (source.split(before).length !== 2) throw Error('Mutant anchor changed: ' + name);
  const proof = path.join(output, name + '-applied.json');
  if (fs.existsSync(proof)) fs.unlinkSync(proof);
  const spec = path.join(output, name + '.json');
  fs.writeFileSync(spec, JSON.stringify({ target: path.join(root, file), before, after, proof, sourceSha256LF: hash(source) }, null, 2));
  const { row, log } = run(name, tests, spec);
  row.mutantApplied = fs.existsSync(proof);
  row.source = file;
  row.sourceSha256LF = hash(source);
  row.outcome = row.exitCode === 'TIMEOUT' ? 'TIMEOUT' : row.exitCode === 0 ? 'SURVIVED' : row.mutantApplied && /ERR_ASSERTION|AssertionError/.test(log) ? 'KILLED_BY_ASSERTION' : 'ERROR_REQUIRES_TRIAGE';
  persist();
}
if (approvalPath) {
  const approval = JSON.parse(fs.readFileSync(path.resolve(approvalPath), 'utf8').replace(/^\uFEFF/, ''));
  const resolvedMutantName = approval.mutantId === 'U05-second-close-await' ? 'U05-redundant-await' : null;
  const row = result.runs.find(item => item.name === resolvedMutantName);
  if (approval.decision !== 'APPROVED_EQUIVALENT' || approval.independentOfMutationAuthor !== true || !approval.reviewer || approval.reviewer === approval.mutationAuthor || approval.reviewer === '/root/strict_validation_completion' || !row || approval.sourceFile !== row.source || approval.sourceSha256LF !== row.sourceSha256LF || row.outcome !== 'SURVIVED') throw Error('Invalid or stale equivalence approval');
  result.approvedEquivalentMutants.push({ ...approval, resolvedMutantName, approvalFileSha256: hash(fs.readFileSync(path.resolve(approvalPath))) });
}
const mutants = result.runs.filter(row => row.mutantApplied !== undefined);
const killed = mutants.filter(row => row.outcome === 'KILLED_BY_ASSERTION').length;
const excluded = result.approvedEquivalentMutants.length;
const unresolvedErrors = mutants.filter(row => ['TIMEOUT', 'ERROR_REQUIRES_TRIAGE'].includes(row.outcome)).length;
result.score = { killed, totalValidDirectedMutants: mutants.length, independentlyApprovedEquivalent: excluded, unresolvedErrors, rawPercent: 100 * killed / mutants.length, strictPercent: 100 * killed / (mutants.length - excluded), minimumForThisDirectedSample: minimum, globalMutationGate: 'NOT_RUN', directedThreshold: unresolvedErrors === 0 && 100 * killed / (mutants.length - excluded) >= minimum ? 'PASS' : 'FAIL' };
result.sourceHashesAfter = sourceHashes();
if (JSON.stringify(result.sourceHashesBefore) !== JSON.stringify(result.sourceHashesAfter)) throw Error('Observed source/test bytes changed during mutation run');
result.finishedUTC = new Date().toISOString();
persist();
console.log(JSON.stringify({ commit: result.commit, platform: result.platform, score: result.score, outcomes: mutants.map(row => ({ name: row.name, outcome: row.outcome, elapsedMs: row.elapsedMs })) }));
if (result.score.directedThreshold !== 'PASS') process.exitCode = 1;
