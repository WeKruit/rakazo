-- Reverts 20261130080000_runs_absorb_tasks: one task per run again, with the run's prompt.
-- Attempt rows were write-only and are not rebuilt.
CREATE TABLE "tasks" (
  "id" TEXT NOT NULL, "spaceId" TEXT NOT NULL, "botId" TEXT NOT NULL, "threadId" TEXT NOT NULL,
  "userId" TEXT NOT NULL, "prompt" TEXT NOT NULL, "status" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "tasks_pkey" PRIMARY KEY ("id"));
CREATE INDEX "tasks_spaceId_botId_idx" ON "tasks"("spaceId", "botId");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
INSERT INTO "tasks" ("id", "spaceId", "botId", "threadId", "userId", "prompt", "status", "createdAt", "updatedAt")
SELECT r."id", r."spaceId", r."botId", r."threadId", r."userId", COALESCE(r."prompt", ''), r."status", r."createdAt", r."updatedAt" FROM "runs" r;
ALTER TABLE "runs" ADD COLUMN "taskId" TEXT;
UPDATE "runs" SET "taskId" = "id";
ALTER TABLE "runs" ALTER COLUMN "taskId" SET NOT NULL;
ALTER TABLE "runs" ADD CONSTRAINT "runs_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE TABLE "attempts" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "status" TEXT NOT NULL, "error" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "finishedAt" TIMESTAMP(3),
  CONSTRAINT "attempts_pkey" PRIMARY KEY ("id"));
CREATE INDEX "attempts_runId_idx" ON "attempts"("runId");
ALTER TABLE "attempts" ADD CONSTRAINT "attempts_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
