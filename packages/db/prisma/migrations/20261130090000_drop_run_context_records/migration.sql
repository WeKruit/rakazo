-- The per-run role-context records are gone: nothing writes them since the executor's run setup
-- was deleted, and nothing reads them. Their artifacts go, with every version; an artifact a
-- candidate page holds stays. Their recruiting.context.adopted events stay, because committed
-- events are never rewritten (event-migrations.test.ts); they only name the deleted artifacts.
-- Back up first:
--   pg_dump --data-only -t artifacts
-- The bucket objects of the deleted artifacts are removed after deploy, through the storage API,
-- from the key list saved before it (see the pull request).

DELETE FROM "artifacts" a
WHERE EXISTS (
    SELECT 1 FROM "events" e
    WHERE e.type = 'recruiting.context.adopted'
      AND e."spaceId" = a."spaceId"
      AND e.payload->'contextArtifact'->>'artifactId' IN (a.id, a."rootArtifactId")
  )
  AND NOT EXISTS (
    SELECT 1 FROM "recruiting_candidate_pages" p
    JOIN "artifacts" held ON held.id = p."artifactId"
    WHERE a.id IN (held.id, held."rootArtifactId")
  );
