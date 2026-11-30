SET statement_timeout = 0;
-- A run is the one record of a piece of agent work (Pi keeps one operation per lane). Its
-- prompt moves onto the run; the per-run task and attempt rows go.
ALTER TABLE "runs" ADD COLUMN "prompt" TEXT;
UPDATE "runs" r SET "prompt" = t."prompt" FROM "tasks" t WHERE t."id" = r."taskId";
ALTER TABLE "runs" DROP CONSTRAINT "runs_taskId_fkey";
ALTER TABLE "runs" DROP COLUMN "taskId";
DROP TABLE "attempts";
DROP TABLE "tasks";
