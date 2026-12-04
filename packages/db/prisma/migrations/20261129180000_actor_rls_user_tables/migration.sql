SET statement_timeout = 0;
-- Existing protected installations receive the same policies as the explicit rollout.
-- Installations without actor RLS stay opt-in through prisma/rls/first-batch.sql.
-- Every other user-data table: model transcripts, memory, credentials, bots, connections and
-- spend. Owner rows by user and Space; Space-wide rows (team computer, approval rules, Space
-- secrets) by Space; credentials and devices by user; child rows through their protected parent.
-- Not here: auth and membership (Better Auth and the membership check read them), deployment
-- settings and billing (privileged by design), the messaging/agent-network, board and cloud-agent
-- tables and the tables plan step 12c / class F removes.
DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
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
    ALTER TABLE space_memory_configs ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON space_memory_configs;
    CREATE POLICY rakazo_actor_isolation ON space_memory_configs FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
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
  END IF;
END
$rls$;
