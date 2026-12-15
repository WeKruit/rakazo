SET statement_timeout = 0;

-- Every company and school links to its website (recruiter 2026-12-15). The read now asks the
-- provider for a structured summary (industry, website, what it does). Organizations read before
-- are read once more on one deployment only; the pool sync carries the result to the other
-- (recruiter 2026-12-15: read once, sync, never pay twice).
ALTER TABLE recruiting_companies ADD COLUMN "website" TEXT;
