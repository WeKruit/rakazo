SET statement_timeout = 0;
-- A person the recruiter took off a role: kept (decision, exclusions, history) but off its lists.
ALTER TABLE "recruiting_candidates" ADD COLUMN "removedAt" TIMESTAMP(3);
