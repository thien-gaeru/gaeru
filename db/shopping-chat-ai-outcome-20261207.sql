-- CHAT-RESUME-02: Distinguish AI job completion outcomes from terminal status,
-- add attempt_generation lease fencing and bounded retry_count for resumeAI().

ALTER TABLE shopping_chat_ai_jobs
  ADD COLUMN IF NOT EXISTS outcome text,
  ADD COLUMN IF NOT EXISTS attempt_generation integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'shopping_chat_ai_jobs'::regclass
      AND conname = 'shopping_chat_ai_jobs_outcome_check'
  ) THEN
    ALTER TABLE shopping_chat_ai_jobs
      ADD CONSTRAINT shopping_chat_ai_jobs_outcome_check
      CHECK (outcome IS NULL OR outcome IN ('answered', 'handoff_offered', 'handed_off', 'skipped', 'failed', 'unknown'));
  END IF;
END $$;

-- Conservative backfill:
-- 1. Only mark historical done jobs as 'answered' when a linked AI reply message (request_key = job.id) exists.
UPDATE shopping_chat_ai_jobs j
   SET outcome = 'answered'
 WHERE j.status = 'done'
   AND j.outcome IS NULL
   AND EXISTS (
     SELECT 1 FROM shopping_chat_messages m
     WHERE m.thread_id = j.thread_id
       AND m.sender = 'ai'
       AND m.request_key = j.id
   );

-- 2. Ambiguous historical done jobs remain fail-closed ('unknown') and are NEVER auto-replayed.
UPDATE shopping_chat_ai_jobs
   SET outcome = 'unknown'
 WHERE status = 'done'
   AND outcome IS NULL;

UPDATE shopping_chat_ai_jobs
   SET outcome = 'skipped'
 WHERE status = 'skipped'
   AND outcome IS NULL;

UPDATE shopping_chat_ai_jobs
   SET outcome = 'failed'
 WHERE status = 'failed'
   AND outcome IS NULL;
