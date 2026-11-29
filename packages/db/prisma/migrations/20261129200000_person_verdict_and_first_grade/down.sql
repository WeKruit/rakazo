-- Reverse of migration.sql: the columns go; receipts and messages still hold every verdict and
-- every saved row still holds its tier, so re-running migration.sql rebuilds them.
ALTER TABLE "recruiting_candidates"
  DROP COLUMN IF EXISTS "verdict",
  DROP COLUMN IF EXISTS "grade",
  DROP COLUMN IF EXISTS "gradedPageId";
