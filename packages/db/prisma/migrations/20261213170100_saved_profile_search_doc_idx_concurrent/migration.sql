-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "recruiting_saved_profiles_search_doc_idx"
ON "recruiting_saved_profiles" USING GIN ("search_doc");
