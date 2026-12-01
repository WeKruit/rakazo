SET statement_timeout = 0;
-- Row-level security for the remaining user-data tables (plan step 11, "RLS on every user table"):
-- cloud agents, team-chat conversations and their messages, messaging identities, link codes,
-- channels, channel members and outbound messages, the Space board with its tickets and comments,
-- and the mailboxes the deployment owner assigned to a person. Owner rows by user and Space; the
-- board by Space; a person's mailbox assignments by person; child rows through their protected
-- parent. Webhooks, delivery and the deployment owner's actions on other accounts keep the
-- privileged client. Installations without actor RLS stay opt-in through prisma/rls/first-batch.sql.
DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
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
  END IF;
END
$rls$;
