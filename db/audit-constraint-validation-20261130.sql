-- These CHECKs already reject invalid new writes. Verify historical rows too.
-- Do not silently rewrite order money, truncate attachments, or change the
-- earlier migration: its recorded checksum must remain stable for upgrades.
-- migrateDatabase runs this file in its transaction with bounded lock/statement
-- timeouts. Any invalid legacy row aborts validation and records no migration.
-- Before deployment, use the read-only preflight in the companion runbook.
ALTER TABLE public.order_items
  VALIDATE CONSTRAINT order_items_line_total_consistent;
ALTER TABLE public.shopping_chat_files
  VALIDATE CONSTRAINT shopping_chat_files_bytea_cap;
