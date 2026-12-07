SET statement_timeout = 0;
-- Account plans (docs/superpowers/plans/2026-12-07-account-plans.md): a catalog of plans with
-- their limits, each account's plan (no row = "free"), and a pool of product sending mailboxes
-- that accounts claim on their own (a mailbox assignment with no account).

CREATE TABLE "account_plans" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mailboxLimit" INTEGER NOT NULL,
    "contactedPeopleLimit" INTEGER,
    "shortlistLimit" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "account_plans_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "account_plans_limits_check" CHECK ("mailboxLimit" >= 0
      AND ("contactedPeopleLimit" IS NULL OR "contactedPeopleLimit" >= 0)
      AND ("shortlistLimit" IS NULL OR "shortlistLimit" >= 0))
);
INSERT INTO "account_plans" ("id", "name", "mailboxLimit", "contactedPeopleLimit", "shortlistLimit") VALUES
  ('free', 'Free trial', 1, 20, 50),
  ('pro', 'Pro', 10, NULL, NULL),
  ('team', 'Team', 100, NULL, NULL),
  ('existing', 'Existing account', 1000, NULL, NULL);

CREATE TABLE "account_plan_assignments" (
    "userId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "assignedByUserId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "account_plan_assignments_pkey" PRIMARY KEY ("userId")
);
-- Accounts that exist before plans keep what they could do: the owner moves them to a plan.
INSERT INTO "account_plan_assignments" ("userId", "planId", "assignedByUserId")
SELECT u.id, 'existing', 'migration' FROM "user" u;
CREATE INDEX "account_plan_assignments_planId_idx" ON "account_plan_assignments"("planId");
ALTER TABLE "account_plan_assignments" ADD CONSTRAINT "account_plan_assignments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "account_plan_assignments" ADD CONSTRAINT "account_plan_assignments_planId_fkey" FOREIGN KEY ("planId") REFERENCES "account_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A pool mailbox is assigned to no account yet; pooledAt stays once an account claims it.
ALTER TABLE "sending_mailbox_assignments" ALTER COLUMN "userId" DROP NOT NULL;
ALTER TABLE "sending_mailbox_assignments" ADD COLUMN "pooledAt" TIMESTAMP(3);
CREATE INDEX "sending_mailbox_assignments_pool_idx" ON "sending_mailbox_assignments"("createdAt", "email") WHERE "userId" IS NULL AND "pooledAt" IS NOT NULL;
-- The plan read counts an account's campaigns and roles across its Spaces.
CREATE INDEX "recruiting_role_campaigns_userId_idx" ON "recruiting_role_campaigns"("userId");
CREATE INDEX "recruiting_roles_userId_idx" ON "recruiting_roles"("userId");

-- The sending addresses an account holds: confirmed or adopted senders and mailboxes assigned to it.
CREATE FUNCTION public.rakazo_account_mailbox_count(p_user text)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $held$
  SELECT count(*)::int FROM (
    SELECT lower(m.email) FROM public.recruiting_sending_mailboxes m WHERE m."userId" = p_user
    UNION SELECT lower(a.email) FROM public.sending_mailbox_assignments a WHERE a."userId" = p_user
  ) held
  WHERE CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public.account_plans'::regclass), 'MEMBER')
  END
$held$;
REVOKE ALL ON FUNCTION public.rakazo_account_mailbox_count(text) FROM PUBLIC;

-- The asking account's plan limits and what it has used of them, counted from the records the
-- product keeps: mailboxes it holds, distinct people put into its own outreach campaigns (leads
-- and people staged for a confirmed send; imported and CRM-linked campaigns are not its outreach),
-- and distinct people shortlisted in its roles. Spans every Space the person uses, so it is a
-- definer function that answers only for the account that asks (or the database owner).
CREATE FUNCTION public.rakazo_account_plan(p_user text)
RETURNS TABLE ("planId" text, "planName" text, "mailboxLimit" integer,
  "contactedPeopleLimit" integer, "shortlistLimit" integer,
  "mailboxes" integer, "contactedPeople" integer, "shortlistedPeople" integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $plan$
  SELECT p.id, p.name, p."mailboxLimit", p."contactedPeopleLimit", p."shortlistLimit",
    public.rakazo_account_mailbox_count(p_user),
    (SELECT count(DISTINCT lower(person.value->>'email'))::int
       FROM public.recruiting_role_campaigns c,
         LATERAL (SELECT value FROM jsonb_each(CASE WHEN jsonb_typeof(c.state->'leads') = 'object' THEN c.state->'leads' ELSE '{}'::jsonb END)
                  UNION ALL
                  SELECT value FROM jsonb_each(CASE WHEN jsonb_typeof(c.state->'staged') = 'object' THEN c.state->'staged' ELSE '{}'::jsonb END)) person
       WHERE c."userId" = p_user AND c.link = 'own' AND person.value->>'email' LIKE '%@%'),
    (SELECT count(DISTINCT (c."candidateKey"))::int
       FROM public.recruiting_candidates c JOIN public.recruiting_roles r ON r.id = c."roleId"
       WHERE r."userId" = p_user AND c.shortlisted)
  FROM public.account_plans p
  WHERE p.id = COALESCE((SELECT a."planId" FROM public.account_plan_assignments a WHERE a."userId" = p_user), 'free')
    AND CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public.account_plans'::regclass), 'MEMBER')
  END
$plan$;
REVOKE ALL ON FUNCTION public.rakazo_account_plan(text) FROM PUBLIC;

-- Which of these addresses the account's own outreach already holds (they take no more room).
CREATE FUNCTION public.rakazo_account_contacted(p_user text, p_emails text[])
RETURNS TABLE (email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $contacted$
  SELECT DISTINCT lower(person.value->>'email')
  FROM public.recruiting_role_campaigns c,
    LATERAL (SELECT value FROM jsonb_each(CASE WHEN jsonb_typeof(c.state->'leads') = 'object' THEN c.state->'leads' ELSE '{}'::jsonb END)
             UNION ALL
             SELECT value FROM jsonb_each(CASE WHEN jsonb_typeof(c.state->'staged') = 'object' THEN c.state->'staged' ELSE '{}'::jsonb END)) person
  WHERE c."userId" = p_user AND c.link = 'own'
    AND lower(person.value->>'email') = ANY (SELECT lower(e) FROM unnest(p_emails) e)
    AND CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public.account_plans'::regclass), 'MEMBER')
  END
$contacted$;
REVOKE ALL ON FUNCTION public.rakazo_account_contacted(text, text[]) FROM PUBLIC;

-- The asking account takes the oldest pool mailbox, sending under the account's own name, while
-- it holds fewer than p_limit addresses (null: no limit). One claim per account at a time, so
-- parallel calls cannot pass the limit; concurrent accounts never take the same mailbox. Returns
-- the mailbox and how many stay in the pool, or no row.
CREATE FUNCTION public.rakazo_claim_pool_mailbox(p_user text, p_limit integer)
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
REVOKE ALL ON FUNCTION public.rakazo_claim_pool_mailbox(text, integer) FROM PUBLIC;

-- A pool mailbox this account claimed that the mail service does not have, or another account
-- holds, leaves the account (and the pool) so the account can take another; the owner sees it
-- as neither assigned nor pooled.
CREATE FUNCTION public.rakazo_release_pool_mailbox(p_user text, p_email text)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
AS $release$
  WITH released AS (
    UPDATE public.sending_mailbox_assignments a SET "userId" = NULL, "pooledAt" = NULL
    WHERE a.email = lower(p_email) AND a."userId" = p_user AND a."pooledAt" IS NOT NULL
      AND CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public.account_plans'::regclass), 'MEMBER')
  END
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM released)
$release$;
REVOKE ALL ON FUNCTION public.rakazo_release_pool_mailbox(text, text) FROM PUBLIC;

-- How many mailboxes the pool still holds, and whether any was ever pooled; only a count, so any
-- account's run can tell support the pool is low.
CREATE FUNCTION public.rakazo_mailbox_pool_left()
RETURNS TABLE ("left" integer, "pooled" boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $pool$
  SELECT count(*) FILTER (WHERE a."userId" IS NULL)::int, count(*) > 0
  FROM public.sending_mailbox_assignments a WHERE a."pooledAt" IS NOT NULL
$pool$;
REVOKE ALL ON FUNCTION public.rakazo_mailbox_pool_left() FROM PUBLIC;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_account_plan(text) TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_account_mailbox_count(text) TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_account_contacted(text, text[]) TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_claim_pool_mailbox(text, integer) TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_release_pool_mailbox(text, text) TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_mailbox_pool_left() TO rakazo_actor;
  END IF;
END
$grants$;
