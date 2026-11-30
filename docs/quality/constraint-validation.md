# Historical CHECK constraint validation

The migration `audit-constraint-validation-20261130.sql` validates the existing
order-item amount and 25 MiB chat-attachment CHECK constraints against old rows.
It does not change either CHECK expression or modify application data. Earlier
migration files retain their recorded checksums.

Before approving a deployment, run this read-only preflight against the approved
target or its representative isolated copy. This change has not executed on
production. Do not paste database credentials or customer data into reports.

```sql
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SELECT 'order_items_line_total_consistent' AS constraint_name,
       count(*) AS violating_rows
FROM public.order_items
WHERE (line_total_vnd::numeric = unit_price_vnd::numeric * quantity) IS FALSE
UNION ALL
SELECT 'shopping_chat_files_bytea_cap', count(*)
FROM public.shopping_chat_files
WHERE (octet_length(content) <= 26214400) IS FALSE;
ROLLBACK;
```

Any nonzero count requires a reviewed reconciliation of the actual historical
records before rollout. A timeout, missing relation/constraint or arithmetic
error also blocks this preflight; it is not a zero-violation result. Do not
recalculate recorded money or discard attachments automatically to pass it.

On a clean database, the normal migration runner validates both constraints and
then records the migration. A later run applies zero new migrations. On invalid
old data, migration fails: the transaction rolls back both validation flags and
the migration registry write, preserving the original data. This can prevent a
new application instance from starting, so retain the prior release and do not
deploy until preflight and the normal release gates pass. No checksum-drift
override or exception to the validation gate is needed.

Tests cover fresh full migrations; valid old rows at the exact 25 MiB boundary;
an inconsistent old order amount; and an oversized old attachment. Native
PostgreSQL execution, the actual target preflight, historical-version upgrades,
representative data and host recovery remain separate acceptance evidence.
