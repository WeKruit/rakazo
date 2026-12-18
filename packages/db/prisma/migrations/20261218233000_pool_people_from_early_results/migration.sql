SET statement_timeout = 0;

-- One-time: people roles received before saved profiles existed (October and November) reached a
-- role's Results with only the search row (name, title, company, place, LinkedIn), never a saved
-- profile, so the pool trigger on recruiting_saved_profiles never saw them (recruiter 2026-12-18:
-- every person any role received belongs in our pool). Each such LinkedIn person enters the pool
-- with the job their latest row showed; a later saved profile of the same person replaces it through
-- the existing trigger. The name stays on the account's own rows, like every pool profile.
INSERT INTO recruiting_pool_people ("personKey", "profile")
SELECT DISTINCT ON (o."candidateKey")
  o."candidateKey",
  jsonb_build_object(
    'headline', nullif(btrim(o.title), ''),
    'experience', CASE
      WHEN nullif(btrim(o.title), '') IS NULL AND nullif(btrim(o.company), '') IS NULL THEN '[]'::jsonb
      ELSE jsonb_build_array(jsonb_build_object(
        'title', nullif(btrim(o.title), ''),
        'company_name', nullif(btrim(o.company), ''),
        'location', nullif(btrim(o.location), ''),
        'is_current', true))
    END,
    'education', '[]'::jsonb,
    'profileImageUrl', NULL)
FROM recruiting_candidate_occurrences o
JOIN recruiting_candidate_pages pg ON pg."effectId" = o."pageId"
WHERE o."candidateKey" LIKE 'linkedin:%'
  AND NOT EXISTS (SELECT 1 FROM recruiting_pool_people p WHERE p."personKey" = o."candidateKey")
ORDER BY o."candidateKey", pg."observedAt" DESC, o."rowIndex"
ON CONFLICT ("personKey") DO NOTHING;
