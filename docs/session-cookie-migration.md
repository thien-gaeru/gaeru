# Session cookie policy and migration

Production sessions use `__Host-gaeru.sid`, with `Secure`, `HttpOnly`, `Path=/`,
`SameSite=Lax`, and no `Domain` attribute. The `__Host-` name therefore remains
host-only. Development/test HTTP keeps `gaeru.sid` with the existing
`secure: "auto"` behavior. The session store, signing secret and eight-hour
cookie lifetime are unchanged.

## Existing clients

Production reads only the prefixed session cookie. An old `gaeru.sid` or
`connect.sid` is not copied into, or accepted as a fallback for, the new cookie.
Clients with only a legacy cookie must sign in again and obtain a fresh CSRF
token. On HTTPS session-bearing requests, legacy cookies are expired only when
the request actually contains them. A valid new cookie continues to work when
a stale legacy cookie accompanies it.

This change does not enumerate or destroy existing session-store records. They
retain the store's ordinary expiration policy; the cookie-name migration must
not be described as secret rotation or revocation of every stored session ID.

Admin logout destroys the session and expires the selected cookie. GIS logout
regenerates the session and expires that cookie. Customer logout regenerates
and saves a new anonymous session and CSRF token under the selected cookie
name. All cookie expiration calls use the same host/path and production Secure
policy as the session middleware.

## Release and verification

Use a coordinated release so workers agree on the cookie name. Account for
one-time sign-in prompts; a rollback to older code also restores that code's
legacy-cookie acceptance policy. Do not enable legacy-cookie fallback to hide
these prompts. HTTPS termination must continue to send protocol information
through the existing trusted-proxy boundary.

`test/strict-session-cookie.integration.test.js` exercises real `createApp`,
PGlite, session middleware and a synthetic session store over loopback:

- prefixed attributes and continued use through a trusted HTTPS-proxy fixture;
- no production cookie on direct HTTP or an untrusted-peer HTTPS-header fixture;
- local HTTP login and CSRF compatibility;
- legacy-session rejection and cleanup without invalidating a valid new cookie;
- session/CSRF rotation, failed CSRF writes, logout and old-session replay;
- Google redirect using a locally signed synthetic token/verifier, followed by
  customer logout and session replay checks.

These are isolated protocol/integration tests. They do not claim an external
Google sign-in, real browser cookie-policy acceptance or production TLS test.
