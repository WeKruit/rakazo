SET statement_timeout = 0;

-- One-time backfill: profiles saved before the parser kept the people search's company id get it
-- back from the search result each profile was saved from (recruiter 2026-12-14: a company table
-- for the people already found). A job takes the id only where the result's job at the same place
-- names the same company. The link trigger then creates the companies and links; the change
-- signal is off for this one statement so open pages are not refreshed per profile.
ALTER TABLE recruiting_saved_profiles DISABLE TRIGGER recruiting_saved_profiles_signal_change;

WITH src AS (
  SELECT p.id, p."personKey", p.profile, (e.result->'content'->0->>'text')::jsonb AS body
  FROM recruiting_saved_profiles p
  JOIN external_effects e ON e.id = p."sourceEffectId"
  WHERE e.result::text LIKE '%exa.ai/library/organization/%'
    AND jsonb_typeof(p.profile->'experience') = 'array'
    AND p.profile::text NOT LIKE '%"company_id"%'
), item AS (
  SELECT DISTINCT ON (s.id) s.id, s.profile,
         r.value->'entities'->0->'properties'->'workHistory' AS work
  FROM src s,
       jsonb_array_elements(CASE WHEN jsonb_typeof(s.body->'results') = 'array' THEN s.body->'results' ELSE '[]'::jsonb END) r
  WHERE 'linkedin:' || lower(rtrim(substring(r.value->>'url' FROM 'linkedin\.com(/in/[^?#]+)'), '/')) = s."personKey"
    AND jsonb_typeof(r.value->'entities'->0->'properties'->'workHistory') = 'array'
), rebuilt AS (
  SELECT i.id,
         jsonb_agg(
           CASE WHEN i.work->(x.ordinality - 1)::int->'company'->>'name' = x.value->>'company_name'
                 AND nullif(i.work->(x.ordinality - 1)::int->'company'->>'id', '') IS NOT NULL
             THEN x.value || jsonb_build_object('company_id', i.work->(x.ordinality - 1)::int->'company'->>'id')
             ELSE x.value END
           ORDER BY x.ordinality
         ) AS experience
  FROM item i, jsonb_array_elements(i.profile->'experience') WITH ORDINALITY x
  GROUP BY i.id
)
UPDATE recruiting_saved_profiles p
SET profile = jsonb_set(p.profile, '{experience}', r.experience)
FROM rebuilt r
WHERE r.id = p.id AND r.experience IS DISTINCT FROM p.profile->'experience';

ALTER TABLE recruiting_saved_profiles ENABLE TRIGGER recruiting_saved_profiles_signal_change;
