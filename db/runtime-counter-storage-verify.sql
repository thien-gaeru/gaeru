-- Reconcile both counters explicitly. An unexpected ALTER error aborts migration.
DO $$
DECLARE
  counter text;
  persistence "char";
BEGIN
  FOREACH counter IN ARRAY ARRAY['security_rate_limits','bot_failures'] LOOP
    SELECT c.relpersistence INTO STRICT persistence FROM pg_class c
      WHERE c.relnamespace='public'::regnamespace AND c.relname=counter AND c.relkind='r';
    IF persistence <> 'u' THEN
      EXECUTE format('ALTER TABLE public.%I SET UNLOGGED', counter);
      SELECT c.relpersistence INTO STRICT persistence FROM pg_class c
        WHERE c.relnamespace='public'::regnamespace AND c.relname=counter AND c.relkind='r';
    END IF;
    IF persistence <> 'u' THEN
      RAISE EXCEPTION 'Could not verify UNLOGGED storage for %', counter;
    END IF;
    RAISE NOTICE '% storage: UNLOGGED', counter;
  END LOOP;
END $$;
