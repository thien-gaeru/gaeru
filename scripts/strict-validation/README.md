# Isolated strict validation fixtures

These are test tools, not production entry points. They never accept a production connection string. All application credentials are removed from child environments; the native fixture creates its own PostgreSQL cluster on a high loopback port. Product source is never rewritten by the mutation preloader.

## Upload and financial state models

```sh
node --require ./scripts/strict-validation/loopback-guard.cjs --test --test-reporter=tap test/strict-validation-upload-boundaries.test.cjs test/strict-validation-loyalty-state-model.test.cjs
```

The upload fixture uses real HTTP and filesystem writes, aborts, closes, failed promotion, content preservation and cleanup. Windows verifies the actual requested chmod contract. The Unix branch additionally verifies the physical final mode. Running on Windows does not satisfy Unix permissions validation.

The financial fixture runs deterministic seeds1–1000. Each seed executes9 operations and reconciles its independent balance/spend/earned model and the persisted ledger after every operation. Each operation/invariant has1000 cases. Quotient/remainder arithmetic is the earning oracle, independently of production BigInt multiplication. Replay, insufficient balance, refund replay and explicit transaction cancellation must not introduce duplicate ledger events or alter balances. This is a bounded state model, not exhaustive proof.

## Original directed mutation corpus

```sh
node scripts/strict-validation/run-directed-mutation.cjs --output=/fresh/evidence/mutation --minimum=95 --equivalence=/evidence/U05-equivalence-review.json
```

The same original10 mutations remain visible. A timeout, unapplied edit, setup error or non-assertion error is not counted as a kill. An equivalent can affect the strict denominator only with an independent review matching the current source hash and an actually surviving mutation. Raw results retain all10 cases. The report explicitly marks global/module-complete mutation coverage NOT_RUN. A threshold pass for this sample cannot satisfy the entire project mutation gate.

## Native PostgreSQL19 lock/state races

```sh
node scripts/strict-validation/run-native-interleavings.cjs --iterations=100 --output=/fresh/evidence/native --pg-bin=/usr/lib/postgresql/19/bin --port=55481
```

Output must not exist. PostgreSQL must run as a non-root user. The fixture records executable versions/arguments/control outputs, source hashes, settings, each contested native lock observed through pg_blocking_pids, final state and graceful shutdown. It runs100 scenarios per family: last-unit stock reservation; duplicate checkout idempotency; synthetic signed VNPAY callbacks; password reset single use. Actual final route handlers and transaction functions execute against native PostgreSQL. Middleware, HTTP sessions/roles, real provider acceptance, crash recovery and other schedules remain separate checks. fsync and synchronous_commit remain on.

Windows defaults to `C:/Program Files/PostgreSQL/19/bin`. No Docker or Windows subsystem feature is required locally.

For ephemeral Linux CI, the official `postgres:19` image can supply the PostgreSQL binaries and non-root postgres user. Mount the already installed Node26 tool directory read-only at `/opt/node26`, the checkout read-only at `/repo`, and a fresh writable parent directory owned by the container's postgres user at `/evidence`. Invoke the Node binary directly:

```sh
docker run --rm --user postgres --workdir /repo \
  --entrypoint /opt/node26/bin/node \
  --mount type=bind,src="$PWD",dst=/repo,readonly \
  --mount type=bind,src="$NODE26_HOME",dst=/opt/node26,readonly \
  --mount type=bind,src="$EVIDENCE_PARENT",dst=/evidence \
  --env NODE_PATH=/repo/node_modules \
  postgres:19 /repo/scripts/strict-validation/run-native-interleavings.cjs \
  --iterations=100 --output=/evidence/native --pg-bin=/usr/lib/postgresql/19/bin --port=55481
```

This Linux container command is preparation until an actual CI run produces its receipt. Use a fresh CI checkout with no `.env` files. If git is unavailable inside the image, the fixture records that limitation; preserve the verified outer CI commit alongside the content hashes. Do not replace an unavailable Linux execution with a Windows PASS label.
