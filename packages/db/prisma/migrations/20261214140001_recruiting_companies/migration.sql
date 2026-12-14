SET statement_timeout = 0;

-- Companies people worked at, one row per company the people search identifies by its own stable
-- id, linked to each saved profile's jobs (many people per company, many companies per person).
-- Company facts are public and shared by every account; which account found a person stays on
-- recruiting_saved_profiles (recruiter 2026-12-14: a company table instead of facts per person).
CREATE TABLE "recruiting_companies" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "sourceId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "linkedinUrl" TEXT,
  "industry" TEXT,
  "description" TEXT,
  "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "recruiting_companies_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recruiting_companies_sourceId_key" ON "recruiting_companies"("sourceId");

CREATE TABLE "recruiting_profile_companies" (
  "profileId" TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  "companyId" UUID NOT NULL,
  "title" TEXT,
  CONSTRAINT "recruiting_profile_companies_pkey" PRIMARY KEY ("profileId", "position")
);
CREATE INDEX "recruiting_profile_companies_companyId_idx" ON "recruiting_profile_companies"("companyId");
ALTER TABLE "recruiting_profile_companies" ADD CONSTRAINT "recruiting_profile_companies_profileId_fkey"
  FOREIGN KEY ("profileId") REFERENCES "recruiting_saved_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_profile_companies" ADD CONSTRAINT "recruiting_profile_companies_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "recruiting_companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Every write of a saved profile links its jobs to companies, whichever path saved it. The function
-- runs as the table owner because company rows are shared across accounts; it reads only the
-- profile row that fired it.
CREATE FUNCTION recruiting_link_profile_companies() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  DELETE FROM recruiting_profile_companies WHERE "profileId" = NEW.id;
  WITH jobs AS (
    SELECT (j.ordinality - 1)::int AS position, j.value->>'company_id' AS source_id,
           nullif(btrim(j.value->>'company_name'), '') AS name, nullif(btrim(j.value->>'title'), '') AS title
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.profile->'experience') = 'array'
      THEN NEW.profile->'experience' ELSE '[]'::jsonb END) WITH ORDINALITY j
    WHERE nullif(j.value->>'company_id', '') IS NOT NULL
  ), companies AS (
    INSERT INTO recruiting_companies ("sourceId", "name")
    SELECT DISTINCT ON (source_id) source_id, coalesce(name, source_id) FROM jobs
    ON CONFLICT ("sourceId") DO UPDATE SET "sourceId" = EXCLUDED."sourceId"
    RETURNING id, "sourceId"
  )
  INSERT INTO recruiting_profile_companies ("profileId", "position", "companyId", "title")
  SELECT NEW.id, jobs.position, companies.id, jobs.title
  FROM jobs JOIN companies ON companies."sourceId" = jobs.source_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER recruiting_saved_profiles_link_companies
AFTER INSERT OR UPDATE OF profile ON recruiting_saved_profiles
FOR EACH ROW EXECUTE FUNCTION recruiting_link_profile_companies();
