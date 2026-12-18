SET statement_timeout = 0;

-- A new account sends without a cap on people contacted; its sending addresses are the product's
-- concern (maintainer decision 2026-12-18).
UPDATE "account_plans" SET "contactedPeopleLimit" = NULL, "updatedAt" = now() WHERE "id" = 'free';
