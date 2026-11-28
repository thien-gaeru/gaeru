# GAERU API Versioning & Deprecation Policy

## 1. Compatibility & Evolution Rules
- Current API surface under `/api/*` is governed by `docs/openapi.yaml` (contract version `1.0.0`).
- **Additive changes** (new optional JSON fields, new endpoints, new optional headers) are backwards-compatible and ship in minor revisions without changing URL prefixes.
- **Breaking changes** (removing fields, changing field types, tightening mandatory request parameters) require either:
  1. A versioned path prefix (`/api/v2/...`) with parallel support for at least 1 full release cycle, OR
  2. An expand-and-contract migration window with explicit deprecation headers.

## 2. Deprecation Signaling
- Deprecated behaviors (such as legacy query-string capability tokens on `GET /api/rma/:rmaNumber?token=...` and `GET /api/shipping/tracking/:orderNumber?token=...`) emit:
  - `X-GAERU-Deprecation`: human-readable migration guidance
  - `Referrer-Policy: no-referrer` (preventing token leakage via `Referer` headers during migration)
- Clients MUST migrate to the replacement `POST` body or `Authorization: Bearer` / `X-RMA-Token` / `X-Tracking-Token` header contracts before legacy query support is retired.

## 3. Correlation & Error Contract
- Every HTTP response includes `X-Request-Id` and W3C `traceparent` headers.
- All `500 Internal Server Error` JSON responses return a generic Vietnamese error message plus `requestId` and NEVER expose raw SQL, stack traces, or internal driver messages.
