SET statement_timeout = 0;
-- One record per delegate_work job (Workloop PRD M4): its end and output are returned once from
-- here instead of being rebuilt from the conversation's messages.
CREATE TABLE "child_jobs" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "parentThreadId" TEXT NOT NULL,
    "parentBotId" TEXT NOT NULL,
    "parentJobId" TEXT,
    "childThreadId" TEXT NOT NULL,
    "childBotId" TEXT NOT NULL,
    "messageIds" TEXT[],
    "requestSeq" INTEGER NOT NULL,
    "depth" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "output" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "child_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "child_jobs_childThreadId_endedAt_idx" ON "child_jobs"("childThreadId", "endedAt");
CREATE INDEX "child_jobs_parentThreadId_endedAt_idx" ON "child_jobs"("parentThreadId", "endedAt");

ALTER TABLE "child_jobs" ADD CONSTRAINT "child_jobs_parentThreadId_fkey" FOREIGN KEY ("parentThreadId") REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "child_jobs" ADD CONSTRAINT "child_jobs_childThreadId_fkey" FOREIGN KEY ("childThreadId") REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A job's end is recorded on its job, not on the runs that took it.
DROP INDEX IF EXISTS "runs_botOutcomeReturnedAt_status_idx";
ALTER TABLE "runs" DROP COLUMN IF EXISTS "botOutcomeReturnedAt";
