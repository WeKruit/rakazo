-- The per-run role-context records are gone: nothing writes them since the executor's run setup
-- was deleted, and nothing reads them. Their artifacts go, with every version; an artifact a
-- candidate page holds stays. Their recruiting.context.adopted events stay, because committed
-- events are never rewritten (event-migrations.test.ts); they only name the deleted artifacts.
-- Back up first:
--   pg_dump --data-only -t artifacts
-- The bucket objects of the deleted artifacts are removed after deploy, through the storage API,
-- from the key list saved before it (see the pull request).

-- One bulk delete over the whole table: the pooler's statement timeout does not apply to it.
SET statement_timeout = 0;

-- Plain equality joins on (spaceId, id) and (spaceId, rootArtifactId), so each side hash-joins.
WITH named AS (
  SELECT DISTINCT e."spaceId", e.payload->'contextArtifact'->>'artifactId' AS id
  FROM "events" e
  WHERE e.type = 'recruiting.context.adopted'
),
targets AS (
  SELECT a.id FROM "artifacts" a
  JOIN named n ON n."spaceId" = a."spaceId" AND n.id = a.id
  UNION
  SELECT a.id FROM "artifacts" a
  JOIN named n ON n."spaceId" = a."spaceId" AND n.id = a."rootArtifactId"
),
kept AS (
  SELECT held.id FROM "recruiting_candidate_pages" p JOIN "artifacts" held ON held.id = p."artifactId"
  UNION
  SELECT held."rootArtifactId" FROM "recruiting_candidate_pages" p
  JOIN "artifacts" held ON held.id = p."artifactId"
  WHERE held."rootArtifactId" IS NOT NULL
)
DELETE FROM "artifacts" a
USING targets t
WHERE a.id = t.id
  AND NOT EXISTS (SELECT 1 FROM kept k WHERE k.id = a.id);
