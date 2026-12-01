# Strict evidence decision

`evaluate.cjs` validates evidence identity and authorized signoff for Q01–Q26. It does **not** create test results, approve scope, judge whether a reviewer actually read all code, or deploy anything. A unit fixture passing this evaluator is not GAERU passing the master plan.

```sh
node --test scripts/strict-gates/evaluate.test.cjs
node scripts/strict-gates/evaluate.cjs --repo=/checkout --manifest=/evidence/manifest.json --profile=/checkout/docs/quality/acceptance-profile.json --evidence-root=/evidence --trust-store=/protected/gaeru-policy.json --approvals=/evidence/approvals.json --output=/evidence/decision.json
```

Exit 0 means the supplied signed release decision meets this integrity contract; exit 1 is NO_GO (confirmed failures/open findings); exit 2 is BLOCKED (missing or invalid evidence/approval). **The current profile records the owner's partial criteria approval on 2026-11-30. Missing inputs and final release signoff remain pending; criteria approval is not release approval. A complete protected policy and verified release signoffs are still required, so the whole-project decision remains blocked.**

The external trust store is an operator-managed trust root, outside the candidate checkout, configured independently of untrusted pull requests. It pins the approved profile SHA-256 and master-plan SHA-256. Existing verified owner/reviewer approvals can be enrolled as `verifiedSignoffs` below; the optional Ed25519 adapter also supports existing signing identities. Users are **not required to create signing keys or repeat an already granted approval**. No production key generation, secret input or self-approval helper is provided. OS access control, real reviewer independence, protected CI and real identity enrollment remain administrative requirements, not claims made by this script. Never run candidate-supplied code with private signing keys or production secrets. This gate-approval adapter does not satisfy artifact provenance Q18 by itself.

Manifest schema 1 has `producer`, `candidate.commit`, `candidate.artifact.{path,sha256}`, `masterPlanSha256`, `profileSha256`, `evidence[]`, exactly 26 `gates[]`, and explicit arrays `openConfirmedFindings`, `untriagedFindings`, `counterexamples`. Each gate has `id`, `status`, `reason`; PASS requires nonempty `evidenceIds` referencing PASS reports. N/A also requires an exact `approvalReference` in the protected policy's `approvedNotApplicable` map. FAIL, BLOCKED and NOT_RUN remain visible. A signed risk acceptance does not erase an open defect from STRICT.

Each evidence item has unique `id`, relative `path`, exact `sha256`. Linked JSON reports require `schemaVersion:1`, `candidateCommit`, `status`, nonempty `scope`, `tool.{name,version}` and nonempty `results`. **Q07 PASS requires a linked PASS report with `results.execution` counts.** A present execution group must be an object with positive integer `total`, `passed===total`, `failed:0`, `unresolvedSkips:0`, `flaky:0`; `null`, `false`, arrays or absence cannot substitute coverage-only evidence for Q07. These counters do not establish that the complete mandatory test inventory was executed; independent scope review still applies. Supplementary raw logs should be linked from a report, not masquerade as a PASS report.

Coverage gates require their own linked PASS report kind; an execution-only report cannot satisfy them. Each metric below is `{covered, total}` with safe integer counts, a positive denominator and `0 <= covered <= total`:

| Gate | Required report field | Required metrics and minimum percentages |
|---|---|---|
| Q08 | `results.coverage` | lines/statements/functions 95%, branches 90% |
| Q09 | `results.tierACoverage` | reachable Tier A lines/branches/functions 100% |
| Q10 | `results.changedCoverage` | changed lines 95%, changed branches 90% |

These are fixed minima: the evaluator applies the **higher actual approved profile threshold** when the approved policy requires more. Percentage thresholds above 100 and noninteger property/concurrency case budgets are invalid. A present coverage group must be an object with every required metric; `null`, `false`, arrays or omitted metrics cannot bypass checks. Zero denominators do not become 100%; applicability still needs explicit authorized handling.

The typed counts check does **not** prove that the denominator covers every maintained/testable file, every reachable Tier A path, or the complete change set. It does not prove test-oracle correctness, exclusion approval, per-module mutation completion or reviewer independence in the real world. The independent reviewer must verify those scope bindings, source mappings and raw reports before approving; Q03/Q04/Q09/Q11–Q26 still need their semantic verifiers. Synthetic unit fixtures declare fabricated counts only to test this contract and are never GAERU coverage or release acceptance.

All report bytes and artifact bytes must remain beneath the evidence root; traversal, symlink escape, stale SHA, foreign candidate, duplicate/unknown/missing gate, empty result, mandatory skip, lowered fixed threshold, and dirty candidate block acceptance. This version conservatively requires exact RC reports; reuse of earlier unchanged component evidence requires an independently reviewed adapter and is not silently accepted.

An enrolled approval has `verifiedSignoffs.owner` and `verifiedSignoffs.reviewer`, each `{subject,reference,manifestSha256,profileSha256,candidateCommit}`. The trusted operator must verify the actual chat/review/environment source and exact approval scope before enrolling it. A reference fabricated by candidate code is not a verified receipt. Criteria approval is not release signoff. These records are protected policy inputs, never accepted from the candidate manifest.

The optional signing trust store schema is `{schemaVersion:1, policyId, masterPlanSha256, approvedProfileSha256, authorities:{owner:{KEY_ID:{subject,publicKeyPem}},reviewer:{KEY_ID:{subject,publicKeyPem}}}, approvedNotApplicable:{}}`. Approval JSON is `{schemaVersion:1, approvals:[{role,keyId,manifestSha256,signatureBase64},...]}` with exactly one owner and reviewer signature. Each signs these UTF-8 bytes (including the final newline):

```text
GAERU_STRICT_GATE_APPROVAL_V1
<sha256 of exact manifest bytes>
<sha256 of exact approved profile bytes>
<master plan sha256>
```

Every semantic gate decision and evidence hash is consequently bound to the exact manifest and candidate artifact. The authorized reviewer must validate the actual reports and complete mandatory denominator before signing; a list of self-reported PASS strings is insufficient evidence.
