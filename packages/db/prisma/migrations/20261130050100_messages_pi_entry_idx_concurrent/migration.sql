-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
-- One message per Pi session entry in a thread; a replayed entry finds its row.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "messages_threadId_piEntryId_key"
ON "messages"("threadId", "piEntryId");
