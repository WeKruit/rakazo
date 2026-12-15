SET statement_timeout = 0;

-- The organization's homepage, from its page's "Company Details" list, so company names link to it.
ALTER TABLE "recruiting_companies" ADD COLUMN "website" TEXT;
