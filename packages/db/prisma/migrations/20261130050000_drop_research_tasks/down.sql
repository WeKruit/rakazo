DROP POLICY IF EXISTS rakazo_actor_isolation ON "recruiting_candidate_pages";

-- AlterTable
ALTER TABLE "recruiting_calibration_rounds" ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'shown',
ADD COLUMN     "statusAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "recruiting_candidate_pages" ADD COLUMN     "actionId" TEXT,
ADD COLUMN     "taskId" TEXT;

-- CreateTable
CREATE TABLE "recruiting_research_tasks" (
    "id" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "mcpServerId" TEXT NOT NULL,
    "serverRevision" INTEGER NOT NULL,
    "providerTaskId" TEXT,
    "pendingActionId" TEXT,
    "state" TEXT NOT NULL DEFAULT 'active',
    "createdByRunId" TEXT NOT NULL,

    CONSTRAINT "recruiting_research_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recruiting_research_actions" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "roleRevisionId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "sourceMessageId" TEXT NOT NULL,
    "clientNonce" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "purpose" TEXT,
    "candidateOutputSchema" TEXT,
    "approvalEffectId" TEXT,
    "deliveryState" TEXT NOT NULL DEFAULT 'prepared',
    "observedProviderState" TEXT,
    "requestArtifactId" TEXT NOT NULL,
    "requestArtifactHash" TEXT NOT NULL,
    "contextArtifactId" TEXT NOT NULL,
    "contextArtifactHash" TEXT NOT NULL,
    "recallScope" TEXT,
    "receiptArtifactId" TEXT,
    "receiptArtifactHash" TEXT,
    "outputArtifacts" JSONB NOT NULL DEFAULT '[]',
    "cursor" TEXT,
    "effectId" TEXT,
    "usage" JSONB,

    CONSTRAINT "recruiting_research_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "recruiting_research_tasks_pendingActionId_key" ON "recruiting_research_tasks"("pendingActionId");

-- CreateIndex
CREATE INDEX "recruiting_research_tasks_roleId_idx" ON "recruiting_research_tasks"("roleId");

-- CreateIndex
CREATE UNIQUE INDEX "recruiting_research_tasks_mcpServerId_serverRevision_provid_key" ON "recruiting_research_tasks"("mcpServerId", "serverRevision", "providerTaskId");

-- CreateIndex
CREATE UNIQUE INDEX "recruiting_research_actions_clientNonce_key" ON "recruiting_research_actions"("clientNonce");

-- CreateIndex
CREATE INDEX "recruiting_research_actions_taskId_idx" ON "recruiting_research_actions"("taskId");

-- CreateIndex
CREATE INDEX "recruiting_candidate_pages_actionId_idx" ON "recruiting_candidate_pages"("actionId");

-- AddForeignKey
ALTER TABLE "recruiting_research_tasks" ADD CONSTRAINT "recruiting_research_tasks_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_tasks" ADD CONSTRAINT "recruiting_research_tasks_mcpServerId_fkey" FOREIGN KEY ("mcpServerId") REFERENCES "mcp_servers"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_tasks" ADD CONSTRAINT "recruiting_research_tasks_pendingActionId_fkey" FOREIGN KEY ("pendingActionId") REFERENCES "recruiting_research_actions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_tasks" ADD CONSTRAINT "recruiting_research_tasks_createdByRunId_fkey" FOREIGN KEY ("createdByRunId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "recruiting_research_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_roleRevisionId_fkey" FOREIGN KEY ("roleRevisionId") REFERENCES "recruiting_role_revisions"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_sourceMessageId_fkey" FOREIGN KEY ("sourceMessageId") REFERENCES "messages"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_requestArtifactId_fkey" FOREIGN KEY ("requestArtifactId") REFERENCES "artifacts"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_contextArtifactId_fkey" FOREIGN KEY ("contextArtifactId") REFERENCES "artifacts"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_receiptArtifactId_fkey" FOREIGN KEY ("receiptArtifactId") REFERENCES "artifacts"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_research_actions" ADD CONSTRAINT "recruiting_research_actions_effectId_fkey" FOREIGN KEY ("effectId") REFERENCES "external_effects"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_candidate_pages" ADD CONSTRAINT "recruiting_candidate_pages_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "recruiting_research_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruiting_candidate_pages" ADD CONSTRAINT "recruiting_candidate_pages_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "recruiting_research_actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Tables come back empty; restore their rows from the pre-migration backup.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_research_tasks ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_research_tasks;
    CREATE POLICY rakazo_actor_isolation ON recruiting_research_tasks FOR ALL
    USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_research_tasks."roleId"))
    WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_research_tasks."roleId") AND EXISTS (SELECT 1 FROM runs parent WHERE parent."id"=recruiting_research_tasks."createdByRunId") AND EXISTS (SELECT 1 FROM mcp_servers m WHERE m.id=recruiting_research_tasks."mcpServerId" AND m."userId"=NULLIF(current_setting('app.user_id', true), '') AND m."spaceId"=NULLIF(current_setting('app.space_id', true), '')));
    ALTER TABLE recruiting_candidate_pages ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_candidate_pages;
    CREATE POLICY rakazo_actor_isolation ON recruiting_candidate_pages FOR ALL
    USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_pages."roleId"))
    WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_candidate_pages."roleId") AND EXISTS (SELECT 1 FROM recruiting_role_revisions rev WHERE rev.id=recruiting_candidate_pages."roleRevisionId" AND rev."roleId"=recruiting_candidate_pages."roleId") AND EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_candidate_pages."effectId") AND EXISTS (SELECT 1 FROM artifacts parent WHERE parent."id"=recruiting_candidate_pages."artifactId") AND ("taskId" IS NULL OR EXISTS (SELECT 1 FROM recruiting_research_tasks parent WHERE parent."id"=recruiting_candidate_pages."taskId")) AND ("actionId" IS NULL OR EXISTS (SELECT 1 FROM recruiting_research_actions parent WHERE parent."id"=recruiting_candidate_pages."actionId")));
    ALTER TABLE recruiting_research_actions ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_research_actions;
    CREATE POLICY rakazo_actor_isolation ON recruiting_research_actions FOR ALL
    USING (EXISTS (SELECT 1 FROM recruiting_research_tasks parent WHERE parent."id"=recruiting_research_actions."taskId"))
    WITH CHECK (EXISTS (SELECT 1 FROM recruiting_research_tasks parent WHERE parent."id"=recruiting_research_actions."taskId") AND EXISTS (SELECT 1 FROM recruiting_role_revisions rev JOIN recruiting_research_tasks task ON task."roleId"=rev."roleId" WHERE rev.id=recruiting_research_actions."roleRevisionId" AND task.id=recruiting_research_actions."taskId") AND EXISTS (SELECT 1 FROM runs parent WHERE parent."id"=recruiting_research_actions."runId") AND EXISTS (SELECT 1 FROM messages parent WHERE parent."id"=recruiting_research_actions."sourceMessageId") AND EXISTS (SELECT 1 FROM artifacts parent WHERE parent."id"=recruiting_research_actions."requestArtifactId") AND EXISTS (SELECT 1 FROM artifacts parent WHERE parent."id"=recruiting_research_actions."contextArtifactId") AND ("receiptArtifactId" IS NULL OR EXISTS (SELECT 1 FROM artifacts parent WHERE parent."id"=recruiting_research_actions."receiptArtifactId")) AND ("effectId" IS NULL OR EXISTS (SELECT 1 FROM external_effects parent WHERE parent."id"=recruiting_research_actions."effectId")));
  END IF;
END $$;
