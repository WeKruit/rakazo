SET statement_timeout = 0;
ALTER TABLE "spaces"
  ADD COLUMN "deletingAt" TIMESTAMP(3),
  ADD COLUMN "deletionClaimId" TEXT;
