-- Reverts 20261130050000_replayable_projection and its index.
DROP INDEX IF EXISTS "messages_threadId_piEntryId_key";
ALTER TABLE "conversation_sessions" DROP COLUMN IF EXISTS "projectedSeq";
ALTER TABLE "messages" DROP COLUMN IF EXISTS "piEntryId";
