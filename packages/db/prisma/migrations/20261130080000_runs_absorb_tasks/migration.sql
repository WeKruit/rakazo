SET statement_timeout = 0;
-- A run is the one record of a piece of agent work (Pi keeps one operation per lane). Its
-- prompt moves onto the run; the per-run task and attempt rows go.
-- Where the row-level security rollout (prisma/rls/first-batch.sql) is applied, the runs policy
-- checks the run's task; it is recreated without it, as first-batch.sql now writes it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = current_schema() AND tablename = 'runs' AND policyname = 'rakazo_actor_isolation') THEN
    DROP POLICY rakazo_actor_isolation ON runs;
    CREATE POLICY rakazo_actor_isolation ON runs FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member())
      AND EXISTS (SELECT 1 FROM threads t WHERE t.id=runs."threadId") AND EXISTS (SELECT 1 FROM bots b WHERE b.id=runs."botId" AND b."userId"=runs."userId" AND b."spaceId"=runs."spaceId"));
  END IF;
END $$;
ALTER TABLE "runs" ADD COLUMN "prompt" TEXT;
UPDATE "runs" r SET "prompt" = t."prompt" FROM "tasks" t WHERE t."id" = r."taskId";
ALTER TABLE "runs" DROP CONSTRAINT "runs_taskId_fkey";
ALTER TABLE "runs" DROP COLUMN "taskId";
DROP TABLE "attempts";
DROP TABLE "tasks";
