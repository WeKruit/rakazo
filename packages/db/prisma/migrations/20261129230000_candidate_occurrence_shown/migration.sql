SET statement_timeout = 0;
-- What a save showed the agent about each person moves onto the person's row, so a later save
-- rebuilds reused rows from the rows instead of the save's effect result. Copies into empty cells.
-- Reverse:
--   ALTER TABLE "recruiting_candidate_occurrences" DROP COLUMN IF EXISTS "shown";
ALTER TABLE "recruiting_candidate_occurrences" ADD COLUMN IF NOT EXISTS "shown" JSONB;

UPDATE "recruiting_candidate_occurrences" o
SET "shown" = entry - ARRAY['rowIndex', 'candidateKey', 'alreadyInPool', 'name', 'title',
  'company', 'location', 'reason', 'email', '_profile', '_profileSourceEffectId']
FROM "external_effects" saved
CROSS JOIN LATERAL jsonb_array_elements(saved.result->'candidateRows') entry
WHERE o."shown" IS NULL
  AND saved."kind" = 'recruiting_research' AND saved."status" = 'completed'
  AND jsonb_typeof(saved.result->'candidateRows') = 'array'
  AND saved."id" = o."pageId"
  AND jsonb_typeof(entry) = 'object'
  AND jsonb_typeof(entry->'rowIndex') = 'number'
  AND (entry->>'rowIndex')::numeric = o."rowIndex"
  AND entry->>'candidateKey' = o."candidateKey";
