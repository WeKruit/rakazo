-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
-- The account delete checks this foreign key; the only index that starts with "spaceId" is partial,
-- and a foreign-key check can't use a partial index (see 20261213180000_foreign_key_indexes).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "recruiting_crm_contacts_spaceId_idx" ON "recruiting_crm_contacts"("spaceId");
