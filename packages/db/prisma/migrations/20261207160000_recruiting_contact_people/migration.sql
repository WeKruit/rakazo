SET statement_timeout = 0;
-- Contacts read model (plan docs/superpowers/plans/2026-12-07-data-access-interface.md, step 3):
-- one row per person in an account, so a Contacts page is an indexed read instead of merging
-- every role, CRM and mail row of the account on each request (CQRS projection). The rows are
-- rebuilt per account by the job queue whenever a source table changes; the same change
-- triggers that already announce recruiting changes queue the rebuild (graphile-worker's
-- documented add_job-from-SQL path with a job key, so a burst of writes is one rebuild).
CREATE TABLE recruiting_contact_people (
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES "spaces"(id) ON DELETE CASCADE,
  person_key TEXT NOT NULL,
  name_key TEXT,
  name TEXT,
  title TEXT,
  company TEXT,
  location TEXT,
  email TEXT,
  skills TEXT,
  status TEXT NOT NULL,
  role_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  shortlisted BOOLEAN NOT NULL DEFAULT FALSE,
  added_at TIMESTAMP(3),
  last_contacted TIMESTAMP(3),
  last_replied TIMESTAMP(3),
  PRIMARY KEY (user_id, space_id, person_key)
);
CREATE INDEX recruiting_contact_people_name_idx ON recruiting_contact_people (user_id, space_id, name_key, person_key);
CREATE INDEX recruiting_contact_people_added_idx ON recruiting_contact_people (user_id, space_id, added_at DESC NULLS LAST, person_key);
CREATE INDEX recruiting_contact_people_contacted_idx ON recruiting_contact_people (user_id, space_id, last_contacted DESC NULLS LAST, person_key);
CREATE INDEX recruiting_contact_people_replied_idx ON recruiting_contact_people (user_id, space_id, last_replied DESC NULLS LAST, person_key);

-- The same person's outreach dates per role, for a role-filtered list (only dated pairs).
CREATE TABLE recruiting_contact_person_roles (
  user_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  person_key TEXT NOT NULL,
  role_id TEXT NOT NULL,
  last_contacted TIMESTAMP(3),
  last_replied TIMESTAMP(3),
  PRIMARY KEY (user_id, space_id, person_key, role_id),
  FOREIGN KEY (user_id, space_id, person_key)
    REFERENCES recruiting_contact_people (user_id, space_id, person_key) ON DELETE CASCADE
);

CREATE TABLE recruiting_contact_people_builds (
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES "spaces"(id) ON DELETE CASCADE,
  built_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (user_id, space_id)
);
-- A finished rebuild tells the account's open screens to read again.
CREATE TRIGGER "recruiting_contact_people_builds_signal_change" AFTER INSERT OR UPDATE ON "recruiting_contact_people_builds"
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

-- Queue one rebuild of an account's Contacts rows. Definer: the job queue's tables are not the
-- request role's. A request may queue only its own account.
CREATE OR REPLACE FUNCTION public.rakazo_queue_contact_people_build(p_user text, p_space text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
AS $queue$
BEGIN
  IF to_regnamespace('graphile_worker') IS NULL THEN RETURN; END IF;
  IF p_user <> COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    OR p_space <> COALESCE(NULLIF(current_setting('app.space_id', true), ''), p_space) THEN RETURN; END IF;
  PERFORM graphile_worker.add_job(
    identifier => 'recruiting_contacts.build',
    payload => json_build_object('userId', p_user, 'spaceId', p_space),
    queue_name => 'recruiting_contacts.build',
    run_at => now() + interval '5 seconds',
    max_attempts => 5,
    job_key => 'recruiting_contacts.build:' || p_user || ':' || p_space,
    job_key_mode => 'preserve_run_at',
    priority => 10);
END;
$queue$;

CREATE OR REPLACE FUNCTION rakazo_signal_recruiting_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  "row" jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  "spaceId" text := "row"->>'spaceId';
  "userId" text := coalesce("row"->>'userId', "row"->>'ownerUserId');
  "roleId" text := CASE WHEN TG_TABLE_NAME = 'recruiting_roles' THEN "row"->>'id' ELSE "row"->>'roleId' END;
  "runId" text := "row"->>'runId';
BEGIN
  IF "userId" IS NULL AND "roleId" IS NOT NULL THEN
    SELECT r."spaceId", r."userId" INTO "spaceId", "userId" FROM "recruiting_roles" r WHERE r.id = "roleId";
  END IF;
  IF "userId" IS NULL AND "row" ? 'effectId' THEN
    SELECT e."runId" INTO "runId" FROM "external_effects" e WHERE e.id = "row"->>'effectId';
  END IF;
  IF "userId" IS NULL AND "runId" IS NOT NULL THEN
    SELECT t."spaceId", t."userId" INTO "spaceId", "userId"
    FROM "runs" r JOIN "threads" t ON t.id = r."threadId" WHERE r.id = "runId";
  END IF;
  IF "spaceId" IS NOT NULL AND "userId" IS NOT NULL THEN
    PERFORM pg_notify('rakazo_events', json_build_object(
      'topic', 'space:' || "spaceId" || ':user:' || "userId",
      'payload', json_build_object('type', 'recruiting.changed', 'roleId', "roleId")::text
    )::text);
    -- The Contacts read model of this account is rebuilt from its sources: once per
    -- transaction here, debounced and serialized by the job queue.
    IF TG_TABLE_NAME IN ('recruiting_roles', 'recruiting_candidates', 'recruiting_candidate_pages',
        'recruiting_candidate_occurrences', 'recruiting_saved_profiles', 'recruiting_crm_roles',
        'recruiting_crm_contacts', 'recruiting_crm_messages', 'recruiting_crm_leads',
        'recruiting_crm_campaigns', 'recruiting_crm_workspace_attachments',
        'recruiting_role_campaigns', 'recruiting_inbox_messages')
      OR (TG_TABLE_NAME = 'external_effects' AND "row"->>'status' = 'completed'
        AND "row"->>'kind' ~ '(activate_campaign|get_campaign|__send_message)$') THEN
      IF position(("userId" || ':' || "spaceId" || ';') IN coalesce(current_setting('rakazo.contacts_queued', true), '')) = 0 THEN
        PERFORM set_config('rakazo.contacts_queued',
          coalesce(current_setting('rakazo.contacts_queued', true), '') || "userId" || ':' || "spaceId" || ';', true);
        PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId");
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;


DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_contact_people ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_contact_people;
    CREATE POLICY rakazo_actor_isolation ON recruiting_contact_people FOR ALL
    USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
    ALTER TABLE recruiting_contact_person_roles ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_contact_person_roles;
    CREATE POLICY rakazo_actor_isolation ON recruiting_contact_person_roles FOR ALL
    USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
    ALTER TABLE recruiting_contact_people_builds ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_contact_people_builds;
    CREATE POLICY rakazo_actor_isolation ON recruiting_contact_people_builds FOR ALL
    USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
END
$rls$;

REVOKE ALL ON FUNCTION public.rakazo_queue_contact_people_build(text, text) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_contact_people, recruiting_contact_person_roles, recruiting_contact_people_builds TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_queue_contact_people_build(text, text) TO rakazo_actor;
  END IF;
END
$grants$;

-- Every account that already has recruiting people gets its first build.
SELECT public.rakazo_queue_contact_people_build(a.user_id, a.space_id) FROM (
  SELECT DISTINCT "userId" AS user_id, "spaceId" AS space_id FROM recruiting_roles
  UNION SELECT DISTINCT "userId", "spaceId" FROM recruiting_crm_contacts WHERE "archivedAt" IS NULL
) a JOIN "user" u ON u.id = a.user_id JOIN "spaces" s ON s.id = a.space_id;
