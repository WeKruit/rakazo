SET statement_timeout = 0;

-- Deleting a row checks every table that refers to it. A foreign key without an index that
-- starts with its columns makes that check read the whole table: on production, deleting a
-- nearly empty account timed out after 68-90 s (12-13). These tables are small; the large ones
-- get their index without a write lock in the migrations that follow.
CREATE INDEX IF NOT EXISTS "action_approval_rules_createdByUserId_idx" ON "action_approval_rules"("createdByUserId");
CREATE INDEX IF NOT EXISTS "agent_secrets_createdByUserId_idx" ON "agent_secrets"("createdByUserId");
CREATE INDEX IF NOT EXISTS "ai_data_consents_spaceId_idx" ON "ai_data_consents"("spaceId");
CREATE INDEX IF NOT EXISTS "bot_sections_userId_idx" ON "bot_sections"("userId");
CREATE INDEX IF NOT EXISTS "external_conversations_botId_idx" ON "external_conversations"("botId");
CREATE INDEX IF NOT EXISTS "invitation_inviterId_idx" ON "invitation"("inviterId");
CREATE INDEX IF NOT EXISTS "mcp_oauth_sessions_serverId_idx" ON "mcp_oauth_sessions"("serverId");
CREATE INDEX IF NOT EXISTS "mcp_servers_secretId_idx" ON "mcp_servers"("secretId");
CREATE INDEX IF NOT EXISTS "messaging_identities_spaceId_idx" ON "messaging_identities"("spaceId");
CREATE INDEX IF NOT EXISTS "model_oauth_sessions_spaceId_idx" ON "model_oauth_sessions"("spaceId");
CREATE INDEX IF NOT EXISTS "received_file_receipts_userId_idx" ON "received_file_receipts"("userId");
CREATE INDEX IF NOT EXISTS "recruiting_calendar_holds_roleId_idx" ON "recruiting_calendar_holds"("roleId");
CREATE INDEX IF NOT EXISTS "recruiting_campaign_interest_mcpServerId_idx" ON "recruiting_campaign_interest"("mcpServerId");
CREATE INDEX IF NOT EXISTS "recruiting_candidate_notes_ownerUserId_idx" ON "recruiting_candidate_notes"("ownerUserId");
CREATE INDEX IF NOT EXISTS "recruiting_candidate_notes_roleId_idx" ON "recruiting_candidate_notes"("roleId");
CREATE INDEX IF NOT EXISTS "recruiting_candidate_pages_roleRevisionId_idx" ON "recruiting_candidate_pages"("roleRevisionId");
CREATE INDEX IF NOT EXISTS "recruiting_contact_people_builds_space_id_idx" ON "recruiting_contact_people_builds"("space_id");
CREATE INDEX IF NOT EXISTS "recruiting_contact_tags_ownerUserId_idx" ON "recruiting_contact_tags"("ownerUserId");
CREATE INDEX IF NOT EXISTS "recruiting_crm_campaigns_mcpServerId_idx" ON "recruiting_crm_campaigns"("mcpServerId");
CREATE INDEX IF NOT EXISTS "recruiting_crm_campaigns_spaceId_idx" ON "recruiting_crm_campaigns"("spaceId");
CREATE INDEX IF NOT EXISTS "recruiting_crm_imports_pageId_rowIndex_idx" ON "recruiting_crm_imports"("pageId", "rowIndex");
CREATE INDEX IF NOT EXISTS "recruiting_crm_roles_mcpServerId_idx" ON "recruiting_crm_roles"("mcpServerId");
CREATE INDEX IF NOT EXISTS "recruiting_crm_roles_spaceId_idx" ON "recruiting_crm_roles"("spaceId");
CREATE INDEX IF NOT EXISTS "recruiting_crm_sync_passes_spaceId_idx" ON "recruiting_crm_sync_passes"("spaceId");
CREATE INDEX IF NOT EXISTS "recruiting_crm_sync_progress_spaceId_idx" ON "recruiting_crm_sync_progress"("spaceId");
CREATE INDEX IF NOT EXISTS "recruiting_inbox_cursors_space_id_idx" ON "recruiting_inbox_cursors"("space_id");
CREATE INDEX IF NOT EXISTS "recruiting_inbox_index_progress_space_id_idx" ON "recruiting_inbox_index_progress"("space_id");
CREATE INDEX IF NOT EXISTS "recruiting_inbox_initializations_space_id_idx" ON "recruiting_inbox_initializations"("space_id");
CREATE INDEX IF NOT EXISTS "recruiting_outreach_people_mcpServerId_idx" ON "recruiting_outreach_people"("mcpServerId");
CREATE INDEX IF NOT EXISTS "recruiting_outreach_people_roleId_idx" ON "recruiting_outreach_people"("roleId");
CREATE INDEX IF NOT EXISTS "recruiting_reminders_roleId_idx" ON "recruiting_reminders"("roleId");
CREATE INDEX IF NOT EXISTS "recruiting_reminders_spaceId_idx" ON "recruiting_reminders"("spaceId");
CREATE INDEX IF NOT EXISTS "recruiting_replies_crmContextReadEffectId_idx" ON "recruiting_replies"("crmContextReadEffectId");
CREATE INDEX IF NOT EXISTS "recruiting_replies_emailReadEffectId_idx" ON "recruiting_replies"("emailReadEffectId");
CREATE INDEX IF NOT EXISTS "recruiting_role_campaigns_roleId_idx" ON "recruiting_role_campaigns"("roleId");
CREATE INDEX IF NOT EXISTS "recruiting_role_campaigns_runId_idx" ON "recruiting_role_campaigns"("runId");
CREATE INDEX IF NOT EXISTS "recruiting_roles_sourceThreadId_idx" ON "recruiting_roles"("sourceThreadId");
CREATE INDEX IF NOT EXISTS "recruiting_sending_mailboxes_mcpServerId_idx" ON "recruiting_sending_mailboxes"("mcpServerId");
CREATE INDEX IF NOT EXISTS "recruiting_sending_mailboxes_spaceId_idx" ON "recruiting_sending_mailboxes"("spaceId");
CREATE INDEX IF NOT EXISTS "routines_botId_idx" ON "routines"("botId");
CREATE INDEX IF NOT EXISTS "scratchpad_items_botId_idx" ON "scratchpad_items"("botId");
CREATE INDEX IF NOT EXISTS "secrets_spaceId_idx" ON "secrets"("spaceId");
CREATE INDEX IF NOT EXISTS "space_members_spaceId_organizationId_idx" ON "space_members"("spaceId", "organizationId");
CREATE INDEX IF NOT EXISTS "space_model_preferences_credentialId_userId_idx" ON "space_model_preferences"("credentialId", "userId");
CREATE INDEX IF NOT EXISTS "space_voice_preferences_credentialId_userId_idx" ON "space_voice_preferences"("credentialId", "userId");
CREATE INDEX IF NOT EXISTS "threads_activeRecruitingRoleId_idx" ON "threads"("activeRecruitingRoleId");
CREATE INDEX IF NOT EXISTS "ticket_comments_authorBotId_idx" ON "ticket_comments"("authorBotId");
CREATE INDEX IF NOT EXISTS "ticket_comments_authorUserId_idx" ON "ticket_comments"("authorUserId");
CREATE INDEX IF NOT EXISTS "ticket_comments_spaceId_idx" ON "ticket_comments"("spaceId");
CREATE INDEX IF NOT EXISTS "tickets_assigneeBotId_idx" ON "tickets"("assigneeBotId");
CREATE INDEX IF NOT EXISTS "tickets_createdByBotId_idx" ON "tickets"("createdByBotId");
CREATE INDEX IF NOT EXISTS "tickets_createdByUserId_idx" ON "tickets"("createdByUserId");
