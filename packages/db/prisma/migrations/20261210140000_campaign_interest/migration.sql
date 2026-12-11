SET statement_timeout = 0;

-- How many of a role campaign's leads the mail service marks interested or further, saved by the
-- campaign read that saw every lead. Home and the Sequence page read this row instead of asking the
-- mail service on every page load (three provider calls, 8–12 s per role on stage 12-10).
CREATE TABLE recruiting_campaign_interest (
  "roleId" text NOT NULL REFERENCES recruiting_roles(id) ON DELETE CASCADE,
  "mcpServerId" text NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  "campaignId" text NOT NULL,
  "userId" text NOT NULL,
  "spaceId" text NOT NULL,
  "sourceRevision" integer NOT NULL,
  interested integer NOT NULL CHECK (interested >= 0),
  leads integer NOT NULL CHECK (leads >= 0),
  "observedAt" timestamp(3) NOT NULL,
  PRIMARY KEY ("roleId", "mcpServerId", "campaignId")
);

ALTER TABLE recruiting_campaign_interest ENABLE ROW LEVEL SECURITY;
CREATE POLICY campaign_interest_owner_read ON recruiting_campaign_interest FOR SELECT USING (
  "userId"=NULLIF(current_setting('app.user_id',true),'') AND "spaceId"=NULLIF(current_setting('app.space_id',true),'')
  AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId"="spaceId" AND m."userId"="userId")
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT ON recruiting_campaign_interest TO rakazo_actor;
  END IF;
END $$;
