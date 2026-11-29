-- Reverse of migration.sql: the default choice becomes a receipt again (on the run that set up
-- the address), then the table goes. The sender receipts were never removed. A draft's readback
-- stays on its role campaign row, which the earlier code reads too.
INSERT INTO "external_effects" ("id", "spaceId", "runId", "kind", "idempotencyKey", "status", "request", "result", "createdAt", "updatedAt")
SELECT DISTINCT ON (m."userId", m."spaceId")
  'sender-default-' || m.id, m."spaceId", e."runId", 'instantly_sender_default',
  'instantly-sender-default:' || m."userId" || ':' || m."spaceId", 'completed',
  jsonb_strip_nulls(jsonb_build_object('serverId', m."mcpServerId")), jsonb_build_object('email', m.email),
  m."defaultAt", m."defaultAt"
FROM "recruiting_sending_mailboxes" m JOIN "external_effects" e ON e.id = m.id
WHERE m."defaultAt" IS NOT NULL
ORDER BY m."userId", m."spaceId", m."defaultAt" DESC
ON CONFLICT ("idempotencyKey") DO NOTHING;
DROP TABLE "recruiting_sending_mailboxes";
