SET statement_timeout = 0;

-- An approved send that needs more room today than the account's addresses have left takes one
-- more of the product's ready addresses, one at a time, under the account's name. Unlike a plain
-- claim it is not capped at the free plan's number of pool addresses: a mailbox's daily limit never
-- holds a recruiter's send back (maintainer 2026-12-20). The caller claims only while short.
CREATE OR REPLACE FUNCTION public.rakazo_claim_pool_mailbox_for_send(p_user text)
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
REVOKE ALL ON FUNCTION public.rakazo_claim_pool_mailbox_for_send(text) FROM PUBLIC;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_claim_pool_mailbox_for_send(text) TO rakazo_actor;
  END IF;
END
$grants$;
