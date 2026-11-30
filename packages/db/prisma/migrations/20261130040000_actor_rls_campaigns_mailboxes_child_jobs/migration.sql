SET statement_timeout = 0;
-- Row-level security for the user-data tables added on 11-29 (plan step 11c): a role's campaigns,
-- an account's sending mailboxes and delegated child jobs. Owner rows by user and Space, with
-- parents that must belong to the same account. Cross-account facts about campaigns stay with
-- the definer functions of 20261130030000 and the one below. Installations without actor RLS stay
-- opt-in through prisma/rls/first-batch.sql.

-- Which of these provider campaigns another account's role is bound to. Accounts can share one
-- outreach workspace, so a campaign bound elsewhere must never be adopted or imported here.
-- Answers only for the asking account; the caller already holds the campaign ids it asks about.
CREATE OR REPLACE FUNCTION public.rakazo_campaigns_bound_elsewhere(p_campaign_ids text[], p_user text, p_space text)
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $bound$
  SELECT DISTINCT c."campaignId" FROM public.recruiting_role_campaigns c
  WHERE c."campaignId" = ANY (p_campaign_ids)
    AND (c."userId" <> p_user OR c."spaceId" <> p_space)
    AND p_user = COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    AND p_space = COALESCE(NULLIF(current_setting('app.space_id', true), ''), p_space)
$bound$;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_role_campaigns ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_role_campaigns;
    CREATE POLICY rakazo_actor_isolation ON recruiting_role_campaigns FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_role_campaigns."mcpServerId" AND m."userId"=recruiting_role_campaigns."userId" AND m."spaceId"=recruiting_role_campaigns."spaceId") AND (recruiting_role_campaigns."roleId" IS NULL OR EXISTS (SELECT 1 FROM recruiting_roles p WHERE p.id=recruiting_role_campaigns."roleId")) AND (recruiting_role_campaigns."runId" IS NULL OR EXISTS (SELECT 1 FROM runs p WHERE p.id=recruiting_role_campaigns."runId")));
    ALTER TABLE recruiting_sending_mailboxes ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_sending_mailboxes;
    CREATE POLICY rakazo_actor_isolation ON recruiting_sending_mailboxes FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND (recruiting_sending_mailboxes."mcpServerId" IS NULL OR EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_sending_mailboxes."mcpServerId" AND m."userId"=recruiting_sending_mailboxes."userId" AND m."spaceId"=recruiting_sending_mailboxes."spaceId")));
    ALTER TABLE child_jobs ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON child_jobs;
    CREATE POLICY rakazo_actor_isolation ON child_jobs FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM threads p WHERE p.id=child_jobs."parentThreadId") AND EXISTS (SELECT 1 FROM threads p WHERE p.id=child_jobs."childThreadId"));
  END IF;
END
$rls$;
