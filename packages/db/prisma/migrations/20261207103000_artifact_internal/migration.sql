SET statement_timeout = 0;

-- Server-owned working copies (clipped tool results, saved search outputs, fetched pages) are stored
-- as artifacts but are not the recruiter's files. Record that when the row is written instead of
-- deriving it from events on every list.
ALTER TABLE "artifacts" ADD COLUMN "internal" BOOLEAN NOT NULL DEFAULT false;

-- Backfill: the provenance the list used to derive per query, applied to the whole version family,
-- plus clipped tool results, which were never marked.
WITH marked AS (
  SELECT DISTINCT COALESCE(a."rootArtifactId", a.id) AS family
  FROM "artifacts" a
  WHERE (a."description" LIKE 'Complete % output' AND a."mimeType" = 'text/plain')
    OR EXISTS (
      SELECT 1 FROM "recruiting_candidate_pages" page
      WHERE page."artifactId" = a.id AND page."artifactHash" = a.hash
    )
    OR EXISTS (
      SELECT 1 FROM "events" event
      WHERE event."runId" = a."runId"
        AND event.type IN ('recruiting.material.read', 'recruiting.read', 'recruiting.candidates.saved')
        AND event."spaceId" = a."spaceId" AND event."botId" = a."botId"
        AND (
          (event.type = 'recruiting.material.read' AND event.payload->>'reader' = 'web_fetch'
            AND event.payload->'artifact'->>'artifactId' = a.id
            AND event.payload->'artifact'->>'sha256' = a.hash)
          OR (event.type IN ('recruiting.read', 'recruiting.candidates.saved')
            AND (event.type <> 'recruiting.read' OR event.payload->>'phase' = 'recorded')
            AND event.payload->'outputArtifact'->>'artifactId' = a.id
            AND event.payload->'outputArtifact'->>'sha256' = a.hash)
        )
    )
)
UPDATE "artifacts" a SET "internal" = true
FROM marked
WHERE COALESCE(a."rootArtifactId", a.id) = marked.family;
