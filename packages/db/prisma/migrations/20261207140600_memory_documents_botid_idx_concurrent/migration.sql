-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
-- Deleting an account or chat checked this foreign key by scanning the whole table once per deleted row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "memory_documents_botId_idx"
ON "memory_documents"("botId");
