SET statement_timeout = 0;
-- Contacts read model, incremental (plan docs/superpowers/plans/2026-12-10-read-path.md, step 3).
-- Every source change used to rebuild the whole account: on prod one account has ~174k people
-- (its synced CRM), so each rebuild took 80-110 s, many hit the statement timeout and retried
-- five times, and CRM sync passes and candidate saves queued one after another. A change now
-- records which person it touched in an outbox table (transactional outbox: the record commits
-- with the change), and the build job rebuilds only those people. Changes that can move many
-- people (roles, CRM links, mail, contact lookups) still record a whole-account rebuild ('*').
-- A CRM sync that only re-confirms a row (syncedAt alone changes) is no change at all.
CREATE TABLE recruiting_contact_people_pending (
  -- No foreign keys: deleting an account fires the triggers that write here; the build skips
  -- accounts that no longer exist and takes their rows with it.
  user_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  -- A person key, or '*' for the whole account.
  person_key TEXT NOT NULL,
  PRIMARY KEY (user_id, space_id, person_key)
);

DROP FUNCTION IF EXISTS public.rakazo_queue_contact_people_build(text, text, boolean);
CREATE FUNCTION public.rakazo_queue_contact_people_build(p_user text, p_space text,
  p_waiting boolean DEFAULT false, p_person_key text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
AS $queue$
BEGIN
  IF p_user <> COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    OR p_space <> COALESCE(NULLIF(current_setting('app.space_id', true), ''), p_space) THEN RETURN; END IF;
  INSERT INTO public.recruiting_contact_people_pending (user_id, space_id, person_key)
  VALUES (p_user, p_space, COALESCE(p_person_key, '*'))
  ON CONFLICT DO NOTHING;
  IF to_regnamespace('graphile_worker') IS NULL THEN RETURN; END IF;
  -- One job per account per transaction; the outbox rows say what it rebuilds.
  IF position((p_user || ':' || p_space || ';') IN coalesce(current_setting('rakazo.contacts_queued', true), '')) > 0
    AND NOT p_waiting THEN RETURN; END IF;
  PERFORM set_config('rakazo.contacts_queued',
    coalesce(current_setting('rakazo.contacts_queued', true), '') || p_user || ':' || p_space || ';', true);
  PERFORM graphile_worker.add_job(
    identifier => 'recruiting_contacts.build',
    payload => json_build_object('userId', p_user, 'spaceId', p_space),
    queue_name => 'recruiting_contacts.build:' || p_user || ':' || p_space,
    run_at => CASE WHEN p_waiting THEN now() ELSE now() + interval '5 seconds' END,
    max_attempts => 5,
    job_key => 'recruiting_contacts.build:' || p_user || ':' || p_space,
    job_key_mode => CASE WHEN p_waiting THEN 'replace' ELSE 'preserve_run_at' END,
    priority => CASE WHEN p_waiting THEN 0 ELSE 10 END);
END;
$queue$;
REVOKE ALL ON FUNCTION public.rakazo_queue_contact_people_build(text, text, boolean, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION rakazo_signal_recruiting_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  "row" jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  "spaceId" text := "row"->>'spaceId';
  "userId" text := coalesce("row"->>'userId', "row"->>'ownerUserId');
  "roleId" text := CASE WHEN TG_TABLE_NAME = 'recruiting_roles' THEN "row"->>'id' ELSE "row"->>'roleId' END;
  "runId" text := "row"->>'runId';
  "address" text := CASE TG_TABLE_NAME WHEN 'recruiting_candidates' THEN 'contactEmail' ELSE 'email' END;
BEGIN
  -- A sync pass re-confirming a row it already has changes nothing anyone reads.
  IF TG_OP = 'UPDATE' AND "row" ? 'syncedAt'
    AND (to_jsonb(OLD) - 'syncedAt') = ("row" - 'syncedAt') THEN
    RETURN NULL;
  END IF;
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
      'payload', json_build_object('type', 'recruiting.changed', 'roleId', "roleId", 'table', TG_TABLE_NAME,
        'candidateKey', "row"->>'candidateKey',
        'person', CASE
          WHEN TG_OP = 'DELETE' THEN NULL
          WHEN TG_TABLE_NAME = 'recruiting_candidate_occurrences' THEN json_build_object(
            'name', left("row"->>'name', 300), 'title', left("row"->>'title', 300),
            'company', left("row"->>'company', 300), 'location', left("row"->>'location', 300),
            'linkedinUrl', left("row"->>'linkedinUrl', 300))
          WHEN TG_TABLE_NAME = 'recruiting_candidates' THEN json_build_object('grade', left("row"->>'grade', 300))
        END)::text
    )::text);
    -- A role's person row changes only that person, whose Contacts key is the candidate key
    -- (a saved profile's key is the same), unless it changes an email address: mail is matched
    -- to people by address, so an address can move mail between people. A new results page
    -- changes no one until its occurrences arrive, which name their people.
    IF TG_TABLE_NAME IN ('recruiting_candidates', 'recruiting_candidate_occurrences', 'recruiting_saved_profiles')
        AND TG_OP <> 'DELETE'
        AND coalesce("row"->>'candidateKey', "row"->>'personKey') IS NOT NULL
        AND ((TG_OP = 'INSERT' AND "row"->>"address" IS NULL)
          OR (TG_OP = 'UPDATE' AND (to_jsonb(OLD)->>"address") IS NOT DISTINCT FROM ("row"->>"address"))) THEN
      PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId", false,
        coalesce("row"->>'candidateKey', "row"->>'personKey'));
    ELSIF TG_TABLE_NAME = 'recruiting_candidate_pages' AND TG_OP = 'INSERT' THEN
      NULL;
    ELSIF TG_TABLE_NAME IN ('recruiting_roles', 'recruiting_candidates', 'recruiting_candidate_pages',
        'recruiting_candidate_occurrences', 'recruiting_saved_profiles', 'recruiting_crm_roles',
        'recruiting_crm_contacts', 'recruiting_crm_messages', 'recruiting_crm_leads',
        'recruiting_crm_campaigns', 'recruiting_crm_workspace_attachments',
        'recruiting_role_campaigns', 'recruiting_inbox_messages')
      OR (TG_TABLE_NAME = 'external_effects' AND "row"->>'status' = 'completed'
        AND "row"->>'kind' ~ '(activate_campaign|get_campaign|__send_message)$') THEN
      PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId");
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_contact_people_pending ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_contact_people_pending;
    CREATE POLICY rakazo_actor_isolation ON recruiting_contact_people_pending FOR ALL
    USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
END
$rls$;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_contact_people_pending TO rakazo_actor;
    GRANT EXECUTE ON FUNCTION public.rakazo_queue_contact_people_build(text, text, boolean, text) TO rakazo_actor;
  END IF;
END
$grants$;
