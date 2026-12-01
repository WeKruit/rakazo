SET statement_timeout = 0;
-- Copy each saved provider row's match cells onto its occurrence once, so the candidate list
-- no longer reads the provider body kept in external_effects.result. Rows without cells get {}.
-- Reverse: none needed. It only fills rows whose matchFields was NULL, and the code before this
-- change reads a filled row the same way, so reverting the code leaves these rows valid.
WITH bodies AS MATERIALIZED (
  SELECT page."effectId", COALESCE(effect."result"->'structuredContent', (
    SELECT CASE WHEN block->>'text' IS JSON OBJECT THEN (block->>'text')::jsonb END
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(effect."result"->'content') = 'array'
      THEN effect."result"->'content' ELSE '[]'::jsonb END) block
    WHERE block->>'type' = 'text' AND block->>'text' IS JSON OBJECT LIMIT 1
  )) AS body
  FROM "recruiting_candidate_pages" page
  JOIN "external_effects" effect ON effect."id" = page."effectId"
  WHERE page."effectId" IN (
    SELECT o."pageId" FROM "recruiting_candidate_occurrences" o WHERE o."matchFields" IS NULL
  )
), filled AS (
  SELECT o."pageId", o."rowIndex", COALESCE((
    SELECT jsonb_object_agg(cell.key, cell.value)
    FROM jsonb_each(CASE WHEN jsonb_typeof(b.body->'rows'->o."rowIndex") = 'object'
      THEN b.body->'rows'->o."rowIndex"
      WHEN jsonb_typeof(b.body#>'{output,structured,rows}'->o."rowIndex") = 'object'
      THEN b.body#>'{output,structured,rows}'->o."rowIndex" ELSE '{}'::jsonb END) cell
    WHERE cell.key IN ('updated_rank', 'overall_rank', 'rank', 'batch_rank',
      'rank_this_batch_only', 'match_tier', 'match_score', 'score')
  ), '{}'::jsonb) AS "matchFields"
  FROM "recruiting_candidate_occurrences" o JOIN bodies b ON b."effectId" = o."pageId"
  WHERE o."matchFields" IS NULL
)
UPDATE "recruiting_candidate_occurrences" o SET "matchFields" = filled."matchFields"
FROM filled
WHERE o."pageId" = filled."pageId" AND o."rowIndex" = filled."rowIndex" AND o."matchFields" IS NULL;

-- An occurrence whose page has no saved effect has no cells to copy.
UPDATE "recruiting_candidate_occurrences" SET "matchFields" = '{}'::jsonb WHERE "matchFields" IS NULL;
