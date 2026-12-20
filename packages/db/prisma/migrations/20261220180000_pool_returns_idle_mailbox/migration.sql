SET statement_timeout = 0;

-- When the pool has no free address, the address held longest by an account nobody has signed in
-- to for 7 days goes back to the pool (user 12-20: "自动释放"). Deleted accounts already return
-- theirs (user_return_pool_mailboxes); this covers accounts that still exist but are not used.
-- Mail already queued at the mail service keeps going from the address either way.
CREATE OR REPLACE FUNCTION public.rakazo_return_idle_pool_mailbox()
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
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
  RETURN returned IS NOT NULL;
END
$idle$;
REVOKE ALL ON FUNCTION public.rakazo_return_idle_pool_mailbox() FROM PUBLIC;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_return_idle_pool_mailbox() TO rakazo_actor;
  END IF;
END
$grants$;
