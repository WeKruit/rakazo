SET statement_timeout = 0;

-- Shortlisting marks people in our own records; it costs nothing and sends nothing. The free plan's
-- cap refused a recruiter's 51st of 100 (prod 12-15) with no way to upgrade, so the user lifted it
-- (decision 2026-12-16). Contacted people and mailboxes keep their limits.
UPDATE "account_plans" SET "shortlistLimit" = NULL, "updatedAt" = now() WHERE "id" = 'free';
