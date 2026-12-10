SET statement_timeout = 0;
-- A recruiting change also names the table it came from and, for a person's rows, that person, so
-- an open screen re-reads only what depends on it: the one saved person instead of the whole list
-- (plan step 4, entity-scoped invalidation). Identical payloads in one transaction are still sent
-- once, now once per role, table and person.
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
      'payload', json_build_object('type', 'recruiting.changed', 'roleId', "roleId", 'table', TG_TABLE_NAME,
        'candidateKey', "row"->>'candidateKey')::text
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
