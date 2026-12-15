SET statement_timeout = 0;

-- The mail service's interest mark on each emailed person (its own lead code), so the Emails page
-- can list the people marked interested from the stored observation.
ALTER TABLE "recruiting_outreach_people" ADD COLUMN "interest" INTEGER;
