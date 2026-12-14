SET statement_timeout = 0;

-- Our internal people pool (recruiter 2026-12-14: the candidate pool and the company pool are ours,
-- shared across accounts and synced between deployments, never shown to recruiters). One public
-- profile per person any account found; the account's own row in recruiting_saved_profiles keeps
-- who found them and everything done with them. A new search matches the pool by words, re-reads
-- each match's full profile and the judge grades it for the role before anyone sees it.
-- Companies and schools are both organizations of the people search, in recruiting_companies.

-- The account search column is replaced by the pool's (below).
ALTER TABLE recruiting_saved_profiles DROP COLUMN search_doc;

-- The searchable words now include schools, degrees and fields of study (recruiter 2026-12-14:
-- "people who studied at <school>" must be findable).
CREATE OR REPLACE FUNCTION recruiting_profile_search_doc(profile jsonb) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector('english'::regconfig, coalesce(profile->>'headline', '')), 'A')
    || setweight(to_tsvector('english'::regconfig, coalesce((
         SELECT string_agg(concat_ws(' ', e->>'title', e->>'company_name'), ' ')
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(profile->'experience') = 'array'
           THEN profile->'experience' ELSE '[]'::jsonb END) e), '')), 'A')
    || setweight(to_tsvector('english'::regconfig, coalesce((
         SELECT string_agg(concat_ws(' ', s->>'school_name', s->>'degree', s->>'field_of_study'), ' ')
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(profile->'education') = 'array'
           THEN profile->'education' ELSE '[]'::jsonb END) s), '')), 'A')
    || setweight(to_tsvector('english'::regconfig, left(coalesce((
         SELECT string_agg(e->>'description', ' ')
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(profile->'experience') = 'array'
           THEN profile->'experience' ELSE '[]'::jsonb END) e), '') || ' '
         || coalesce(profile->>'skills', ''), 20000)), 'B')
$$;

CREATE TABLE "recruiting_pool_people" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "personKey" TEXT NOT NULL,
  "profile" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "search_doc" tsvector GENERATED ALWAYS AS (recruiting_profile_search_doc("profile")) STORED,
  CONSTRAINT "recruiting_pool_people_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recruiting_pool_people_personKey_key" ON "recruiting_pool_people"("personKey");
CREATE INDEX "recruiting_pool_people_search_doc_idx" ON "recruiting_pool_people" USING GIN ("search_doc");

CREATE TABLE "recruiting_pool_organizations" (
  "personId" UUID NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('job', 'school')),
  "position" INTEGER NOT NULL,
  "organizationId" UUID NOT NULL,
  "label" TEXT,
  CONSTRAINT "recruiting_pool_organizations_pkey" PRIMARY KEY ("personId", "kind", "position")
);
CREATE INDEX "recruiting_pool_organizations_organizationId_idx" ON "recruiting_pool_organizations"("organizationId");
ALTER TABLE "recruiting_pool_organizations" ADD CONSTRAINT "recruiting_pool_organizations_personId_fkey"
  FOREIGN KEY ("personId") REFERENCES "recruiting_pool_people"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_pool_organizations" ADD CONSTRAINT "recruiting_pool_organizations_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "recruiting_companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Every pool write links its jobs and schools to organizations by the search's own ids.
CREATE FUNCTION recruiting_pool_link_organizations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  DELETE FROM recruiting_pool_organizations WHERE "personId" = NEW.id;
  WITH entries AS (
    SELECT 'job' AS kind, (j.ordinality - 1)::int AS position, j.value->>'company_id' AS source_id,
           nullif(btrim(j.value->>'company_name'), '') AS name, nullif(btrim(j.value->>'title'), '') AS label
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.profile->'experience') = 'array'
      THEN NEW.profile->'experience' ELSE '[]'::jsonb END) WITH ORDINALITY j
    WHERE nullif(j.value->>'company_id', '') IS NOT NULL
    UNION ALL
    SELECT 'school', (s.ordinality - 1)::int, s.value->>'school_id',
           nullif(btrim(s.value->>'school_name'), ''), nullif(btrim(s.value->>'degree'), '')
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.profile->'education') = 'array'
      THEN NEW.profile->'education' ELSE '[]'::jsonb END) WITH ORDINALITY s
    WHERE nullif(s.value->>'school_id', '') IS NOT NULL
  ), organizations AS (
    INSERT INTO recruiting_companies ("sourceId", "name")
    SELECT DISTINCT ON (source_id) source_id, coalesce(name, source_id) FROM entries
    ON CONFLICT ("sourceId") DO UPDATE SET "sourceId" = EXCLUDED."sourceId"
    RETURNING id, "sourceId"
  )
  INSERT INTO recruiting_pool_organizations ("personId", "kind", "position", "organizationId", "label")
  SELECT NEW.id, entries.kind, entries.position, organizations.id, entries.label
  FROM entries JOIN organizations ON organizations."sourceId" = entries.source_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER recruiting_pool_people_link_organizations
AFTER INSERT OR UPDATE OF profile ON recruiting_pool_people
FOR EACH ROW EXECUTE FUNCTION recruiting_pool_link_organizations();

-- Every saved profile write keeps the pool's copy of that person current (the latest write wins).
CREATE FUNCTION recruiting_pool_from_saved_profile() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  IF NEW."personKey" LIKE 'linkedin:%' THEN
    INSERT INTO recruiting_pool_people ("personKey", "profile")
    VALUES (NEW."personKey", NEW.profile)
    ON CONFLICT ("personKey") DO UPDATE SET "profile" = EXCLUDED."profile", "updatedAt" = CURRENT_TIMESTAMP
    WHERE recruiting_pool_people."profile" IS DISTINCT FROM EXCLUDED."profile";
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER recruiting_saved_profiles_pool
AFTER INSERT OR UPDATE OF profile ON recruiting_saved_profiles
FOR EACH ROW EXECUTE FUNCTION recruiting_pool_from_saved_profile();

-- The per-account link table is replaced by the pool's.
DROP TRIGGER recruiting_saved_profiles_link_companies ON recruiting_saved_profiles;
DROP FUNCTION recruiting_link_profile_companies();
DROP TABLE recruiting_profile_companies;

-- One-time: profiles saved before the parser kept the search's school id get it back from the
-- search result they were saved from, where the result's school at the same place has the same name.
ALTER TABLE recruiting_saved_profiles DISABLE TRIGGER recruiting_saved_profiles_signal_change;
ALTER TABLE recruiting_saved_profiles DISABLE TRIGGER recruiting_saved_profiles_pool;
WITH src AS (
  SELECT p.id, p."personKey", p.profile, (e.result->'content'->0->>'text')::jsonb AS body
  FROM recruiting_saved_profiles p
  JOIN external_effects e ON e.id = p."sourceEffectId"
  WHERE e.result::text LIKE '%exa.ai/library/organization/%'
    AND jsonb_typeof(p.profile->'education') = 'array'
    AND p.profile::text NOT LIKE '%"school_id"%'
), item AS (
  SELECT DISTINCT ON (s.id) s.id, s.profile,
         r.value->'entities'->0->'properties'->'educationHistory' AS schools
  FROM src s,
       jsonb_array_elements(CASE WHEN jsonb_typeof(s.body->'results') = 'array' THEN s.body->'results' ELSE '[]'::jsonb END) r
  WHERE 'linkedin:' || lower(rtrim(substring(r.value->>'url' FROM 'linkedin\.com(/in/[^?#]+)'), '/')) = s."personKey"
    AND jsonb_typeof(r.value->'entities'->0->'properties'->'educationHistory') = 'array'
), rebuilt AS (
  SELECT i.id,
         jsonb_agg(
           CASE WHEN i.schools->(x.ordinality - 1)::int->'institution'->>'name' = x.value->>'school_name'
                 AND nullif(i.schools->(x.ordinality - 1)::int->'institution'->>'id', '') IS NOT NULL
             THEN x.value || jsonb_build_object('school_id', i.schools->(x.ordinality - 1)::int->'institution'->>'id')
             ELSE x.value END
           ORDER BY x.ordinality
         ) AS education
  FROM item i, jsonb_array_elements(i.profile->'education') WITH ORDINALITY x
  GROUP BY i.id
)
UPDATE recruiting_saved_profiles p
SET profile = jsonb_set(p.profile, '{education}', r.education)
FROM rebuilt r
WHERE r.id = p.id AND r.education IS DISTINCT FROM p.profile->'education';
ALTER TABLE recruiting_saved_profiles ENABLE TRIGGER recruiting_saved_profiles_pool;
ALTER TABLE recruiting_saved_profiles ENABLE TRIGGER recruiting_saved_profiles_signal_change;

-- One-time: the pool starts with every LinkedIn person already saved, newest copy first.
INSERT INTO recruiting_pool_people ("personKey", "profile")
SELECT DISTINCT ON ("personKey") "personKey", profile
FROM recruiting_saved_profiles
WHERE "personKey" LIKE 'linkedin:%'
ORDER BY "personKey", "updatedAt" DESC
ON CONFLICT ("personKey") DO NOTHING;

-- Internal tables: the actor's search reads them; nothing account-scoped is in them.
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT ON public.recruiting_pool_people, public.recruiting_pool_organizations TO rakazo_actor;
  END IF;
END
$grants$;
