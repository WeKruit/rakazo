SET statement_timeout = 0;

-- People this account already found, searchable for a new role before a paid search runs
-- (recruiter 2026-12-13: people already searched must be reused). A generated column keeps the
-- searchable words next to the saved profile on every write; the judge still grades each person
-- on the full profile for the new role.
CREATE FUNCTION recruiting_profile_search_doc(profile jsonb) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector('english'::regconfig, coalesce(profile->>'headline', '')), 'A')
    || setweight(to_tsvector('english'::regconfig, coalesce((
         SELECT string_agg(concat_ws(' ', e->>'title', e->>'company_name'), ' ')
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(profile->'experience') = 'array'
           THEN profile->'experience' ELSE '[]'::jsonb END) e), '')), 'A')
    || setweight(to_tsvector('english'::regconfig, left(coalesce((
         SELECT string_agg(e->>'description', ' ')
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(profile->'experience') = 'array'
           THEN profile->'experience' ELSE '[]'::jsonb END) e), '') || ' '
         || coalesce(profile->>'skills', ''), 20000)), 'B')
$$;

ALTER TABLE recruiting_saved_profiles
  ADD COLUMN search_doc tsvector GENERATED ALWAYS AS (recruiting_profile_search_doc(profile)) STORED;
