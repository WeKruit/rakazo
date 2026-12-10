-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
-- Deleting an account or chat checked this foreign key by scanning the whole table once per deleted row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "recruiting_candidate_pages_artifactId_idx"
ON "recruiting_candidate_pages"("artifactId");
