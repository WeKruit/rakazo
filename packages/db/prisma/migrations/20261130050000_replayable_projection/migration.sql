SET statement_timeout = 0;
-- The Pi session entry a projected message came from, so a replay writes it once.
ALTER TABLE "messages" ADD COLUMN "piEntryId" TEXT;

-- The last session sequence written to the UI tables. A worker taking over the lane projects
-- the entries after it again. Existing sessions are already on screen up to their last seq.
ALTER TABLE "conversation_sessions" ADD COLUMN "projectedSeq" INTEGER NOT NULL DEFAULT 0;
UPDATE "conversation_sessions" SET "projectedSeq" = "nextSeq";
