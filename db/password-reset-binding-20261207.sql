-- ACC-03: Bind customer password-reset tokens to issued email, security version,
-- and credential fingerprint so concurrent contact/password/security mutations
-- cannot allow stale reset tokens to complete password reset.

ALTER TABLE customer_password_reset_tokens
  ADD COLUMN IF NOT EXISTS issued_email text,
  ADD COLUMN IF NOT EXISTS security_version integer,
  ADD COLUMN IF NOT EXISTS credential_fingerprint text;

-- Fail-closed: invalidate any pre-existing unconsumed tokens lacking security binding.
UPDATE customer_password_reset_tokens
   SET used_at = now()
 WHERE used_at IS NULL
   AND (issued_email IS NULL OR security_version IS NULL OR credential_fingerprint IS NULL);
