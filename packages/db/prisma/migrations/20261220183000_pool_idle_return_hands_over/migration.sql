SET statement_timeout = 0;

-- An address taken back from an idle account is handed over whole: the idle account's sender row
-- and setup receipt no longer hold it, so the next account adopts it (instead of finding it held by
-- another account, which took it out of the pool for good). Triggers on those tables name tables
-- without a schema, so the function runs with public on its path.
CREATE OR REPLACE FUNCTION public.rakazo_return_idle_pool_mailbox()
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $idle$
DECLARE
  returned text;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sending_mailbox_assignments q
             WHERE q."userId" IS NULL AND q."pooledAt" IS NOT NULL) THEN
    RETURN false;
  END IF;
  UPDATE public.sending_mailbox_assignments a
  SET "userId" = NULL, "displayName" = ''
  WHERE a.email = (
    SELECT q.email FROM public.sending_mailbox_assignments q
    WHERE q."userId" IS NOT NULL AND q."pooledAt" IS NOT NULL
      AND q."claimedAt" < now() - interval '7 days'
      AND NOT EXISTS (SELECT 1 FROM public."session" s
                      WHERE s."userId" = q."userId" AND s."updatedAt" > now() - interval '7 days')
    ORDER BY q."claimedAt", q.email
    FOR UPDATE SKIP LOCKED LIMIT 1
  )
  RETURNING a.email INTO returned;
  IF returned IS NULL THEN RETURN false; END IF;
  -- The idle account no longer sends from it: its sender row goes, and its setup receipt keeps its
  -- history under a retired key, so the next account adopts the address as its own instead of
  -- finding it held by another account (which would take it out of the pool for good).
  DELETE FROM public.recruiting_sending_mailboxes m WHERE m.email = lower(returned);
  UPDATE public.external_effects e
  SET "idempotencyKey" = e."idempotencyKey" || ':returned:' || floor(extract(epoch FROM now()))::bigint
  WHERE e."idempotencyKey" = 'instantly-sender-mailbox:' || lower(btrim(returned));
  RETURN true;
END
$idle$;
