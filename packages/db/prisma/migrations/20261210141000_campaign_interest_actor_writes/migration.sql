SET statement_timeout = 0;

-- The campaign read saves the interest number as the signed-in actor, so the table takes the same
-- actor isolation policy as the other recruiting read models (read and write own rows), replacing
-- the read-only policy that refused those writes.
DROP POLICY IF EXISTS campaign_interest_owner_read ON recruiting_campaign_interest;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_campaign_interest;
    CREATE POLICY rakazo_actor_isolation ON recruiting_campaign_interest FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
END
$rls$;
