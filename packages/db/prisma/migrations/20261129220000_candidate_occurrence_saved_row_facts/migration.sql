SET statement_timeout = 0;
-- Each saved row's facts move from the save's effect result (candidateRows) onto the row, so no
-- reader takes the effect body as the record of a person. Copies only into empty cells.
-- Reverse:
--   ALTER TABLE "recruiting_candidate_occurrences" DROP COLUMN IF EXISTS "profileSourceEffectId",
--     DROP COLUMN IF EXISTS "email";
--   (the copied profileFacts/reason cells may stay: the code before this change ignores them)
ALTER TABLE "recruiting_candidate_occurrences"
  ADD COLUMN IF NOT EXISTS "profileSourceEffectId" TEXT,
  ADD COLUMN IF NOT EXISTS "email" TEXT;

UPDATE "recruiting_candidate_occurrences" o SET
  "profileFacts" = COALESCE(o."profileFacts", CASE
    WHEN saved.result->>'profileFactsVersion' = '1' AND jsonb_typeof(entry->'_profile') = 'object'
    THEN entry->'_profile' END),
  "reason" = COALESCE(o."reason", CASE
    WHEN jsonb_typeof(entry->'reason') = 'string' THEN entry->>'reason' END),
  "profileSourceEffectId" = COALESCE(o."profileSourceEffectId", CASE
    WHEN jsonb_typeof(entry->'_profileSourceEffectId') = 'string'
    THEN entry->>'_profileSourceEffectId' END),
  "email" = COALESCE(o."email", CASE
    WHEN jsonb_typeof(entry->'email') = 'string' THEN entry->>'email' END)
FROM "external_effects" saved
CROSS JOIN LATERAL jsonb_array_elements(saved.result->'candidateRows') entry
WHERE saved."kind" = 'recruiting_research' AND saved."status" = 'completed'
  AND jsonb_typeof(saved.result->'candidateRows') = 'array'
  AND saved."id" = o."pageId"
  AND jsonb_typeof(entry->'rowIndex') = 'number'
  AND (entry->>'rowIndex')::numeric = o."rowIndex"
  AND entry->>'candidateKey' = o."candidateKey";
