SET statement_timeout = 0;
-- The judge's verdicts on a person live once, in recruiting_assessments: one row per person per
-- revision of the role's requirements (plan step 16 class E, audit 11 D10). Saved rows go back to
-- being what the search returned. The old recruiting_assessments shape had no writer or reader;
-- back up the table and recruiting_candidate_occurrences before applying (pg_dump -t), and
-- down.sql puts the verdicts back on the saved rows.
DROP TABLE IF EXISTS "recruiting_assessments";

CREATE TABLE "recruiting_assessments" (
    "roleId" TEXT NOT NULL,
    "candidateKey" TEXT NOT NULL,
    "requirementsRevision" INTEGER NOT NULL,
    "criteria" JSONB,
    "summary" TEXT NOT NULL,
    "locationTag" TEXT,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recruiting_assessments_pkey" PRIMARY KEY ("roleId","candidateKey","requirementsRevision")
);

ALTER TABLE "recruiting_assessments" ADD CONSTRAINT "recruiting_assessments_roleId_candidateKey_fkey" FOREIGN KEY ("roleId", "candidateKey") REFERENCES "recruiting_candidates"("roleId", "candidateKey") ON DELETE CASCADE ON UPDATE CASCADE;

-- Each person's newest judged saved row gives their assessment; a person with none whose newest
-- row says "Not checked" keeps that mark, open to the next pass.
WITH line AS (
  SELECT o."pageId", o."rowIndex",
    (SELECT f->>'value' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.report->'fields') = 'array'
      THEN o.report->'fields' ELSE '[]'::jsonb END) f WHERE f->>'label' = 'Requirements assessment' LIMIT 1) AS summary,
    (SELECT f->>'value' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.report->'fields') = 'array'
      THEN o.report->'fields' ELSE '[]'::jsonb END) f WHERE f->>'label' = 'Location tag' LIMIT 1) AS "locationTag"
  FROM "recruiting_candidate_occurrences" o
), judged AS (
  SELECT DISTINCT ON (o."roleId", o."candidateKey") o."roleId", o."candidateKey",
    COALESCE(CASE WHEN jsonb_typeof(o."matchFields"->'requirementsRevision') = 'number'
      THEN (o."matchFields"->>'requirementsRevision')::int END, rev.revision) AS revision,
    o."matchFields"->'criteria' AS criteria, line.summary, line."locationTag"
  FROM "recruiting_candidate_occurrences" o
  JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
  JOIN "recruiting_role_revisions" rev ON rev.id = page."roleRevisionId"
  JOIN line ON line."pageId" = o."pageId" AND line."rowIndex" = o."rowIndex"
  WHERE jsonb_typeof(o."matchFields"->'criteria') = 'array'
  ORDER BY o."roleId", o."candidateKey", page."observedAt" DESC, o."rowIndex"
)
INSERT INTO "recruiting_assessments" ("roleId", "candidateKey", "requirementsRevision", "criteria", "summary", "locationTag")
SELECT "roleId", "candidateKey", revision, criteria, COALESCE(summary, ''), "locationTag" FROM judged;

WITH newest AS (
  SELECT DISTINCT ON (o."roleId", o."candidateKey") o."roleId", o."candidateKey", o."pageId", o."rowIndex", rev.revision
  FROM "recruiting_candidate_occurrences" o
  JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
  JOIN "recruiting_role_revisions" rev ON rev.id = page."roleRevisionId"
  ORDER BY o."roleId", o."candidateKey", page."observedAt" DESC, o."rowIndex"
)
INSERT INTO "recruiting_assessments" ("roleId", "candidateKey", "requirementsRevision", "summary", "claimedAt")
SELECT n."roleId", n."candidateKey", n.revision, f->>'value', '1970-01-01'
FROM newest n
JOIN "recruiting_candidate_occurrences" o ON o."pageId" = n."pageId" AND o."rowIndex" = n."rowIndex"
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.report->'fields') = 'array'
  THEN o.report->'fields' ELSE '[]'::jsonb END) f
WHERE f->>'label' = 'Requirements assessment' AND f->>'value' LIKE 'Not checked%'
  AND NOT EXISTS (SELECT 1 FROM "recruiting_assessments" a
    WHERE a."roleId" = n."roleId" AND a."candidateKey" = n."candidateKey")
ON CONFLICT DO NOTHING;

-- The saved rows keep only what the search returned.
UPDATE "recruiting_candidate_occurrences" o
SET "matchFields" = o."matchFields" - 'criteria' - 'requirementsRevision'
WHERE o."matchFields" ? 'criteria' OR o."matchFields" ? 'requirementsRevision';

UPDATE "recruiting_candidate_occurrences" o
SET "report" = jsonb_set(o.report, '{fields}', COALESCE((SELECT jsonb_agg(f ORDER BY n)
  FROM jsonb_array_elements(o.report->'fields') WITH ORDINALITY AS e(f, n)
  WHERE f->>'label' NOT IN ('Requirements assessment', 'Location tag')), '[]'::jsonb))
WHERE jsonb_typeof(o.report->'fields') = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.report->'fields') f
    WHERE f->>'label' IN ('Requirements assessment', 'Location tag'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_assessments ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_assessments;
    CREATE POLICY rakazo_actor_isolation ON recruiting_assessments FOR ALL
    USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_assessments."roleId"))
    WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_assessments."roleId"));
  END IF;
END $$;
