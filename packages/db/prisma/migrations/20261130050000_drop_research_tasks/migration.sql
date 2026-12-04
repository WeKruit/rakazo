SET statement_timeout = 0;
-- Drop the old research task/action tables and the calibration round status.
-- Back up first: pg_dump -t recruiting_research_tasks -t recruiting_research_actions
--   -t recruiting_candidate_pages -t recruiting_calibration_rounds -t artifacts
-- Candidate pages stay: they are detached from their task/action first, because the
-- page foreign keys cascade and dropping the tables would otherwise delete them.
-- Calibration rounds never shown to a recruiter (status <> 'shown') are removed.

UPDATE "recruiting_candidate_pages" SET "taskId" = NULL, "actionId" = NULL
WHERE "taskId" IS NOT NULL OR "actionId" IS NOT NULL;

DELETE FROM "recruiting_calibration_rounds" WHERE "status" <> 'shown';

-- These policies name the old columns and tables; the page policy is recreated below.
DROP POLICY IF EXISTS rakazo_actor_isolation ON "recruiting_candidate_pages";
DROP POLICY IF EXISTS rakazo_actor_isolation ON "recruiting_research_actions";
DROP POLICY IF EXISTS rakazo_actor_isolation ON "recruiting_research_tasks";

-- DropForeignKey
ALTER TABLE "recruiting_research_tasks" DROP CONSTRAINT "recruiting_research_tasks_roleId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_tasks" DROP CONSTRAINT "recruiting_research_tasks_mcpServerId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_tasks" DROP CONSTRAINT "recruiting_research_tasks_pendingActionId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_tasks" DROP CONSTRAINT "recruiting_research_tasks_createdByRunId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_taskId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_roleRevisionId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_runId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_sourceMessageId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_requestArtifactId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_contextArtifactId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_receiptArtifactId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_research_actions" DROP CONSTRAINT "recruiting_research_actions_effectId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_candidate_pages" DROP CONSTRAINT "recruiting_candidate_pages_taskId_fkey";

-- DropForeignKey
ALTER TABLE "recruiting_candidate_pages" DROP CONSTRAINT "recruiting_candidate_pages_actionId_fkey";

-- DropIndex
DROP INDEX "recruiting_candidate_pages_actionId_idx";

-- AlterTable
ALTER TABLE "recruiting_calibration_rounds" DROP COLUMN "status",
DROP COLUMN "statusAt",
DROP COLUMN "version";

-- AlterTable
ALTER TABLE "recruiting_candidate_pages" DROP COLUMN "actionId",
DROP COLUMN "taskId";

-- The retired actions' records (role context, request, receipt, outputs) are internal: listings and
-- tools were refused them only through this table, and nothing else reads them. They go with it,
-- versions included, unless a page holds one (their storage objects stay listed in the artifacts
-- backup).
DELETE FROM "artifacts" a
WHERE EXISTS (
    SELECT 1 FROM "recruiting_research_actions" r
    WHERE (r."contextArtifactId" = a.id AND r."contextArtifactHash" = a.hash)
       OR (r."requestArtifactId" = a.id AND r."requestArtifactHash" = a.hash)
       OR (r."receiptArtifactId" = a.id AND r."receiptArtifactHash" = a.hash)
       OR r."outputArtifacts" @> jsonb_build_array(jsonb_build_object('artifactId', a.id, 'sha256', a.hash))
  )
  AND NOT EXISTS (
    SELECT 1 FROM "recruiting_candidate_pages" p
    JOIN "artifacts" held ON held.id = p."artifactId"
    WHERE a.id IN (held.id, held."rootArtifactId")
  );

-- DropTable
DROP TABLE "recruiting_research_tasks";

-- DropTable
DROP TABLE "recruiting_research_actions";

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_candidate_pages;
    CREATE POLICY rakazo_actor_isolation ON recruiting_candidate_pages FOR ALL
    USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_pages."roleId"))
    WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_pages."roleId") AND EXISTS (SELECT 1 FROM recruiting_role_revisions rev WHERE rev.id=recruiting_candidate_pages."roleRevisionId" AND rev."roleId"=recruiting_candidate_pages."roleId") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_candidate_pages."effectId") AND EXISTS (SELECT 1 FROM artifacts parent WHERE parent."id"=recruiting_candidate_pages."artifactId"));
  END IF;
END $$;
