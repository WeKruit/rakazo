SET statement_timeout = 0;
-- A transaction that sets rakazo.contacts_bulk = 'on' (SET LOCAL) takes over the change signal for
-- its rows: the per-row trigger returns at once, and the writer queues one whole Contacts build and
-- one recruiting.changed notice for the account.

CREATE OR REPLACE FUNCTION rakazo_signal_recruiting_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  "row" jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  "spaceId" text := "row"->>'spaceId';
  "userId" text := coalesce("row"->>'userId', "row"->>'ownerUserId');
  "roleId" text := CASE WHEN TG_TABLE_NAME = 'recruiting_roles' THEN "row"->>'id' ELSE "row"->>'roleId' END;
  "runId" text := "row"->>'runId';
  "address" text := CASE TG_TABLE_NAME WHEN 'recruiting_candidates' THEN 'contactEmail' ELSE 'email' END;
  "old" jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  "contactId" text;
  "key" text;
BEGIN
  -- A bulk writer (archiving a whole CRM organization's copy) queues one whole-account Contacts
  -- build and one change notice itself; per-row signals for tens of thousands of rows made each
  -- 2,000-row batch take 10-30 s and stalled other writers on stage (12-13).
  IF current_setting('rakazo.contacts_bulk', true) = 'on' THEN
    RETURN NULL;
  END IF;
  -- A row removed with its account's space or user (account deletion) changes nothing anyone
  -- can read again. Signalling it per row made deleting an account with a large CRM copy
  -- (172k contacts) run past the delete's time limit on production (12-13).
  IF TG_OP = 'DELETE' AND (
      NOT EXISTS (SELECT 1 FROM spaces s WHERE s.id = coalesce("row"->>'spaceId', "row"->>'space_id'))
      OR NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = coalesce("row"->>'userId', "row"->>'ownerUserId', "row"->>'user_id'))
    ) AND coalesce("row"->>'spaceId', "row"->>'space_id') IS NOT NULL
      AND coalesce("row"->>'userId', "row"->>'ownerUserId', "row"->>'user_id') IS NOT NULL THEN
    RETURN NULL;
  END IF;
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
    -- Outreach and mail are matched to people within their role, so a role's mail, sending
    -- state or own row changes only the people of that role. Mail outside a role can match
    -- anyone.
    ELSIF TG_TABLE_NAME IN ('recruiting_roles', 'recruiting_role_campaigns')
      OR (TG_TABLE_NAME = 'external_effects' AND "row"->>'status' = 'completed'
        AND "row"->>'kind' ~ '(activate_campaign|get_campaign|__send_message)$') THEN
      IF TG_TABLE_NAME = 'external_effects' THEN
        SELECT t."activeRecruitingRoleId" INTO "roleId"
        FROM "runs" r JOIN "threads" t ON t.id = r."threadId" WHERE r.id = "runId";
      END IF;
      PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId", false,
        CASE WHEN "roleId" IS NULL THEN NULL ELSE 'role:' || "roleId" END);
    -- A CRM contact is one person while its identity and archive state stay, and its stored
    -- mail and sequence stats belong to that contact alone.
    ELSIF TG_TABLE_NAME = 'recruiting_crm_contacts' AND TG_OP = 'UPDATE'
        AND ("old"->>'identityKey') IS NOT DISTINCT FROM ("row"->>'identityKey')
        AND ("old"->>'archivedAt') IS NOT DISTINCT FROM ("row"->>'archivedAt')
        AND ("old"->>'userId') = "userId" AND ("old"->>'spaceId') = "spaceId" THEN
      PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId", false,
        'crmc:' || ("row"->>'id'));
    ELSIF TG_TABLE_NAME = 'recruiting_crm_contacts' THEN
      IF TG_OP = 'UPDATE' AND (("old"->>'userId') <> "userId" OR ("old"->>'spaceId') <> "spaceId") THEN
        PERFORM public.rakazo_queue_contact_people_build("old"->>'userId', "old"->>'spaceId');
      END IF;
      FOR "key" IN
        SELECT 'crm:' || ("row"->>'id')
        UNION
        SELECT CASE WHEN i LIKE 'li:linkedin.com/in/%' THEN 'linkedin:' || substr(i, 16) ELSE i END
        FROM unnest(ARRAY["old"->>'identityKey', "row"->>'identityKey']) i WHERE i IS NOT NULL
        UNION
        SELECT 'crm:' || c.id FROM recruiting_crm_contacts c
        WHERE c."userId" = "row"->>'userId' AND c."spaceId" = "row"->>'spaceId'
          AND c."identityKey" IN ("old"->>'identityKey', "row"->>'identityKey')
      LOOP
        PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId", false, "key");
      END LOOP;
    ELSIF TG_TABLE_NAME IN ('recruiting_crm_messages', 'recruiting_crm_leads')
        AND ("old" IS NULL OR (("old"->>'crmCandidateId') IS NOT DISTINCT FROM ("row"->>'crmCandidateId')
          AND ("old"->>'userId') = "userId" AND ("old"->>'spaceId') = "spaceId")) THEN
      SELECT c.id INTO "contactId" FROM recruiting_crm_contacts c
      WHERE c."userId" = "row"->>'userId' AND c."spaceId" = "row"->>'spaceId'
        AND c."mcpServerId" = "row"->>'mcpServerId' AND c."organizationId" = "row"->>'organizationId'
        AND c."crmCandidateId" = "row"->>'crmCandidateId';
      -- Stats for a contact not stored (yet) change no one; the contact's own row comes later.
      IF "contactId" IS NOT NULL THEN
        PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId", false,
          'crmc:' || "contactId");
      END IF;
    ELSIF TG_TABLE_NAME IN ('recruiting_candidates', 'recruiting_candidate_pages',
        'recruiting_candidate_occurrences', 'recruiting_saved_profiles', 'recruiting_crm_roles',
        'recruiting_crm_messages', 'recruiting_crm_leads',
        'recruiting_crm_campaigns', 'recruiting_crm_workspace_attachments') THEN
      PERFORM public.rakazo_queue_contact_people_build("userId", "spaceId");
    END IF;
  -- Stored mail names its owner in snake case; it refreshes Contacts without a page signal.
  ELSIF TG_TABLE_NAME = 'recruiting_inbox_messages' AND "row"->>'user_id' IS NOT NULL THEN
    PERFORM public.rakazo_queue_contact_people_build("row"->>'user_id', "row"->>'space_id', false,
      CASE WHEN "row"->>'role_id' IS NULL THEN NULL ELSE 'role:' || ("row"->>'role_id') END);
  END IF;
  RETURN NULL;
END;
$$;
