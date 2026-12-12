SET statement_timeout = 0;

-- Production's actor role (rakazo_actor) has only the privileges migrations grant it; staging and
-- the test databases grant it every table. Three reads and writes the actor makes were never
-- granted, so on production every agent run since 12-10 failed at its first history read
-- ("permission denied for table message_feedback"), Home's interested count was never saved
-- (recruiting_campaign_interest INSERT), company logos never loaded (organization_logos), and the
-- run's own name read failed ("user").
--
-- Grants follow the policy: a table with the actor isolation policy gets the four row commands the
-- policy governs; the policy, not the grant, keeps rows to the signed-in account.
DO $grants$
DECLARE
  v_table regclass;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    RETURN;
  END IF;
  FOR v_table IN
    SELECT p.polrelid::regclass
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    WHERE c.relnamespace = 'public'::regnamespace
      AND p.polname = 'rakazo_actor_isolation'
      AND p.polcmd = '*'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO rakazo_actor', v_table);
  END LOOP;

  -- Company logos are a shared lookup cache with no account data.
  GRANT SELECT, INSERT, UPDATE ON public.organization_logos TO rakazo_actor;

  -- The actor reads only its own user row, and only the fields runs and notices use.
  ALTER TABLE public."user" ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS rakazo_actor_self ON public."user";
  CREATE POLICY rakazo_actor_self ON public."user" FOR SELECT TO rakazo_actor
    USING (id = NULLIF(current_setting('app.user_id', true), ''));
  GRANT SELECT (id, name, email, "emailVerified") ON public."user" TO rakazo_actor;
END
$grants$;
