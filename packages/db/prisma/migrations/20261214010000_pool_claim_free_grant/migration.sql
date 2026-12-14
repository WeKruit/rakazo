SET statement_timeout = 0;

-- The pool holds the product's free sending addresses. A claim stopped only at the account's own
-- plan limit, so an account on a large plan ("Existing account", 1000) took every address left in
-- the pool in one "Get my address". Any account now takes at most the free plan's number of pool
-- addresses; more addresses come from paid orders or the deployment owner, never from the pool.
CREATE OR REPLACE FUNCTION public.rakazo_claim_pool_mailbox(p_user text, p_limit integer)
RETURNS TABLE (email text, "poolLeft" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
AS $claim$
DECLARE
  claimed text;
BEGIN
  IF NOT (CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public.account_plans'::regclass), 'MEMBER')
  END) THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('account-plan-mailbox:' || p_user, 0));
  IF p_limit IS NOT NULL AND public.rakazo_account_mailbox_count(p_user) >= p_limit THEN RETURN; END IF;
  IF (SELECT count(*) FROM public.sending_mailbox_assignments q
      WHERE q."userId" = p_user AND q."pooledAt" IS NOT NULL)
     >= COALESCE((SELECT p."mailboxLimit" FROM public.account_plans p WHERE p.id = 'free'), 0)
  THEN RETURN; END IF;
  UPDATE public.sending_mailbox_assignments a
  SET "userId" = p_user,
    "displayName" = COALESCE((SELECT left(btrim(regexp_replace(u.name, '[\r\n<>]', ' ', 'g')), 100)
                              FROM public."user" u WHERE u.id = p_user), '')
  WHERE a.email = (
    SELECT q.email FROM public.sending_mailbox_assignments q
    WHERE q."userId" IS NULL AND q."pooledAt" IS NOT NULL
    ORDER BY q."createdAt", q.email
    FOR UPDATE SKIP LOCKED LIMIT 1
  )
  RETURNING a.email INTO claimed;
  IF claimed IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT claimed, (SELECT count(*)::int FROM public.sending_mailbox_assignments q
    WHERE q."userId" IS NULL AND q."pooledAt" IS NOT NULL);
END
$claim$;
