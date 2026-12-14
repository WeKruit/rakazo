SET statement_timeout = 0;
-- Protected installations get the company link policy and the actor's grants with the tables,
-- the same additive path as recruiting_inbox_actor_rls and actor_grants; the explicit rollout
-- (prisma/rls/first-batch.sql, recruiting-grants.sql) carries the same statements.
DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_profile_companies ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_profile_companies;
    CREATE POLICY rakazo_actor_isolation ON recruiting_profile_companies FOR ALL
    USING (EXISTS (SELECT 1 FROM recruiting_saved_profiles parent WHERE parent."id"=recruiting_profile_companies."profileId"))
    WITH CHECK (EXISTS (SELECT 1 FROM recruiting_saved_profiles parent WHERE parent."id"=recruiting_profile_companies."profileId"));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.recruiting_profile_companies TO rakazo_actor;
    GRANT SELECT ON public.recruiting_companies TO rakazo_actor;
  END IF;
END
$rls$;
