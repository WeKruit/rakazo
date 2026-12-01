SET statement_timeout = 0;
-- A run is one operation of its agent's session and the session lease is the only lease: run rows
-- and their attempts no longer carry an owner, a fence or an expiry of their own.
DROP INDEX IF EXISTS "runs_status_leaseExpiresAt_idx";
ALTER TABLE "runs"
  DROP COLUMN IF EXISTS "leaseOwner",
  DROP COLUMN IF EXISTS "leaseFence",
  DROP COLUMN IF EXISTS "leaseExpiresAt";
ALTER TABLE "attempts" DROP COLUMN IF EXISTS "fence";
