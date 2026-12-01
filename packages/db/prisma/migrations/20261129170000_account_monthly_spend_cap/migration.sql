SET statement_timeout = 0;
-- Each account's monthly spend cap in USD, one deployment setting beside the credit pricing.
-- A one-row table: a constant default needs no rewrite.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "deployment_settings"
  ADD COLUMN "accountMonthlySpendCapUsd" DOUBLE PRECISION NOT NULL DEFAULT 200,
  ADD CONSTRAINT "account_monthly_spend_cap_valid" CHECK (
    "accountMonthlySpendCapUsd" >= 0 AND "accountMonthlySpendCapUsd" < 'Infinity'::float8
  );

COMMIT;
