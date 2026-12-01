SET statement_timeout = 0;
-- A handed-back session lease has no owner; an expired one keeps the owner that stopped renewing,
-- so the next owner knows whether to resume an unfinished run or end it (Workloop PRD §1.11).
-- Leases lapsed before this deploy were released under the old rule, which kept the owner: they
-- count as handed back, so runs open at the deploy resume once as before.
UPDATE conversation_sessions
SET "leaseOwner" = NULL
WHERE "leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= now();
