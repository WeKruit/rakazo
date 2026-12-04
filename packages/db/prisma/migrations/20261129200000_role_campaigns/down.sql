-- Puts each role campaign back as the `instantly_role_campaign` receipt it was, then drops the table.
-- Rows whose run was deleted have no run to hang a receipt on and are not restored; a deleted
-- role's row is restored without its role id.
INSERT INTO "external_effects" ("id", "spaceId", "runId", "kind", "idempotencyKey", "status", "request", "result", "createdAt", "updatedAt")
SELECT c.id, c."spaceId", c."runId", 'instantly_role_campaign', c.key, 'completed',
  jsonb_strip_nulls(jsonb_build_object('roleId', c."roleId", 'serverId', c."mcpServerId"))
    || CASE WHEN c.state->>'importedHistory' = 'true' THEN '{"importedHistory": true}'::jsonb ELSE '{}'::jsonb END,
  (c.state - 'importedHistory') || jsonb_strip_nulls(jsonb_build_object('campaignId', c."campaignId", 'campaignName', c."campaignName", 'eaccount', c.eaccount)),
  c."createdAt", c."updatedAt"
FROM "recruiting_role_campaigns" c
WHERE c."runId" IS NOT NULL
ON CONFLICT ("idempotencyKey") DO NOTHING;
DROP TABLE "recruiting_role_campaigns";
