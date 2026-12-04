SET statement_timeout = 0;
-- A confirmed sending address and the recruiter's default address are stored once, in their own
-- rows (plan step 16 class D), instead of being read out of receipt JSON. The
-- `instantly_sender_account` receipts stay: they guard against ordering one address twice and
-- count against the account's address limit. `instantly_sender_default` rows were only the
-- choice, which is now `defaultAt`, so they go. A draft's saved readback moves onto its role
-- campaign row, where the Sequence page already reads it.
-- Back up external_effects before applying; down.sql puts the default receipts back.
CREATE TABLE "recruiting_sending_mailboxes" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "mcpServerId" TEXT,
  "displayName" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "attached" BOOLEAN NOT NULL DEFAULT false,
  "emailProvider" INTEGER,
  "defaultAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "recruiting_sending_mailboxes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recruiting_sending_mailboxes_email_key" ON "recruiting_sending_mailboxes"("email");
CREATE INDEX "recruiting_sending_mailboxes_userId_spaceId_idx" ON "recruiting_sending_mailboxes"("userId", "spaceId");
ALTER TABLE "recruiting_sending_mailboxes" ADD CONSTRAINT "recruiting_sending_mailboxes_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_sending_mailboxes" ADD CONSTRAINT "recruiting_sending_mailboxes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_sending_mailboxes" ADD CONSTRAINT "recruiting_sending_mailboxes_mcpServerId_fkey" FOREIGN KEY ("mcpServerId") REFERENCES "mcp_servers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Each completed sender receipt the account owns (its run's user, in its own space) with a
-- whole sender becomes one row, keeping the receipt's id and creation time (the address order).
INSERT INTO "recruiting_sending_mailboxes"
  ("id", "email", "spaceId", "userId", "mcpServerId", "displayName", "domain", "attached",
   "emailProvider", "createdAt", "updatedAt")
SELECT e.id, e.result->>'email', e."spaceId", r."userId", server.id, e.result->>'displayName',
  e.result->>'domain', COALESCE(e.result->'attached' = 'true'::jsonb, false),
  CASE WHEN jsonb_typeof(e.result->'emailProvider') = 'number' THEN (e.result->>'emailProvider')::int END,
  e."createdAt", e."updatedAt"
FROM "external_effects" e
JOIN "runs" r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
LEFT JOIN "mcp_servers" server ON server.id = e.request->>'serverId'
WHERE e.kind = 'instantly_sender_account' AND e.status = 'completed'
  AND jsonb_typeof(e.result->'email') = 'string'
  AND jsonb_typeof(e.result->'displayName') = 'string'
  AND jsonb_typeof(e.result->'domain') = 'string'
  AND (e.result->'attached' = 'true'::jsonb OR jsonb_typeof(e.result->'emailProvider') = 'number');

-- The recruiter's chosen default.
UPDATE "recruiting_sending_mailboxes" m SET "defaultAt" = d."updatedAt"
FROM "external_effects" d JOIN "runs" r ON r.id = d."runId"
WHERE d.kind = 'instantly_sender_default' AND d.status = 'completed'
  AND d."spaceId" = m."spaceId" AND r."spaceId" = m."spaceId" AND r."userId" = m."userId"
  AND d.result->>'email' = m.email;
DELETE FROM "external_effects" WHERE kind = 'instantly_sender_default';

-- A saved draft's readback joins its role campaign rows when it is newer than theirs.
UPDATE "recruiting_role_campaigns" c
SET state = jsonb_set(c.state, '{__rakazoSequenceObservation}', (o.observation - 'serverId') ||
  CASE WHEN c.state->'__rakazoSequenceObservation'->>'sourceRevision' = o.observation->>'sourceRevision'
    AND jsonb_typeof(c.state->'__rakazoSequenceObservation'->'stats') = 'object'
    THEN jsonb_build_object('stats', c.state->'__rakazoSequenceObservation'->'stats',
      'statsObservedAt', c.state->'__rakazoSequenceObservation'->'statsObservedAt')
    ELSE '{}'::jsonb END)
FROM (
  SELECT DISTINCT ON (run."userId", e."spaceId", e.request->'input'->>'role_id', e.result->>'campaignId', e.result->'__rakazoSequenceObservation'->>'serverId')
    run."userId", e."spaceId", e.request->'input'->>'role_id' AS role_id,
    e.result->>'campaignId' AS campaign_id,
    e.result->'__rakazoSequenceObservation'->>'serverId' AS server_id,
    e.result->'__rakazoSequenceObservation' AS observation
  FROM "external_effects" e JOIN "runs" run ON run.id = e."runId" AND run."spaceId" = e."spaceId"
  WHERE e.kind = 'instantly_sequence_draft' AND e.status = 'completed'
    AND jsonb_typeof(e.result->'__rakazoSequenceObservation') = 'object'
  ORDER BY run."userId", e."spaceId", e.request->'input'->>'role_id', e.result->>'campaignId',
    e.result->'__rakazoSequenceObservation'->>'serverId',
    e.result->'__rakazoSequenceObservation'->>'observedAt' DESC
) o
WHERE c."userId" = o."userId" AND c."spaceId" = o."spaceId" AND c."roleId" = o.role_id
  AND c."campaignId" = o.campaign_id AND c."mcpServerId" = o.server_id
  AND (c.state->'__rakazoSequenceObservation'->>'observedAt' IS NULL
    OR (c.state->'__rakazoSequenceObservation'->>'sourceRevision')::int < (o.observation->>'sourceRevision')::int
    OR (c.state->'__rakazoSequenceObservation'->>'sourceRevision' = o.observation->>'sourceRevision'
      AND c.state->'__rakazoSequenceObservation'->>'observedAt' < o.observation->>'observedAt'));
UPDATE "external_effects" SET result = result - '__rakazoSequenceObservation'
WHERE kind = 'instantly_sequence_draft' AND jsonb_typeof(result) = 'object' AND result ? '__rakazoSequenceObservation';
