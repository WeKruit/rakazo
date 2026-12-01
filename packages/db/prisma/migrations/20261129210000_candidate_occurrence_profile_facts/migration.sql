SET statement_timeout = 0;
-- A saved person's profile facts and the search's reason get their own columns, so readers stop
-- reading them from the save's effect result. IF NOT EXISTS: staging may have it applied by hand.
-- Reverse:
--   ALTER TABLE "recruiting_candidate_occurrences" DROP COLUMN IF EXISTS "profileFacts",
--     DROP COLUMN IF EXISTS "reason";
ALTER TABLE "recruiting_candidate_occurrences"
  ADD COLUMN IF NOT EXISTS "profileFacts" JSONB,
  ADD COLUMN IF NOT EXISTS "reason" TEXT;
