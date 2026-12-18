SET statement_timeout = 0;

-- Email lookups no longer wait for a shortlist; each account looks up at most this many new people
-- a calendar month (UTC), maintainer decision 2026-12-18. A person counts in the month a paid
-- source first looked them up; reading them again costs nothing and is not counted.
ALTER TABLE "account_plans" ADD COLUMN "emailLookupLimit" INTEGER;
ALTER TABLE "account_plans" ADD CONSTRAINT "account_plans_email_lookup_limit_check"
  CHECK ("emailLookupLimit" IS NULL OR "emailLookupLimit" >= 0);
UPDATE "account_plans" SET "emailLookupLimit" = 750, "updatedAt" = CURRENT_TIMESTAMP;

-- The plan read counts one account's looked-up people across its Spaces.
CREATE INDEX "recruiting_contact_lookup_user_person_idx"
  ON recruiting_contact_lookup_facts (user_id, person_handle, created_at);

DROP FUNCTION public.rakazo_account_plan(text);
CREATE FUNCTION public.rakazo_account_plan(p_user text)
RETURNS TABLE ("planId" text, "planName" text, "mailboxLimit" integer,
  "contactedPeopleLimit" integer, "shortlistLimit" integer,
  "mailboxes" integer, "contactedPeople" integer, "shortlistedPeople" integer,
  "purchasedMailboxes" integer, "emailLookupLimit" integer, "emailLookups" integer)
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
              WHERE m."userId" = p_user AND m.status IN ('trialing', 'active', 'past_due')), 0),
    p."emailLookupLimit",
    (SELECT count(*)::int FROM (
       SELECT f.person_handle FROM public.recruiting_contact_lookup_facts f
       WHERE f.user_id = p_user AND f.person_handle IS NOT NULL
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(f.lookups) a
                     WHERE jsonb_typeof(a->'source') = 'number'
                       AND a->>'outcome' IN ('found', 'not_found', 'pending'))
       GROUP BY f.person_handle
       HAVING min(f.created_at) >= date_trunc('month', now() AT TIME ZONE 'UTC')) looked)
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
