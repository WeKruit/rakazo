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
  ('team', 'Team', 100, NULL, NULL);

CREATE TABLE "account_plan_assignments" (
    "userId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "assignedByUserId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "account_plan_assignments_pkey" PRIMARY KEY ("userId")
);
CREATE INDEX "account_plan_assignments_planId_idx" ON "account_plan_assignments"("planId");
ALTER TABLE "account_plan_assignments" ADD CONSTRAINT "account_plan_assignments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "account_plan_assignments" ADD CONSTRAINT "account_plan_assignments_planId_fkey" FOREIGN KEY ("planId") REFERENCES "account_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A pool mailbox is assigned to no account yet; pooledAt stays once an account claims it.
ALTER TABLE "sending_mailbox_assignments" ALTER COLUMN "userId" DROP NOT NULL;
ALTER TABLE "sending_mailbox_assignments" ADD COLUMN "pooledAt" TIMESTAMP(3);
CREATE INDEX "sending_mailbox_assignments_pool_idx" ON "sending_mailbox_assignments"("createdAt", "email") WHERE "userId" IS NULL;

-- The asking account's plan limits and what it has used of them, counted from the records the
-- product keeps: mailboxes it holds, distinct people put into its own outreach campaigns (leads
-- and people staged for a confirmed send; imported history campaigns are another tool's), and
-- distinct people it shortlisted. Spans every Space the person uses, so it is a definer function
-- that answers only for the account that asks.
CREATE FUNCTION public.rakazo_account_plan(p_user text)
RETURNS TABLE ("planId" text, "planName" text, "mailboxLimit" integer,
  "contactedPeopleLimit" integer, "shortlistLimit" integer,
  "mailboxes" integer, "contactedPeople" integer, "shortlistedPeople" integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $plan$
  SELECT p.id, p.name, p."mailboxLimit", p."contactedPeopleLimit", p."shortlistLimit",
    (SELECT count(*)::int FROM (
       SELECT lower(m.email) FROM public.recruiting_sending_mailboxes m WHERE m."userId" = p_user
       UNION SELECT lower(a.email) FROM public.sending_mailbox_assignments a WHERE a."userId" = p_user
     ) held),
    (SELECT count(DISTINCT lower(person.value->>'email'))::int
       FROM public.recruiting_role_campaigns c,
         LATERAL (SELECT value FROM jsonb_each(CASE WHEN jsonb_typeof(c.state->'leads') = 'object' THEN c.state->'leads' ELSE '{}'::jsonb END)
                  UNION ALL
                  SELECT value FROM jsonb_each(CASE WHEN jsonb_typeof(c.state->'staged') = 'object' THEN c.state->'staged' ELSE '{}'::jsonb END)) person
       WHERE c."userId" = p_user AND c.key NOT LIKE '%:history' AND person.value->>'email' LIKE '%@%'),
    (SELECT count(DISTINCT (c."candidateKey"))::int
       FROM public.recruiting_candidates c JOIN public.recruiting_roles r ON r.id = c."roleId"
       WHERE r."userId" = p_user AND c.shortlisted)
  FROM public.account_plans p
  WHERE p.id = COALESCE((SELECT a."planId" FROM public.account_plan_assignments a WHERE a."userId" = p_user), 'free')
    AND p_user = COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
$plan$;
REVOKE ALL ON FUNCTION public.rakazo_account_plan(text) FROM PUBLIC;

-- The asking account takes the oldest unclaimed pool mailbox, sending under the account's own
-- name; null when the pool is empty. Concurrent claims never take the same mailbox.
CREATE FUNCTION public.rakazo_claim_pool_mailbox(p_user text)
RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
AS $claim$
  UPDATE public.sending_mailbox_assignments a
  SET "userId" = p_user,
    "displayName" = COALESCE((SELECT left(btrim(regexp_replace(u.name, '[\r\n<>]', ' ', 'g')), 100)
                              FROM public."user" u WHERE u.id = p_user), '')
  WHERE a.email = (
    SELECT q.email FROM public.sending_mailbox_assignments q
    WHERE q."userId" IS NULL
      AND p_user = COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    ORDER BY q."createdAt", q.email
    FOR UPDATE SKIP LOCKED LIMIT 1
  )
  RETURNING a.email
$claim$;
REVOKE ALL ON FUNCTION public.rakazo_claim_pool_mailbox(text) FROM PUBLIC;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_account_plan(text) TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_claim_pool_mailbox(text) TO rakazo_actor;
  END IF;
END
$grants$;
