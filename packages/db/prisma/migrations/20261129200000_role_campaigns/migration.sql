SET statement_timeout = 0;
-- A role's campaign is stored once, in its own row (plan step 16 class D, audit 11 D12), instead of
-- as an `instantly_role_campaign` receipt whose JSON every reader queried.
-- Back up external_effects before applying; down.sql puts the receipts back from these rows.
CREATE TABLE "recruiting_role_campaigns" (
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "roleId" TEXT,
  "mcpServerId" TEXT NOT NULL,
  "runId" TEXT,
  "link" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "campaignName" TEXT,
  "eaccount" TEXT,
  "state" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "recruiting_role_campaigns_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recruiting_role_campaigns_key_key" ON "recruiting_role_campaigns"("key");
CREATE INDEX "recruiting_role_campaigns_spaceId_campaignId_idx" ON "recruiting_role_campaigns"("spaceId", "campaignId");
CREATE INDEX "recruiting_role_campaigns_spaceId_roleId_idx" ON "recruiting_role_campaigns"("spaceId", "roleId");
CREATE INDEX "recruiting_role_campaigns_mcpServerId_userId_idx" ON "recruiting_role_campaigns"("mcpServerId", "userId");
ALTER TABLE "recruiting_role_campaigns" ADD CONSTRAINT "recruiting_role_campaigns_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_role_campaigns" ADD CONSTRAINT "recruiting_role_campaigns_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_role_campaigns" ADD CONSTRAINT "recruiting_role_campaigns_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "recruiting_role_campaigns" ADD CONSTRAINT "recruiting_role_campaigns_mcpServerId_fkey" FOREIGN KEY ("mcpServerId") REFERENCES "mcp_servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_role_campaigns" ADD CONSTRAINT "recruiting_role_campaigns_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Each completed receipt of a role whose connection still exists becomes one row (a deleted
-- role's campaign too, without its role); the campaign's id, name and mailbox move to columns
-- and the rest of the receipt is the row's state.
INSERT INTO "recruiting_role_campaigns"
  ("id", "key", "spaceId", "userId", "roleId", "mcpServerId", "runId", "link", "campaignId",
   "campaignName", "eaccount", "state", "createdAt", "updatedAt")
SELECT e.id, e."idempotencyKey", e."spaceId", r."userId", role.id, server.id, e."runId",
  CASE WHEN e."idempotencyKey" LIKE '%:history' THEN 'history'
       WHEN e."idempotencyKey" LIKE '%:campaign:%' THEN 'sequence'
       ELSE 'own' END,
  e.result->>'campaignId', e.result->>'campaignName', e.result->>'eaccount',
  (e.result - 'campaignId' - 'campaignName' - 'eaccount')
    || CASE WHEN e.request->>'importedHistory' = 'true' THEN '{"importedHistory": true}'::jsonb ELSE '{}'::jsonb END,
  e."createdAt", e."updatedAt"
FROM "external_effects" e
JOIN "runs" r ON r.id = e."runId"
LEFT JOIN "recruiting_roles" role ON role.id = e.request->>'roleId' AND role."spaceId" = e."spaceId"
JOIN "mcp_servers" server ON server.id = e.request->>'serverId'
WHERE e.kind = 'instantly_role_campaign' AND e.status = 'completed'
  AND e.request->>'roleId' IS NOT NULL
  AND jsonb_typeof(e.result) = 'object' AND e.result->>'campaignId' IS NOT NULL;

-- The copied receipts go: a role's campaign has one place. Left as receipts: the one-off campaigns
-- made before every email belonged to a role (`instantly-direct-campaign:` keys, no role), which
-- still prove a reply's sender, and receipts whose connection was deleted.
DELETE FROM "external_effects" e USING "recruiting_role_campaigns" c WHERE e.id = c.id;
