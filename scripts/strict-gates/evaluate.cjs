'use strict';
// Evidence integrity and authorized signoff, not an oracle for test correctness.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const GATES = Array.from({ length: 26 }, (_, i) => 'Q' + String(i + 1).padStart(2, '0'));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const signaturePayload = (manifestBytes, profileBytes, masterPlanSha256) => Buffer.from(
  `GAERU_STRICT_GATE_APPROVAL_V1\n${sha256(manifestBytes)}\n${sha256(profileBytes)}\n${masterPlanSha256}\n`
);
function containedFile(root, relative) {
  if (!nonempty(relative) || path.isAbsolute(relative) || relative.includes('\\') || relative.split('/').some(x => x === '..' || x === '.' || !x)) throw Error('invalid relative evidence path');
  const realRoot = fs.realpathSync(root);
  const real = fs.realpathSync(path.join(realRoot, relative));
  const rel = path.relative(realRoot, real);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || !fs.statSync(real).isFile()) throw Error('evidence path escapes root or is not a file');
  return fs.readFileSync(real);
}
function evaluate({ manifestBytes, profileBytes, trust, approvals, evidenceRoot, actualCommit, dirty }) {
  const problems = [], verifiedEvidence = [], statuses = {};
  const block = message => problems.push(message);
  let manifest, profile;
  try { manifest = JSON.parse(manifestBytes); profile = JSON.parse(profileBytes); }
  catch { return { decision: 'BLOCKED', problems: ['invalid manifest/profile JSON'], gateStatuses: {}, verifiedEvidence: [] }; }
  if (!object(manifest) || !object(profile)) return { decision: 'BLOCKED', problems: ['manifest/profile must be objects'], gateStatuses: {}, verifiedEvidence: [] };
  if (manifest.schemaVersion !== 1 || profile.schemaVersion !== 1) block('unsupported manifest/profile schema');
  if (!commit(actualCommit) || !commit(manifest.candidate?.commit) || manifest.candidate.commit !== actualCommit) block('candidate commit does not match checked-out HEAD');
  if (dirty !== false) block('source must be a clean committed candidate');
  if (profile.state !== 'APPROVED') block('acceptance profile is not approved');
  if (!nonempty(manifest.producer)) block('manifest producer identity missing');
  if (!object(trust) || trust.schemaVersion !== 1 || !nonempty(trust.policyId)) block('external trusted approval policy missing/invalid');
  if (!hash(manifest.masterPlanSha256) || manifest.masterPlanSha256 !== profile.masterPlanSha256 || manifest.masterPlanSha256 !== trust?.masterPlanSha256) block('master plan identity does not match trusted policy');
  if (sha256(profileBytes) !== trust?.approvedProfileSha256 || manifest.profileSha256 !== trust?.approvedProfileSha256) block('profile bytes are not pinned by trusted approval policy');
  if (!Array.isArray(profile.mandatoryGates) || profile.mandatoryGates.length !== 26 || GATES.some(id => !profile.mandatoryGates.includes(id))) block('approved profile must preserve all Q01-Q26 gates');
  const minima = { inventoryClassifiedPercent: 100, firstPartyReviewPercent: 100, mandatoryRequirementPassPercent: 100, mandatoryTestPassPercent: 100, tierAReachableCoveragePercent: 100, criticalPropertyCases: 1000, highRiskValidationCases: 10000, highRiskConcurrencyInterleavings: 100 };
  for (const [name, minimum] of Object.entries(minima)) {
    const value = profile.thresholds?.[name], percentage = name.endsWith('Percent');
    if (!Number.isFinite(value) || value < minimum || (percentage ? value > 100 : !Number.isSafeInteger(value))) block('profile invalid/lowers/misses fixed threshold: ' + name);
  }
  for (const [group, metrics] of Object.entries({ coverage: { lines: 95, statements: 95, branches: 90, functions: 95 }, changedCoverage: { lines: 95, branches: 90 }, mutation: { globalModulePercent: 85, tierAPercent: 95 } })) {
    for (const [metric, minimum] of Object.entries(metrics)) if (!Number.isFinite(profile.thresholds?.[group]?.[metric]) || profile.thresholds[group][metric] < minimum || profile.thresholds[group][metric] > 100) block('profile invalid/lowers/misses fixed threshold: ' + group + '.' + metric);
  }
  if (profile.thresholds?.mandatoryUnresolvedSkips !== 0 || profile.thresholds?.openConfirmedReleaseDefects !== 0 || profile.thresholds?.mutation?.timeoutCountsAsKilled !== false || profile.thresholds?.mutation?.equivalentRequiresIndependentApproval !== true) block('profile weakens strict skip/defect/mutation policy');
  for (const key of ['openConfirmedFindings', 'untriagedFindings', 'counterexamples']) {
    if (!Array.isArray(manifest[key])) block(key + ' list missing');
  }
  const entries = Array.isArray(manifest.evidence) ? manifest.evidence : [];
  if (!Array.isArray(manifest.evidence)) block('evidence registry missing');
  const byId = new Map();
  for (const item of entries) {
    if (!object(item) || !nonempty(item.id) || byId.has(item.id)) { block('invalid/duplicate evidence ID'); continue; }
    byId.set(item.id, null);
    try {
      if (!hash(item.sha256)) throw Error('missing SHA-256');
      const bytes = containedFile(evidenceRoot, item.path);
      if (sha256(bytes) !== item.sha256) throw Error('SHA-256 mismatch');
      const report = JSON.parse(bytes);
      if (!object(report) || report.schemaVersion !== 1 || report.candidateCommit !== actualCommit || !nonempty(report.scope) || !nonempty(report.tool?.name) || !nonempty(report.tool?.version)) throw Error('report schema, commit, scope or tool identity missing/stale');
      if (!['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(report.status)) throw Error('invalid report status');
      if (!object(report.results) || Object.keys(report.results).length === 0) throw Error('empty report results');
      if (report.status === 'PASS' && Object.hasOwn(report.results, 'execution')) {
        const e = report.results.execution;
        if (!object(e)) throw Error('execution counts must be an object');
        if (!Number.isSafeInteger(e.total) || e.total <= 0 || e.passed !== e.total || e.failed !== 0 || e.unresolvedSkips !== 0 || e.flaky !== 0) throw Error('PASS cannot contain empty, failed, skipped or flaky mandatory execution');
      }
      // Counts validate the declared report kind; complete source/branch scope
      // and test oracles still require the independent semantic review.
      const coverageContracts = {
        coverage: { lines: 95, statements: 95, branches: 90, functions: 95 },
        tierACoverage: { lines: 100, branches: 100, functions: 100 },
        changedCoverage: { lines: 95, branches: 90 }
      };
      for (const [kind, minima] of Object.entries(coverageContracts)) {
        if (report.status !== 'PASS' || !Object.hasOwn(report.results, kind)) continue;
        const counts = report.results[kind];
        if (!object(counts)) throw Error('coverage counts must be an object: ' + kind);
        for (const [metric, minimum] of Object.entries(minima)) {
          const configured = kind === 'tierACoverage' ? profile.thresholds?.tierAReachableCoveragePercent : profile.thresholds?.[kind]?.[metric];
          const threshold = Number.isFinite(configured) ? Math.max(minimum, configured) : minimum;
          const row = counts[metric];
          if (!object(row) || !Number.isSafeInteger(row.total) || row.total <= 0 || !Number.isSafeInteger(row.covered) || row.covered < 0 || row.covered > row.total || row.covered / row.total * 100 < threshold) throw Error('coverage counts missing/below approved threshold: ' + kind + '.' + metric);
        }
      }
      byId.set(item.id, report);
      verifiedEvidence.push({ id: item.id, sha256: item.sha256, status: report.status, scope: report.scope });
    } catch (error) { block('evidence ' + item.id + ': ' + error.message); }
  }
  const gates = Array.isArray(manifest.gates) ? manifest.gates : [];
  if (gates.length !== 26) block('exactly 26 gate records required');
  for (const gate of gates) {
    if (!object(gate) || !GATES.includes(gate.id) || Object.hasOwn(statuses, gate.id)) { block('unknown/duplicate gate'); continue; }
    statuses[gate.id] = gate.status;
    if (!['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN', 'N/A'].includes(gate.status)) block(gate.id + ': invalid status');
    if (!nonempty(gate.reason)) block(gate.id + ': rationale missing');
    if (gate.status === 'PASS') {
      if (!Array.isArray(gate.evidenceIds) || gate.evidenceIds.length === 0) block(gate.id + ': PASS requires evidence');
      else for (const id of gate.evidenceIds) if (byId.get(id)?.status !== 'PASS') block(gate.id + ': missing/non-PASS evidence ' + id);
      if (gate.id === 'Q07' && (!Array.isArray(gate.evidenceIds) || !gate.evidenceIds.some(id => object(byId.get(id)?.results?.execution)))) block('Q07: PASS requires linked execution counts');
      const requiredCoverage = { Q08: 'coverage', Q09: 'tierACoverage', Q10: 'changedCoverage' }[gate.id];
      if (requiredCoverage && (!Array.isArray(gate.evidenceIds) || !gate.evidenceIds.some(id => object(byId.get(id)?.results?.[requiredCoverage])))) block(gate.id + ': PASS requires linked ' + requiredCoverage + ' counts');
    }
    if (gate.status === 'N/A' && (!nonempty(gate.approvalReference) || trust?.approvedNotApplicable?.[gate.id] !== gate.approvalReference)) block(gate.id + ': N/A is not explicitly approved in trusted policy');
  }
  for (const id of GATES) if (!Object.hasOwn(statuses, id)) block(id + ': gate missing');
  try {
    const artifact = manifest.candidate?.artifact;
    if (!hash(artifact?.sha256) || sha256(containedFile(evidenceRoot, artifact.path)) !== artifact.sha256) throw Error('artifact bytes/digest mismatch');
  } catch (error) { block('release artifact: ' + error.message); }
  const signed = new Map();
  for (const role of ['owner', 'reviewer']) {
    try {
      // Existing verified chat/review/environment approvals may be enrolled by
      // the trusted operator. Users are not required to create signing keys.
      const enrolled = trust?.verifiedSignoffs?.[role];
      if (enrolled) {
        if (!nonempty(enrolled.subject) || !nonempty(enrolled.reference) || enrolled.manifestSha256 !== sha256(manifestBytes) || enrolled.profileSha256 !== sha256(profileBytes) || enrolled.candidateCommit !== actualCommit) throw Error('external approval receipt missing identity/reference or bound to different decision');
        if (role === 'reviewer' && enrolled.subject === manifest.producer) throw Error('reviewer cannot approve their own manifest');
        signed.set(role, { subject: enrolled.subject, key: null });
        continue;
      }
      const matches = approvals?.approvals?.filter(a => a.role === role) || [];
      if (approvals?.schemaVersion !== 1 || matches.length !== 1) throw Error('exactly one approval required');
      const a = matches[0], authority = trust?.authorities?.[role]?.[a.keyId];
      if (!nonempty(authority?.subject) || !nonempty(authority.publicKeyPem) || a.manifestSha256 !== sha256(manifestBytes)) throw Error('untrusted identity or stale approval');
      if (role === 'reviewer' && authority.subject === manifest.producer) throw Error('reviewer cannot approve their own manifest');
      const key = crypto.createPublicKey(authority.publicKeyPem);
      if (key.asymmetricKeyType !== 'ed25519' || !nonempty(a.signatureBase64)) throw Error('Ed25519 signature required');
      const signature = Buffer.from(a.signatureBase64, 'base64');
      if (signature.toString('base64') !== a.signatureBase64 || signature.length !== 64 || !crypto.verify(null, signaturePayload(manifestBytes, profileBytes, manifest.masterPlanSha256), key, signature)) throw Error('invalid signature');
      signed.set(role, { subject: authority.subject, key: key.export({ type: 'spki', format: 'der' }).toString('base64') });
    } catch (error) { block(role + ' signoff: ' + error.message); }
  }
  if (signed.size === 2 && (signed.get('owner').subject === signed.get('reviewer').subject || (signed.get('owner').key && signed.get('owner').key === signed.get('reviewer').key))) block('owner and independent reviewer identities must be distinct');
  const confirmedFailures = gates.some(g => g?.status === 'FAIL') || ['openConfirmedFindings', 'untriagedFindings', 'counterexamples'].some(k => Array.isArray(manifest[k]) && manifest[k].length > 0);
  const pending = gates.some(g => ['BLOCKED', 'NOT_RUN'].includes(g?.status));
  const decision = confirmedFailures ? 'NO_GO' : problems.length || pending ? 'BLOCKED' : 'STRICT_PASS';
  return { decision, candidateCommit: manifest.candidate?.commit || null, manifestSha256: sha256(manifestBytes), profileSha256: sha256(profileBytes), problems, gateStatuses: statuses, verifiedEvidence, authorizedSignoffs: [...signed.keys()], automaticDeploy: false };
}
if (require.main === module) {
  const args = process.argv.slice(2), options = {};
  for (const arg of args) {
    const match = /^--(repo|manifest|profile|evidence-root|trust-store|approvals|output)=(.+)$/.exec(arg);
    if (!match || Object.hasOwn(options, match[1])) throw Error('Use unique --name=value arguments; see README');
    options[match[1]] = match[2];
  }
  let result;
  try {
    for (const key of ['repo', 'manifest', 'profile', 'evidence-root']) if (!options[key]) throw Error('missing --' + key);
    const repo = fs.realpathSync(options.repo);
    let trust = null;
    if (options['trust-store']) {
      const real = fs.realpathSync(options['trust-store']), rel = path.relative(repo, real);
      if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) throw Error('trust store must be outside the candidate repository');
      trust = JSON.parse(fs.readFileSync(real));
    }
    const git = args => cp.execFileSync('git', ['-c', 'safe.directory=' + repo.replaceAll('\\', '/'), '-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
    result = evaluate({ manifestBytes: fs.readFileSync(options.manifest), profileBytes: fs.readFileSync(options.profile), trust, approvals: options.approvals ? JSON.parse(fs.readFileSync(options.approvals)) : null, evidenceRoot: options['evidence-root'], actualCommit: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain']).length !== 0 });
  } catch (error) { result = { decision: 'BLOCKED', problems: [error.message], automaticDeploy: false }; }
  result.generatedUTC = new Date().toISOString();
  const json = JSON.stringify(result, null, 2) + '\n';
  if (options.output) fs.writeFileSync(options.output, json);
  else process.stdout.write(json);
  process.exitCode = result.decision === 'STRICT_PASS' ? 0 : result.decision === 'NO_GO' ? 1 : 2;
}
module.exports = { evaluate, GATES, sha256, signaturePayload };
