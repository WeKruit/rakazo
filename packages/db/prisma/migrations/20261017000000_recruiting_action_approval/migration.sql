SET statement_timeout = 0;
ALTER TABLE "recruiting_research_actions"
  ADD COLUMN "purpose" TEXT,
  ADD COLUMN "approvalEffectId" TEXT;
