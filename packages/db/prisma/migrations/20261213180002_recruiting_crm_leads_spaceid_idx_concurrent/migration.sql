-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
-- The account delete checks this foreign key (see 20261213180000_foreign_key_indexes).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "recruiting_crm_leads_spaceId_idx" ON "recruiting_crm_leads"("spaceId");
