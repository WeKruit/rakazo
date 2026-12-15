SET statement_timeout = 0;

-- Every company and school shows what it does and links to its website (recruiter 2026-12-15).
-- The read now asks the provider for a structured summary (industry, website, what it does); the
-- organizations read before that are read once more for it, most-linked first.
ALTER TABLE recruiting_companies ADD COLUMN "website" TEXT;
UPDATE recruiting_companies SET "readAt" = NULL WHERE "website" IS NULL;
