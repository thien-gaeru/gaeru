# Whole-project STRICT evidence

The master plan remains authoritative. This directory adds a proposed/partially approved acceptance profile, candidate requirements and explicit trust-boundary discovery. It is not a release approval or a completed review ledger.

Install root dependencies with `npm ci --ignore-scripts` and the private inventory tool with `npm ci --ignore-scripts --prefix scripts/strict-inventory`. `npm run test:quality` verifies the evidence evaluator, AST inventory and real synthetic OpenPGP envelope regressions. `npm test` remains the application suite; both suites are mandatory for this candidate. The repository's `lint`/`typecheck` commands are its declared syntax/export checks, not a claim of complete static type soundness.

Generate tracked-file, function, Express/raw-admin route and worker discovery:

```sh
node scripts/strict-inventory/inventory.cjs --root . --out /fresh/evidence/inventory
node scripts/generate-sbom.js /fresh/evidence/locked.cdx.json
node scripts/generate-sbom.js /fresh/evidence/observed-local.cdx.json --include-installed
```

The registry lists current working-byte hashes and index blobs separately. Commit and freeze the complete candidate before final acceptance runs. Every automatically indexed row starts NOT_RUN/NOT_REVIEWED. Candidate test-name matches are discovery pointers only. `OTHER` classification still needs an explicit source/vendor/generated/binary/disposition review; it is not a coverage exclusion. Requirements and route matrices must be reconciled with owner-approved business contracts, actual test assertions and the frozen denominator.

The SBOM inventories all locked platform variants, dependency edges, isolated build-tool locks, observed installed license notices and Sharp bundle-reported native versions. Lock-only, local installed and actual target inventories are distinct. Schema validity does not establish complete runtime inventory, vulnerability triage, legal acceptance or trusted provenance.

See `scripts/strict-validation/README.md` for bounded financial models, directed mutation and disposable native PostgreSQL races. These samples do not prove all modules/properties/schedules. See `scripts/strict-gates/README.md` for fail-closed evidence decisions. Owner criteria approval must never be promoted into owner release signoff.

`.github/workflows/strict-evidence.yml` prepares isolated Linux quality-tool/native-lock/DAC jobs with pinned Node26.13.1, upstream action commits and a pinned PostgreSQL19.0 Linux image digest. This workflow's existence is NOT_RUN until a successful execution receipt exists. It neither deploys nor marks the whole project STRICT_PASS. It complements, and does not replace, the normal full test/security CI.

Do not supply production credentials or run acceptance load, fuzz, security, chaos, restore or provider transactions against production. Representative staging/provider evidence, full first-party review, complete coverage/mutation denominators, approved physical/manual accessibility targets and real release approvals remain separate mandatory obligations.
