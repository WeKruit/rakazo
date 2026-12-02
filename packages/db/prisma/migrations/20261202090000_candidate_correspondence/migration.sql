BEGIN;
CREATE TABLE recruiting_candidate_conversations (
  id text PRIMARY KEY,
  role_id text NOT NULL REFERENCES recruiting_roles(id) ON DELETE CASCADE,
  candidate_key text NOT NULL,
  session_owner_id text,
  native_parent_id text,
  agent_id text,
  startup_invocation text,
  startup_fence integer,
  UNIQUE (role_id, candidate_key),
  UNIQUE (native_parent_id, agent_id)
);
CREATE TABLE recruiting_candidate_conversation_messages (
  conversation_id text NOT NULL REFERENCES recruiting_candidate_conversations(id) ON DELETE CASCADE,
  inbox_id text NOT NULL REFERENCES recruiting_inbox_messages(id) ON DELETE CASCADE,
  source_id text NOT NULL,
  mailbox text NOT NULL,
  address text NOT NULL,
  provider_thread_id text NOT NULL,
  invocation_id text,
  invocation_fence integer,
  withdrawn_at timestamp(3),
  delivered_at timestamp(3),
  PRIMARY KEY (conversation_id, inbox_id)
);
CREATE INDEX recruiting_candidate_correspondence_thread_idx
  ON recruiting_candidate_conversation_messages (source_id, mailbox, provider_thread_id, address);
DO $$
DECLARE grantee_name text;
BEGIN
  IF to_regprocedure('public.rakazo_actor_member()') IS NOT NULL THEN
    ALTER TABLE recruiting_candidate_conversations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE recruiting_candidate_conversation_messages ENABLE ROW LEVEL SECURITY;
    CREATE POLICY rakazo_actor_isolation ON recruiting_candidate_conversations FOR ALL
      USING (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = role_id))
      WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = role_id));
    CREATE POLICY rakazo_actor_isolation ON recruiting_candidate_conversation_messages FOR ALL
      USING (EXISTS (SELECT 1 FROM recruiting_candidate_conversations c WHERE c.id = conversation_id))
      WITH CHECK (EXISTS (SELECT 1 FROM recruiting_candidate_conversations c JOIN recruiting_inbox_messages m
        ON m.role_id = c.role_id WHERE c.id = conversation_id AND m.id = inbox_id));
  END IF;
  FOR grantee_name IN
    SELECT DISTINCT r.rolname FROM pg_class c, LATERAL aclexplode(c.relacl) a
    JOIN pg_roles r ON r.oid=a.grantee
    WHERE c.oid='public.recruiting_inbox_messages'::regclass AND a.privilege_type='INSERT' AND r.oid <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.recruiting_candidate_conversations, public.recruiting_candidate_conversation_messages TO %I',grantee_name);
  END LOOP;
END $$;
COMMIT;
