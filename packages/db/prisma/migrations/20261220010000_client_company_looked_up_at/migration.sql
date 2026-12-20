SET statement_timeout = 0;
-- When the company search was last asked about a client company; null: the lookup is still due.
ALTER TABLE "recruiting_client_companies" ADD COLUMN "lookedUpAt" TIMESTAMP(3);
