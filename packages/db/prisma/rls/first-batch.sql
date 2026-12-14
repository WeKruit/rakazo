-- Explicit first-batch rollout, not an automatic migration.
-- Apply as the table owner only after provisioning the separate non-owner,
-- NOSUPERUSER NOBYPASSRLS API role and configuring ACTOR_DATABASE_URL.
-- Auth/background/migration connections retain their separately authorized role.
BEGIN;
-- SECURITY INVOKER preserves the caller's grants. A fixed search_path prevents
-- shadowing. PL/pgSQL reuses the static query plan, never its result; each
-- policy InitPlan evaluates current
-- transaction identity and membership without expanding these joins per parent.
CREATE OR REPLACE FUNCTION public.rakazo_actor_member() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $membership$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.space_members sm
    JOIN public.spaces s ON s.id=sm."spaceId" AND s."organizationId"=sm."organizationId"
    JOIN public.member m ON m."organizationId"=sm."organizationId" AND m."userId"=sm."userId"
    WHERE sm."userId"=NULLIF(current_setting('app.user_id', true), '')
      AND sm."spaceId"=NULLIF(current_setting('app.space_id', true), '')
  );
END;
$membership$;
ALTER TABLE artifacts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON artifacts;
CREATE POLICY rakazo_actor_isolation ON artifacts FOR ALL
USING (
  "userId" = NULLIF(current_setting('app.user_id', true), '')
  AND "spaceId" = NULLIF(current_setting('app.space_id', true), '')
  AND (SELECT public.rakazo_actor_member())
)
WITH CHECK (
  "userId" = NULLIF(current_setting('app.user_id', true), '')
  AND "spaceId" = NULLIF(current_setting('app.space_id', true), '')
  AND (SELECT public.rakazo_actor_member())
);
ALTER TABLE received_file_receipts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON received_file_receipts;
CREATE POLICY rakazo_actor_isolation ON received_file_receipts FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member())
  AND ("artifactId" IS NULL OR EXISTS (SELECT 1 FROM artifacts a WHERE a.id = "artifactId" AND a."spaceId" = received_file_receipts."spaceId" AND a."userId" = received_file_receipts."userId" AND sha256(convert_to(a."receivedMailSource"::text, 'UTF8')) = "partHash")));
ALTER TABLE recruiting_roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_roles;
CREATE POLICY rakazo_actor_isolation ON recruiting_roles FOR ALL
USING (
  "userId" = NULLIF(current_setting('app.user_id', true), '')
  AND "spaceId" = NULLIF(current_setting('app.space_id', true), '')
  AND (SELECT public.rakazo_actor_member())
)
WITH CHECK (
  "userId" = NULLIF(current_setting('app.user_id', true), '')
  AND "spaceId" = NULLIF(current_setting('app.space_id', true), '')
  AND (SELECT public.rakazo_actor_member())

  AND EXISTS (SELECT 1 FROM threads t WHERE t.id=recruiting_roles."sourceThreadId") AND ("crmBindingEffectId" IS NULL OR EXISTS (SELECT 1 FROM external_effects e WHERE e.id=recruiting_roles."crmBindingEffectId")));
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON messages;
CREATE POLICY rakazo_actor_isolation ON messages FOR ALL
USING (EXISTS (SELECT 1 FROM threads t WHERE t.id = messages."threadId"))
WITH CHECK (EXISTS (SELECT 1 FROM threads t WHERE t.id = messages."threadId"));
-- These core child rows inherit the already-protected role boundary. The role
-- policy does not query its revision, avoiding a recursive RLS dependency.
ALTER TABLE recruiting_role_revisions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_role_revisions;
CREATE POLICY rakazo_actor_isolation ON recruiting_role_revisions FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_role_revisions."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_role_revisions."roleId"));
ALTER TABLE recruiting_candidates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_candidates;
CREATE POLICY rakazo_actor_isolation ON recruiting_candidates FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_candidates."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_candidates."roleId")
  AND ("shortlistMessageId" IS NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.id = recruiting_candidates."shortlistMessageId")));
ALTER TABLE recruiting_search_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_search_requests;
CREATE POLICY rakazo_actor_isolation ON recruiting_search_requests FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_search_requests."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_search_requests."roleId")
  AND EXISTS (SELECT 1 FROM messages m WHERE m.id = recruiting_search_requests."sourceMessageId" AND m.role='user' AND m."botId" IS NULL));
ALTER TABLE recruiting_calibration_rounds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_calibration_rounds;
CREATE POLICY rakazo_actor_isolation ON recruiting_calibration_rounds FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_calibration_rounds."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_calibration_rounds."roleId")
  AND ("approvedByUserId" IS NULL OR "approvedByUserId" = NULLIF(current_setting('app.user_id', true), '')));

-- Recruiting receipts and mirrors; parent reads use their own RLS policies.
-- Membership lookup uses actor constants so PostgreSQL can evaluate it once,
-- not once per returned row. Row ownership remains separately checked.
ALTER TABLE threads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON threads;
CREATE POLICY rakazo_actor_isolation ON threads FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON runs;
CREATE POLICY rakazo_actor_isolation ON runs FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member())
  AND EXISTS (SELECT 1 FROM threads t WHERE t.id=runs."threadId") AND EXISTS (SELECT 1 FROM bots b WHERE b.id=runs."botId" AND b."userId"=runs."userId" AND b."spaceId"=runs."spaceId"));
ALTER TABLE external_effects ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON external_effects;
CREATE POLICY rakazo_actor_isolation ON external_effects FOR ALL
USING (EXISTS (SELECT 1 FROM runs parent WHERE parent."id"=external_effects."runId") AND "spaceId" = NULLIF(current_setting('app.space_id', true), ''))
WITH CHECK (EXISTS (SELECT 1 FROM runs parent WHERE parent."id"=external_effects."runId") AND "spaceId" = NULLIF(current_setting('app.space_id', true), ''));
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON events;
CREATE POLICY rakazo_actor_isolation ON events FOR ALL
USING (EXISTS (SELECT 1 FROM threads parent WHERE parent."id"=events."threadId") AND "spaceId" = NULLIF(current_setting('app.space_id', true), ''))
WITH CHECK (EXISTS (SELECT 1 FROM threads parent WHERE parent."id"=events."threadId") AND "spaceId" = NULLIF(current_setting('app.space_id', true), ''));
ALTER TABLE recruiting_crm_roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_roles;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_roles FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_crm_roles."mcpServerId" AND m."userId"=recruiting_crm_roles."userId" AND m."spaceId"=recruiting_crm_roles."spaceId"));
ALTER TABLE recruiting_crm_contacts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_contacts;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_contacts FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_crm_contacts."mcpServerId" AND m."userId"=recruiting_crm_contacts."userId" AND m."spaceId"=recruiting_crm_contacts."spaceId"));
ALTER TABLE recruiting_crm_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_messages;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_messages FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_crm_messages."mcpServerId" AND m."userId"=recruiting_crm_messages."userId" AND m."spaceId"=recruiting_crm_messages."spaceId"));
ALTER TABLE recruiting_crm_sync_progress ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_sync_progress;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_sync_progress FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_crm_campaigns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_campaigns;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_campaigns FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_crm_campaigns."mcpServerId" AND m."userId"=recruiting_crm_campaigns."userId" AND m."spaceId"=recruiting_crm_campaigns."spaceId"));
ALTER TABLE recruiting_crm_leads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_leads;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_leads FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_crm_leads."mcpServerId" AND m."userId"=recruiting_crm_leads."userId" AND m."spaceId"=recruiting_crm_leads."spaceId"));
ALTER TABLE recruiting_crm_workspace_attachments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_workspace_attachments;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_workspace_attachments FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_crm_workspace_attachments."mcpServerId" AND m."userId"=recruiting_crm_workspace_attachments."userId" AND m."spaceId"=recruiting_crm_workspace_attachments."spaceId") AND EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_crm_workspace_attachments."roleId"));
ALTER TABLE recruiting_reminders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_reminders;
CREATE POLICY rakazo_actor_isolation ON recruiting_reminders FOR ALL
USING ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND ("roleId" IS NULL OR EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_reminders."roleId")));
ALTER TABLE recruiting_candidate_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_candidate_notes;
CREATE POLICY rakazo_actor_isolation ON recruiting_candidate_notes FOR ALL
USING ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND ("roleId" IS NULL OR EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_notes."roleId")));
ALTER TABLE recruiting_saved_profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_saved_profiles;
CREATE POLICY rakazo_actor_isolation ON recruiting_saved_profiles FOR ALL
USING ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_saved_profiles."sourceEffectId"));
ALTER TABLE recruiting_profile_companies ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_profile_companies;
CREATE POLICY rakazo_actor_isolation ON recruiting_profile_companies FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_saved_profiles parent WHERE parent."id"=recruiting_profile_companies."profileId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_saved_profiles parent WHERE parent."id"=recruiting_profile_companies."profileId"));
ALTER TABLE recruiting_contact_tags ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_contact_tags;
CREATE POLICY rakazo_actor_isolation ON recruiting_contact_tags FOR ALL
USING ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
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
ALTER TABLE recruiting_contact_people_pending ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_contact_people_pending;
CREATE POLICY rakazo_actor_isolation ON recruiting_contact_people_pending FOR ALL
USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_campaign_interest ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS campaign_interest_owner_read ON recruiting_campaign_interest;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_campaign_interest;
CREATE POLICY rakazo_actor_isolation ON recruiting_campaign_interest FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_interview_reads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_interview_reads;
CREATE POLICY rakazo_actor_isolation ON recruiting_interview_reads FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_interview_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_interview_events;
CREATE POLICY rakazo_actor_isolation ON recruiting_interview_events FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_inbox_initializations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_inbox_initializations;
CREATE POLICY rakazo_actor_isolation ON recruiting_inbox_initializations FOR ALL
USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_inbox_cursors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_inbox_cursors;
CREATE POLICY rakazo_actor_isolation ON recruiting_inbox_cursors FOR ALL
USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_assessments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_assessments;
CREATE POLICY rakazo_actor_isolation ON recruiting_assessments FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_assessments."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_assessments."roleId"));
ALTER TABLE recruiting_candidate_pages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_candidate_pages;
CREATE POLICY rakazo_actor_isolation ON recruiting_candidate_pages FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_pages."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_pages."roleId") AND EXISTS (SELECT 1 FROM recruiting_role_revisions rev WHERE rev.id=recruiting_candidate_pages."roleRevisionId" AND rev."roleId"=recruiting_candidate_pages."roleId") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_candidate_pages."effectId") AND EXISTS (SELECT 1 FROM artifacts parent WHERE parent."id"=recruiting_candidate_pages."artifactId"));
ALTER TABLE recruiting_candidate_occurrences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_candidate_occurrences;
CREATE POLICY rakazo_actor_isolation ON recruiting_candidate_occurrences FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_occurrences."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_occurrences."roleId") AND EXISTS (SELECT 1 FROM recruiting_candidate_pages page WHERE page."effectId"=recruiting_candidate_occurrences."pageId" AND page."roleId"=recruiting_candidate_occurrences."roleId") AND EXISTS (SELECT 1 FROM recruiting_candidates c WHERE c."roleId"=recruiting_candidate_occurrences."roleId" AND c."candidateKey"=recruiting_candidate_occurrences."candidateKey"));
ALTER TABLE recruiting_crm_imports ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_imports;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_imports FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o WHERE o."pageId"=recruiting_crm_imports."pageId" AND o."rowIndex"=recruiting_crm_imports."rowIndex"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o WHERE o."pageId"=recruiting_crm_imports."pageId" AND o."rowIndex"=recruiting_crm_imports."rowIndex") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_crm_imports."effectId") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_crm_imports."bindingEffectId"));
ALTER TABLE recruiting_replies ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_replies;
CREATE POLICY rakazo_actor_isolation ON recruiting_replies FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_role_revisions parent WHERE parent."id"=recruiting_replies."roleRevisionId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_role_revisions parent WHERE parent."id"=recruiting_replies."roleRevisionId") AND EXISTS (SELECT 1 FROM recruiting_crm_imports parent WHERE parent."effectId"=recruiting_replies."crmImportEffectId") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_replies."effectId") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_replies."emailReadEffectId") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_replies."crmContextReadEffectId"));
ALTER TABLE recruiting_crm_role_contacts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_role_contacts;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_role_contacts FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_crm_roles parent WHERE parent."id"=recruiting_crm_role_contacts."roleId") AND EXISTS (SELECT 1 FROM recruiting_crm_contacts parent WHERE parent."id"=recruiting_crm_role_contacts."contactId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_crm_roles parent WHERE parent."id"=recruiting_crm_role_contacts."roleId") AND EXISTS (SELECT 1 FROM recruiting_crm_contacts parent WHERE parent."id"=recruiting_crm_role_contacts."contactId"));

-- Personal preferences: owner and active membership are required for every operation.
ALTER TABLE ai_data_consents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON ai_data_consents;
CREATE POLICY rakazo_actor_isolation ON ai_data_consents FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON notification_preferences;
CREATE POLICY rakazo_actor_isolation ON notification_preferences FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_inbox_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_inbox_messages;
CREATE POLICY rakazo_actor_isolation ON recruiting_inbox_messages FOR ALL
USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id=role_id AND r."userId"=user_id AND r."spaceId"=space_id) OR EXISTS (SELECT 1 FROM threads t WHERE t.id=thread_id AND t."userId"=user_id AND t."spaceId"=space_id)))
WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id=role_id AND r."userId"=user_id AND r."spaceId"=space_id) OR EXISTS (SELECT 1 FROM threads t WHERE t.id=thread_id AND t."userId"=user_id AND t."spaceId"=space_id)));
ALTER TABLE recruiting_inbox_index_progress ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_inbox_index_progress;
CREATE POLICY rakazo_actor_isolation ON recruiting_inbox_index_progress FOR ALL
USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
-- Every other user-data table: model transcripts, memory, credentials, bots, connections and
-- spend. Owner rows by user and Space; Space-wide rows (team computer, approval rules, Space
-- secrets) by Space; credentials and devices by user; child rows through their protected parent.
-- Not here: auth and membership (Better Auth and the membership check read them), deployment
-- settings and billing (privileged by design), the messaging/agent-network, board and cloud-agent
-- tables and the tables plan step 12c / class F removes.
ALTER TABLE agent_skills ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON agent_skills;
CREATE POLICY rakazo_actor_isolation ON agent_skills FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE bot_mcp_servers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON bot_mcp_servers;
CREATE POLICY rakazo_actor_isolation ON bot_mcp_servers FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=bot_mcp_servers."botId") AND EXISTS (SELECT 1 FROM mcp_servers p WHERE p.id=bot_mcp_servers."serverId"));
ALTER TABLE bot_secrets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON bot_secrets;
CREATE POLICY rakazo_actor_isolation ON bot_secrets FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=bot_secrets."botId"));
ALTER TABLE bot_sections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON bot_sections;
CREATE POLICY rakazo_actor_isolation ON bot_sections FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE bots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON bots;
CREATE POLICY rakazo_actor_isolation ON bots FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND (bots."computerId" IS NULL OR EXISTS (SELECT 1 FROM computers p WHERE p.id=bots."computerId")));
ALTER TABLE capability_installs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON capability_installs;
CREATE POLICY rakazo_actor_isolation ON capability_installs FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE chat_groups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON chat_groups;
CREATE POLICY rakazo_actor_isolation ON chat_groups FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE connections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON connections;
CREATE POLICY rakazo_actor_isolation ON connections FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE conversation_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON conversation_sessions;
CREATE POLICY rakazo_actor_isolation ON conversation_sessions FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM threads p WHERE p.id=conversation_sessions."threadId") AND EXISTS (SELECT 1 FROM bots p WHERE p.id=conversation_sessions."botId"));
ALTER TABLE mcp_oauth_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON mcp_oauth_sessions;
CREATE POLICY rakazo_actor_isolation ON mcp_oauth_sessions FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE mcp_servers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON mcp_servers;
CREATE POLICY rakazo_actor_isolation ON mcp_servers FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE memory_documents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON memory_documents;
CREATE POLICY rakazo_actor_isolation ON memory_documents FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND (memory_documents."botId" IS NULL OR EXISTS (SELECT 1 FROM bots p WHERE p.id=memory_documents."botId")));
ALTER TABLE model_oauth_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON model_oauth_sessions;
CREATE POLICY rakazo_actor_isolation ON model_oauth_sessions FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE recruiting_crm_sync_passes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_crm_sync_passes;
CREATE POLICY rakazo_actor_isolation ON recruiting_crm_sync_passes FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE routines ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON routines;
CREATE POLICY rakazo_actor_isolation ON routines FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=routines."botId") AND (routines."threadId" IS NULL OR EXISTS (SELECT 1 FROM threads p WHERE p.id=routines."threadId")));
ALTER TABLE scratchpad_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON scratchpad_items;
CREATE POLICY rakazo_actor_isolation ON scratchpad_items FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=scratchpad_items."botId"));
ALTER TABLE space_model_preferences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON space_model_preferences;
CREATE POLICY rakazo_actor_isolation ON space_model_preferences FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE space_voice_preferences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON space_voice_preferences;
CREATE POLICY rakazo_actor_isolation ON space_voice_preferences FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE taught_skills ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON taught_skills;
CREATE POLICY rakazo_actor_isolation ON taught_skills FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=taught_skills."botId"));
ALTER TABLE usage_records ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON usage_records;
CREATE POLICY rakazo_actor_isolation ON usage_records FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND (usage_records."botId" IS NULL OR EXISTS (SELECT 1 FROM bots p WHERE p.id=usage_records."botId")) AND (usage_records."roleId" IS NULL OR EXISTS (SELECT 1 FROM recruiting_roles p WHERE p.id=usage_records."roleId")));
ALTER TABLE action_approval_rules ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON action_approval_rules;
CREATE POLICY rakazo_actor_isolation ON action_approval_rules FOR ALL
USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE agent_secrets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON agent_secrets;
CREATE POLICY rakazo_actor_isolation ON agent_secrets FOR ALL
USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE bot_deletions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON bot_deletions;
CREATE POLICY rakazo_actor_isolation ON bot_deletions FOR ALL
USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE computers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON computers;
CREATE POLICY rakazo_actor_isolation ON computers FOR ALL
USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE secrets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON secrets;
CREATE POLICY rakazo_actor_isolation ON secrets FOR ALL
USING (("userId" = NULLIF(current_setting('app.user_id', true), '') AND ("spaceId" IS NULL OR "spaceId" = NULLIF(current_setting('app.space_id', true), '')) OR "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM agent_secrets a WHERE a."secretId"=secrets.id)) AND (SELECT public.rakazo_actor_member()))
WITH CHECK (("userId" = NULLIF(current_setting('app.user_id', true), '') AND ("spaceId" IS NULL OR "spaceId" = NULLIF(current_setting('app.space_id', true), '')) OR "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND EXISTS (SELECT 1 FROM agent_secrets a WHERE a."secretId"=secrets.id)) AND (SELECT public.rakazo_actor_member()));
ALTER TABLE user_model_credentials ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON user_model_credentials;
CREATE POLICY rakazo_actor_isolation ON user_model_credentials FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE user_voice_credentials ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON user_voice_credentials;
CREATE POLICY rakazo_actor_isolation ON user_voice_credentials FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE push_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON push_tokens;
CREATE POLICY rakazo_actor_isolation ON push_tokens FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE session_entries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON session_entries;
CREATE POLICY rakazo_actor_isolation ON session_entries FOR ALL
USING (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_entries."sessionId"))
WITH CHECK (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_entries."sessionId"));
ALTER TABLE session_inputs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON session_inputs;
CREATE POLICY rakazo_actor_isolation ON session_inputs FOR ALL
USING (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_inputs."sessionId"))
WITH CHECK (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_inputs."sessionId"));
ALTER TABLE session_list_elements ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON session_list_elements;
CREATE POLICY rakazo_actor_isolation ON session_list_elements FOR ALL
USING (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_list_elements."sessionId"))
WITH CHECK (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_list_elements."sessionId"));
ALTER TABLE session_usage ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON session_usage;
CREATE POLICY rakazo_actor_isolation ON session_usage FOR ALL
USING (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_usage."sessionId"))
WITH CHECK (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_usage."sessionId"));
ALTER TABLE session_values ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON session_values;
CREATE POLICY rakazo_actor_isolation ON session_values FOR ALL
USING (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_values."sessionId"))
WITH CHECK (EXISTS (SELECT 1 FROM conversation_sessions p WHERE p.id=session_values."sessionId"));
ALTER TABLE memory_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_skill_revisions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON agent_skill_revisions;
CREATE POLICY rakazo_actor_isolation ON agent_skill_revisions FOR SELECT
USING (EXISTS (SELECT 1 FROM public.agent_skills p WHERE p.id=agent_skill_revisions."skillId"));
DROP POLICY IF EXISTS rakazo_actor_isolation ON memory_revisions;
CREATE POLICY rakazo_actor_isolation ON memory_revisions FOR ALL
USING (EXISTS (SELECT 1 FROM memory_documents p WHERE p.id=memory_revisions."documentId"))
WITH CHECK (EXISTS (SELECT 1 FROM memory_documents p WHERE p.id=memory_revisions."documentId"));
ALTER TABLE message_embeddings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON message_embeddings;
CREATE POLICY rakazo_actor_isolation ON message_embeddings FOR ALL
USING (EXISTS (SELECT 1 FROM messages p WHERE p.id=message_embeddings."messageId"))
WITH CHECK (EXISTS (SELECT 1 FROM messages p WHERE p.id=message_embeddings."messageId"));
ALTER TABLE chat_group_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON chat_group_members;
CREATE POLICY rakazo_actor_isolation ON chat_group_members FOR ALL
USING (EXISTS (SELECT 1 FROM chat_groups p WHERE p.id=chat_group_members."groupId"))
WITH CHECK (EXISTS (SELECT 1 FROM chat_groups p WHERE p.id=chat_group_members."groupId"));
ALTER TABLE computer_updates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON computer_updates;
CREATE POLICY rakazo_actor_isolation ON computer_updates FOR ALL
USING (EXISTS (SELECT 1 FROM computers p WHERE p.id=computer_updates."computerId"))
WITH CHECK (EXISTS (SELECT 1 FROM computers p WHERE p.id=computer_updates."computerId"));
ALTER TABLE computer_execution_leases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON computer_execution_leases;
CREATE POLICY rakazo_actor_isolation ON computer_execution_leases FOR ALL
USING (EXISTS (SELECT 1 FROM computers p WHERE p.id=computer_execution_leases."computerId"))
WITH CHECK (EXISTS (SELECT 1 FROM computers p WHERE p.id=computer_execution_leases."computerId"));
DROP POLICY IF EXISTS rakazo_actor_share ON routines;
CREATE POLICY rakazo_actor_share ON routines FOR SELECT USING (shared AND "sharedFromId" IS NULL AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
CREATE OR REPLACE FUNCTION public.rakazo_actor_shared_routine_bot(bot_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $shared$
  SELECT EXISTS (SELECT 1 FROM public.routines r WHERE r."botId"=bot_id AND r.shared
    AND r."sharedFromId" IS NULL AND r."spaceId"=NULLIF(current_setting('app.space_id', true), ''))
$shared$;
DROP POLICY IF EXISTS rakazo_actor_share ON bots;
CREATE POLICY rakazo_actor_share ON bots FOR SELECT USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND public.rakazo_actor_shared_routine_bot(id));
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
ALTER TABLE message_feedback ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON message_feedback;
CREATE POLICY rakazo_actor_isolation ON message_feedback FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM messages p WHERE p.id=message_feedback."reactionMessageId") AND EXISTS (SELECT 1 FROM messages p WHERE p.id=message_feedback."messageId"));
ALTER TABLE cloud_agents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON cloud_agents;
CREATE POLICY rakazo_actor_isolation ON cloud_agents FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM threads p WHERE p.id=cloud_agents."threadId"));
ALTER TABLE external_conversations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON external_conversations;
CREATE POLICY rakazo_actor_isolation ON external_conversations FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=external_conversations."botId"));
ALTER TABLE external_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON external_messages;
CREATE POLICY rakazo_actor_isolation ON external_messages FOR ALL
USING (EXISTS (SELECT 1 FROM external_conversations p WHERE p.id=external_messages."externalConversationId"))
WITH CHECK (EXISTS (SELECT 1 FROM external_conversations p WHERE p.id=external_messages."externalConversationId") AND (external_messages."runId" IS NULL OR EXISTS (SELECT 1 FROM runs p WHERE p.id=external_messages."runId")) AND (external_messages."threadMessageId" IS NULL OR EXISTS (SELECT 1 FROM messages p WHERE p.id=external_messages."threadMessageId")));
ALTER TABLE messaging_identities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON messaging_identities;
CREATE POLICY rakazo_actor_isolation ON messaging_identities FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=messaging_identities."botId"));
ALTER TABLE messaging_link_codes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON messaging_link_codes;
CREATE POLICY rakazo_actor_isolation ON messaging_link_codes FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM bots p WHERE p.id=messaging_link_codes."botId"));
ALTER TABLE messaging_channels ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON messaging_channels;
CREATE POLICY rakazo_actor_isolation ON messaging_channels FOR ALL
USING (EXISTS (SELECT 1 FROM threads p WHERE p.id=messaging_channels."threadId"))
WITH CHECK (EXISTS (SELECT 1 FROM threads p WHERE p.id=messaging_channels."threadId"));
ALTER TABLE messaging_channel_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON messaging_channel_members;
CREATE POLICY rakazo_actor_isolation ON messaging_channel_members FOR ALL
USING (EXISTS (SELECT 1 FROM messaging_channels p WHERE p.id=messaging_channel_members."channelId"))
WITH CHECK (EXISTS (SELECT 1 FROM messaging_channels p WHERE p.id=messaging_channel_members."channelId") AND (messaging_channel_members."identityId" IS NULL OR EXISTS (SELECT 1 FROM messaging_identities p WHERE p.id=messaging_channel_members."identityId")));
ALTER TABLE messaging_outbound ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON messaging_outbound;
CREATE POLICY rakazo_actor_isolation ON messaging_outbound FOR ALL
USING ((messaging_outbound."identityId" IS NOT NULL AND EXISTS (SELECT 1 FROM messaging_identities p WHERE p.id=messaging_outbound."identityId") OR messaging_outbound."threadId" IS NOT NULL AND EXISTS (SELECT 1 FROM threads p WHERE p.id=messaging_outbound."threadId")))
WITH CHECK ((messaging_outbound."identityId" IS NOT NULL AND EXISTS (SELECT 1 FROM messaging_identities p WHERE p.id=messaging_outbound."identityId") OR messaging_outbound."threadId" IS NOT NULL AND EXISTS (SELECT 1 FROM threads p WHERE p.id=messaging_outbound."threadId")));
ALTER TABLE boards ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON boards;
CREATE POLICY rakazo_actor_isolation ON boards FOR ALL
USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON tickets;
CREATE POLICY rakazo_actor_isolation ON tickets FOR ALL
USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM boards p WHERE p.id=tickets."boardId"));
ALTER TABLE ticket_comments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON ticket_comments;
CREATE POLICY rakazo_actor_isolation ON ticket_comments FOR ALL
USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM tickets p WHERE p.id=ticket_comments."ticketId"));
ALTER TABLE sending_mailbox_assignments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON sending_mailbox_assignments;
CREATE POLICY rakazo_actor_isolation ON sending_mailbox_assignments FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()));
COMMIT;
