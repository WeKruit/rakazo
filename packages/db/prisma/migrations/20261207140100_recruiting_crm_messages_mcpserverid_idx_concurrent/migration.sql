-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
-- Deleting an account or chat checked this foreign key by scanning the whole table once per deleted row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "recruiting_crm_messages_mcpServerId_idx"
ON "recruiting_crm_messages"("mcpServerId");
