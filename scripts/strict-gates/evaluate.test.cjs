'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { evaluate, GATES, sha256, signaturePayload } = require('./evaluate.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-gate-unit-fixture-'));
  t.after(() => { assert.ok(path.basename(root).startsWith('gaeru-gate-unit-fixture-')); fs.rmSync(root, { recursive: true, force: true }); });
  const candidate = 'a'.repeat(40), plan = 'b'.repeat(64);
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, '../../docs/quality/acceptance-profile.json')));
  // TEST ONLY: fabricated approvals/keys never leave this disposable fixture.
  profile.state = 'APPROVED'; profile.masterPlanSha256 = plan;
  const report = { schemaVersion: 1, candidateCommit: candidate, status: 'PASS', scope: 'UNIT FIXTURE ONLY - not GAERU acceptance', tool: { name: 'test-fixture', version: '1' }, results: { execution: { total: 2, passed: 2, failed: 0, unresolvedSkips: 0, flaky: 0 } } };
  // Synthetic counts exercise the decision contract, never project coverage.
  report.results.coverage = Object.fromEntries(['lines', 'statements', 'branches', 'functions'].map(name => [name, { total: 100, covered: name === 'branches' ? 90 : 95 }]));
  report.results.tierACoverage = Object.fromEntries(['lines', 'branches', 'functions'].map(name => [name, { total: 100, covered: 100 }]));
  report.results.changedCoverage = Object.fromEntries(['lines', 'branches'].map(name => [name, { total: 100, covered: name === 'branches' ? 90 : 95 }]));
  fs.writeFileSync(path.join(root, 'artifact'), 'UNIT FIXTURE NOT A RELEASE');
  const manifest = { schemaVersion: 1, producer: 'unit-test-author', candidate: { commit: candidate, artifact: { path: 'artifact', sha256: sha256(fs.readFileSync(path.join(root, 'artifact'))) } }, masterPlanSha256: plan, profileSha256: null, evidence: [{ id: 'unit-report', path: 'report.json', sha256: null }], gates: GATES.map(id => ({ id, status: 'PASS', reason: 'signed synthetic unit fixture', evidenceIds: ['unit-report'] })), openConfirmedFindings: [], untriagedFindings: [], counterexamples: [] };
  const privateKeys = {}, trust = { schemaVersion: 1, policyId: 'SYNTHETIC-UNIT-TEST-ONLY', approvedProfileSha256: null, masterPlanSha256: plan, authorities: {} };
  for (const role of ['owner', 'reviewer']) {
    const pair = crypto.generateKeyPairSync('ed25519'); privateKeys[role] = pair.privateKey;
    trust.authorities[role] = { fixture: { subject: 'synthetic-' + role, publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }) } };
  }
  function input({ resign = true } = {}) {
    const bytes = Buffer.from(JSON.stringify(report)); fs.writeFileSync(path.join(root, 'report.json'), bytes);
    manifest.evidence[0].sha256 = sha256(bytes);
    const profileBytes = Buffer.from(JSON.stringify(profile)); trust.approvedProfileSha256 = manifest.profileSha256 = sha256(profileBytes);
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const approvals = { schemaVersion: 1, approvals: ['owner', 'reviewer'].map(role => ({ role, keyId: 'fixture', manifestSha256: resign ? sha256(manifestBytes) : '0'.repeat(64), signatureBase64: crypto.sign(null, signaturePayload(manifestBytes, profileBytes, plan), privateKeys[role]).toString('base64') })) };
    return { manifestBytes, profileBytes, trust, approvals, evidenceRoot: root, actualCommit: candidate, dirty: false };
  }
  return { root, profile, report, manifest, trust, input };
}
test('only complete evidence plus externally trusted distinct approvals permits a synthetic fixture pass', t => {
  const f = fixture(t), result = evaluate(f.input());
  assert.equal(result.decision, 'STRICT_PASS', result.problems.join('\n'));
  assert.equal(result.automaticDeploy, false);
  assert.equal(result.verifiedEvidence.length, 1);
});
test('missing, duplicate and unknown gates cannot produce a pass', async t => {
  for (const kind of ['missing', 'duplicate', 'unknown']) await t.test(kind, t => {
    const f = fixture(t);
    if (kind === 'missing') f.manifest.gates.pop();
    if (kind === 'duplicate') f.manifest.gates[25] = { ...f.manifest.gates[0] };
    if (kind === 'unknown') f.manifest.gates[25].id = 'Q27';
    assert.equal(evaluate(f.input()).decision, 'BLOCKED');
  });
});
test('missing, edited, corrupt and escaping evidence fail closed', async t => {
  for (const kind of ['missing', 'edited', 'corrupt', 'escape', 'symlink']) await t.test(kind, t => {
    const f = fixture(t), input = f.input();
    if (kind === 'missing') fs.unlinkSync(path.join(f.root, 'report.json'));
    if (kind === 'edited') fs.appendFileSync(path.join(f.root, 'report.json'), '\n');
    if (kind === 'corrupt') { fs.writeFileSync(path.join(f.root, 'report.json'), '{broken'); const m = JSON.parse(input.manifestBytes); m.evidence[0].sha256 = sha256('{broken'); input.manifestBytes = Buffer.from(JSON.stringify(m)); }
    if (kind === 'escape' || kind === 'symlink') {
      const m = JSON.parse(input.manifestBytes);
      if (kind === 'escape') m.evidence[0].path = '../report.json';
      else { fs.symlinkSync(os.tmpdir(), path.join(f.root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir'); m.evidence[0].path = 'outside/report.json'; }
      input.manifestBytes = Buffer.from(JSON.stringify(m));
    }
    const r = evaluate(input); assert.equal(r.decision, 'BLOCKED'); assert.ok(r.problems.some(x => x.startsWith('evidence ')));
  });
});
test('wrong candidate, dirty source and stale report are blocked', async t => {
  for (const kind of ['head', 'dirty', 'report']) await t.test(kind, t => {
    const f = fixture(t); if (kind === 'report') f.report.candidateCommit = 'c'.repeat(40);
    const input = f.input(); if (kind === 'head') input.actualCommit = 'd'.repeat(40); if (kind === 'dirty') input.dirty = true;
    assert.equal(evaluate(input).decision, 'BLOCKED');
  });
});
test('required fail, skip, flaky and zero denominators never become a PASS report', async t => {
  for (const kind of ['fail', 'skip', 'flaky', 'zero', 'coverage']) await t.test(kind, t => {
    const f = fixture(t);
    if (kind === 'fail') f.report.results.execution.failed = 1;
    if (kind === 'skip') f.report.results.execution.unresolvedSkips = 1;
    if (kind === 'flaky') f.report.results.execution.flaky = 1;
    if (kind === 'zero') f.report.results.execution.total = f.report.results.execution.passed = 0;
    if (kind === 'coverage') f.report.results.coverage = Object.fromEntries(['lines', 'branches', 'statements', 'functions'].map(name => [name, { total: 0, covered: 0 }]));
    const result = evaluate(f.input()); assert.equal(result.decision, 'BLOCKED'); assert.equal(result.verifiedEvidence.length, 0);
  });
});
test('failed gates and open defects produce NO_GO even when approvals or other evidence are missing', t => {
  const f = fixture(t); f.manifest.gates[0].status = 'FAIL'; const input = f.input(); input.approvals = null;
  assert.equal(evaluate(input).decision, 'NO_GO');
  f.manifest.gates[0].status = 'PASS'; f.manifest.openConfirmedFindings.push({ id: 'synthetic-P4' });
  assert.equal(evaluate(f.input()).decision, 'NO_GO');
});
test('pending profile, lowered thresholds, unapproved N/A and NOT_RUN are blocked', async t => {
  for (const kind of ['pending', 'threshold', 'na', 'notrun']) await t.test(kind, t => {
    const f = fixture(t);
    if (kind === 'pending') f.profile.state = 'PROPOSED_PENDING_OWNER_APPROVAL';
    if (kind === 'threshold') f.profile.thresholds.coverage.branches = 89;
    if (kind === 'na') f.manifest.gates[0].status = 'N/A';
    if (kind === 'notrun') f.manifest.gates[0].status = 'NOT_RUN';
    assert.equal(evaluate(f.input()).decision, 'BLOCKED');
  });
});
test('only externally approved N/A with exact reference is accepted', t => {
  const f = fixture(t); f.manifest.gates[0].status = 'N/A'; f.manifest.gates[0].approvalReference = 'synthetic-exclusion';
  f.trust.approvedNotApplicable = { Q01: 'synthetic-exclusion' };
  assert.equal(evaluate(f.input()).decision, 'STRICT_PASS');
  f.manifest.gates[0].approvalReference = 'different'; assert.equal(evaluate(f.input()).decision, 'BLOCKED');
});
test('missing, tampered and self-approved signoffs are rejected', async t => {
  for (const kind of ['missing', 'signature', 'stale', 'same-key', 'same-subject', 'author', 'untrusted-profile']) await t.test(kind, t => {
    const f = fixture(t), input = f.input({ resign: kind !== 'stale' });
    if (kind === 'missing') input.trust = null;
    if (kind === 'signature') input.approvals.approvals[0].signatureBase64 = Buffer.alloc(64).toString('base64');
    if (kind === 'same-key') input.trust.authorities.reviewer.fixture.publicKeyPem = input.trust.authorities.owner.fixture.publicKeyPem;
    if (kind === 'same-subject') input.trust.authorities.reviewer.fixture.subject = input.trust.authorities.owner.fixture.subject;
    if (kind === 'author') input.trust.authorities.reviewer.fixture.subject = f.manifest.producer;
    if (kind === 'untrusted-profile') input.trust.approvedProfileSha256 = '0'.repeat(64);
    assert.equal(evaluate(input).decision, 'BLOCKED');
  });
});
test('malformed top-level input cannot throw or silently pass', t => {
  const f = fixture(t), input = f.input(); input.manifestBytes = Buffer.from('null'); assert.equal(evaluate(input).decision, 'BLOCKED');
  input.manifestBytes = Buffer.from('{oops'); assert.equal(evaluate(input).decision, 'BLOCKED');
});
test('existing verified external approvals can satisfy signoff without creating user signing keys', t => {
  const f = fixture(t), input = f.input();
  input.approvals = null; delete input.trust.authorities;
  input.trust.verifiedSignoffs = Object.fromEntries(['owner', 'reviewer'].map(role => [role, { subject: 'external-unit-' + role, reference: 'SYNTHETIC VERIFIED RECEIPT ONLY', manifestSha256: sha256(input.manifestBytes), profileSha256: sha256(input.profileBytes), candidateCommit: input.actualCommit }]));
  assert.equal(evaluate(input).decision, 'STRICT_PASS');
  input.trust.verifiedSignoffs.owner.manifestSha256 = '0'.repeat(64);
  assert.equal(evaluate(input).decision, 'BLOCKED');
});

test('coverage gates cannot substitute execution-only or unrelated report kinds', async t => {
  for (const [gate, key] of [['Q08', 'coverage'], ['Q09', 'tierACoverage'], ['Q10', 'changedCoverage']]) await t.test(gate, t => {
    const f = fixture(t); delete f.report.results[key];
    const result = evaluate(f.input());
    assert.equal(result.decision, 'BLOCKED');
    assert.ok(result.problems.some(message => message.startsWith(gate + ':') && message.includes(key)));
  });
});

test('coverage checks apply the actual approved thresholds, including stricter profiles', async t => {
  for (const [group, metric, threshold] of [['coverage', 'lines', 96], ['coverage', 'branches', 91], ['changedCoverage', 'lines', 96], ['changedCoverage', 'branches', 91]]) await t.test(group + '.' + metric, t => {
    const f = fixture(t); f.profile.thresholds[group][metric] = threshold;
    const result = evaluate(f.input());
    assert.equal(result.decision, 'BLOCKED');
    assert.ok(result.problems.some(message => message.includes(group) && message.includes(metric)));
    f.report.results[group][metric].covered = threshold;
    assert.equal(evaluate(f.input()).decision, 'STRICT_PASS');
  });
});

test('typed coverage evidence rejects malformed groups, partial Tier A, and changed-code undercoverage', async t => {
  for (const kind of ['null', 'false', 'array', 'tier-a-partial', 'changed-below', 'fractional-count', 'missing-metric']) await t.test(kind, t => {
    const f = fixture(t);
    if (kind === 'null') f.report.results.coverage = null;
    if (kind === 'false') f.report.results.tierACoverage = false;
    if (kind === 'array') f.report.results.changedCoverage = [];
    if (kind === 'tier-a-partial') f.report.results.tierACoverage.branches.covered = 99;
    if (kind === 'changed-below') f.report.results.changedCoverage.branches.covered = 89;
    if (kind === 'fractional-count') f.report.results.tierACoverage.lines.total = 100.5;
    if (kind === 'missing-metric') delete f.report.results.tierACoverage.functions;
    const result = evaluate(f.input());
    assert.equal(result.decision, 'BLOCKED');
  });
});

test('impossible percentage policies and fractional property-case counts fail closed', async t => {
  for (const kind of ['coverage-over-100', 'mutation-over-100', 'inventory-over-100', 'fractional-cases']) await t.test(kind, t => {
    const f = fixture(t);
    if (kind === 'coverage-over-100') f.profile.thresholds.coverage.lines = 101;
    if (kind === 'mutation-over-100') f.profile.thresholds.mutation.tierAPercent = 101;
    if (kind === 'inventory-over-100') f.profile.thresholds.inventoryClassifiedPercent = 101;
    if (kind === 'fractional-cases') f.profile.thresholds.criticalPropertyCases = 1000.5;
    assert.equal(evaluate(f.input()).decision, 'BLOCKED');
  });
});

test('malformed coverage-gate evidence ID lists are blocked without throwing', async t => {
  for (const value of [null, 'unit-report', { id: 'unit-report' }]) await t.test(JSON.stringify(value), t => {
    const f = fixture(t); f.manifest.gates.find(gate => gate.id === 'Q08').evidenceIds = value;
    assert.equal(evaluate(f.input()).decision, 'BLOCKED');
  });
});

test('Q07 cannot substitute absent or malformed execution counts with coverage-only evidence', async t => {
  for (const kind of ['absent', 'null', 'false', 'array']) await t.test(kind, t => {
    const f = fixture(t);
    if (kind === 'absent') delete f.report.results.execution;
    if (kind === 'null') f.report.results.execution = null;
    if (kind === 'false') f.report.results.execution = false;
    if (kind === 'array') f.report.results.execution = [];
    const result = evaluate(f.input());
    assert.equal(result.decision, 'BLOCKED');
    assert.ok(result.problems.some(message => message.startsWith('Q07:') && message.includes('execution')));
  });
});
