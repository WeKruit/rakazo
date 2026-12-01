SET statement_timeout = 0;
-- Every write to a table the recruiting screens read announces itself on the account's own
-- change stream (the user+space topic that spaces.subscribe follows), so an open screen re-reads
-- whatever wrote it: a tool, a page action, a worker or a migration. The row says what changed;
-- no list of writers or tool names is kept anywhere (Supabase "broadcast from the database":
-- a trigger publishes the row's change, subscribers do not need to know who wrote it).
-- NOTIFY is delivered at commit and identical payloads in one transaction are sent once, so a
-- bulk write is one signal per role. The payload carries ids only.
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
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "recruiting_roles_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_roles" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_role_revisions_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_role_revisions" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_calibration_rounds_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_calibration_rounds" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_candidates_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_candidates" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_candidate_pages_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_candidate_pages" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_candidate_occurrences_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_candidate_occurrences" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_candidate_notes_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_candidate_notes" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_reminders_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_reminders" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_saved_profiles_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_saved_profiles" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_contact_tags_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_contact_tags" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_crm_roles_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_crm_roles" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_crm_contacts_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_crm_contacts" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_crm_messages_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_crm_messages" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_crm_imports_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_crm_imports" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_crm_workspace_attachments_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_crm_workspace_attachments" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_crm_campaigns_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_crm_campaigns" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_crm_leads_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_crm_leads" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_role_campaigns_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_role_campaigns" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_sending_mailboxes_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_sending_mailboxes" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_inbox_messages_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_inbox_messages" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_replies_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_replies" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "external_effects_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "external_effects" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "memory_documents_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "memory_documents" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
