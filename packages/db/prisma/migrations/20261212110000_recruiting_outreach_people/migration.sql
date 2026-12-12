SET statement_timeout = 0;

-- What the mail service knows about each person a role emails: waiting (and the next time the
-- sending hours open), emailed, replied, paused, stopped, bounced. A background read of the
-- campaign's leads and the send receipts write it; the Sent emails page reads it instead of asking
-- the mail service on every load (read standard, 2026-12-10).
CREATE TABLE recruiting_outreach_people (
  "userId" text NOT NULL,
  "spaceId" text NOT NULL,
  "mcpServerId" text NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  "campaignId" text NOT NULL,
  email text NOT NULL,
  "roleId" text REFERENCES recruiting_roles(id) ON DELETE SET NULL,
  status text NOT NULL CHECK (status IN ('waiting','sent','replied','paused','stopped','bounced','unsubscribed')),
  "queuedAt" timestamp(3),
  "lastSentAt" timestamp(3),
  "lastReplyAt" timestamp(3),
  "nextAt" timestamp(3),
  "observedAt" timestamp(3) NOT NULL,
  PRIMARY KEY ("userId", "spaceId", "mcpServerId", "campaignId", email)
);
CREATE INDEX recruiting_outreach_people_role_idx ON recruiting_outreach_people ("userId", "spaceId", "roleId");

ALTER TABLE recruiting_outreach_people ENABLE ROW LEVEL SECURITY;
DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    CREATE POLICY rakazo_actor_isolation ON recruiting_outreach_people FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE ON recruiting_outreach_people TO rakazo_actor;
  END IF;
END
$rls$;

-- An open Sent emails page re-reads when a person's state changes. A background pass that saw
-- nothing new only moves observedAt and announces nothing (the 12-12 refresh storm came from a
-- re-observation announced as a change).
CREATE TRIGGER recruiting_outreach_people_signal_change AFTER INSERT OR DELETE ON recruiting_outreach_people
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER recruiting_outreach_people_signal_update AFTER UPDATE ON recruiting_outreach_people
  FOR EACH ROW WHEN ((to_jsonb(OLD) - 'observedAt') IS DISTINCT FROM (to_jsonb(NEW) - 'observedAt'))
  EXECUTE FUNCTION rakazo_signal_recruiting_change();
