SET statement_timeout = 0;

-- Extra sending mailboxes an account pays for (docs/superpowers/plans/2026-12-07-mailbox-purchase.md).
CREATE TABLE "account_mailbox_purchases" (
    "userId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "subscriptionId" TEXT,
    "subscriptionItemId" TEXT,
    "priceId" TEXT,
    "status" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "currentPeriodEndsAt" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "syncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "account_mailbox_purchases_pkey" PRIMARY KEY ("userId")
);
CREATE UNIQUE INDEX "account_mailbox_purchases_customerId_key" ON "account_mailbox_purchases"("customerId");
ALTER TABLE "account_mailbox_purchases" ADD CONSTRAINT "account_mailbox_purchases_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The plan read also returns the mailboxes the account pays for while its subscription grants
-- access; its mailbox room is the plan's limit plus those.
DROP FUNCTION public.rakazo_account_plan(text);
CREATE FUNCTION public.rakazo_account_plan(p_user text)
RETURNS TABLE ("planId" text, "planName" text, "mailboxLimit" integer,
  "contactedPeopleLimit" integer, "shortlistLimit" integer,
  "mailboxes" integer, "contactedPeople" integer, "shortlistedPeople" integer,
  "purchasedMailboxes" integer)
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
       WHERE r."userId" = p_user AND c.shortlisted),
    COALESCE((SELECT m.quantity FROM public.account_mailbox_purchases m
              WHERE m."userId" = p_user AND m.status IN ('trialing', 'active', 'past_due')), 0)
  FROM public.account_plans p
  WHERE p.id = COALESCE((SELECT a."planId" FROM public.account_plan_assignments a WHERE a."userId" = p_user), 'free')
    AND CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public.account_plans'::regclass), 'MEMBER')
  END
$plan$;
REVOKE ALL ON FUNCTION public.rakazo_account_plan(text) FROM PUBLIC;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_account_plan(text) TO rakazo_actor;
  END IF;
END
$grants$;
