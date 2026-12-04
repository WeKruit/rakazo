-- Puts each person's assessment back on their newest saved row and restores the old, empty
-- recruiting_assessments shape (its legacy rows come back from the backup taken before the up).
WITH current AS (
  SELECT DISTINCT ON (a."roleId", a."candidateKey") a.*
  FROM "recruiting_assessments" a
  ORDER BY a."roleId", a."candidateKey", (a.criteria IS NOT NULL) DESC, a."requirementsRevision" DESC
), newest AS (
  SELECT DISTINCT ON (o."roleId", o."candidateKey") o."pageId", o."rowIndex", c.*
  FROM "recruiting_candidate_occurrences" o
  JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
  JOIN current c ON c."roleId" = o."roleId" AND c."candidateKey" = o."candidateKey"
  ORDER BY o."roleId", o."candidateKey", page."observedAt" DESC, o."rowIndex"
)
UPDATE "recruiting_candidate_occurrences" o
SET "matchFields" = CASE WHEN n.criteria IS NULL THEN o."matchFields"
    ELSE COALESCE(o."matchFields", '{}'::jsonb)
      || jsonb_build_object('criteria', n.criteria, 'requirementsRevision', n."requirementsRevision") END,
  "report" = CASE WHEN jsonb_typeof(o.report->'fields') = 'array'
    THEN jsonb_set(o.report, '{fields}', (o.report->'fields')
      || CASE WHEN n.summary <> '' THEN jsonb_build_array(jsonb_build_object('label', 'Requirements assessment', 'value', n.summary, 'sourceUrls', '[]'::jsonb)) ELSE '[]'::jsonb END
      || CASE WHEN n."locationTag" IS NOT NULL THEN jsonb_build_array(jsonb_build_object('label', 'Location tag', 'value', n."locationTag", 'sourceUrls', '[]'::jsonb)) ELSE '[]'::jsonb END)
    ELSE o.report END
FROM newest n
WHERE o."pageId" = n."pageId" AND o."rowIndex" = n."rowIndex";

DROP TABLE "recruiting_assessments";

CREATE TABLE "recruiting_assessments" (
    "roleId" TEXT NOT NULL,
    "candidateKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "basedOnVersion" INTEGER,
    "roleRevisionId" TEXT NOT NULL,
    "facts" JSONB NOT NULL,
    "judgments" JSONB NOT NULL,
    "questions" JSONB NOT NULL,
    "sourceRefs" JSONB NOT NULL,
    "createdByRunId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recruiting_assessments_pkey" PRIMARY KEY ("roleId","candidateKey","version")
);
ALTER TABLE "recruiting_assessments" ADD CONSTRAINT "recruiting_assessments_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_assessments" ADD CONSTRAINT "recruiting_assessments_roleRevisionId_fkey" FOREIGN KEY ("roleRevisionId") REFERENCES "recruiting_role_revisions"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "recruiting_assessments" ADD CONSTRAINT "recruiting_assessments_createdByRunId_fkey" FOREIGN KEY ("createdByRunId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_assessments" ADD CONSTRAINT "recruiting_assessments_version_check" CHECK ("version" = COALESCE("basedOnVersion", 0) + 1 AND "version" > 0 AND ("basedOnVersion" IS NULL OR "basedOnVersion" > 0));
CREATE TRIGGER recruiting_assessments_immutable BEFORE UPDATE ON "recruiting_assessments" FOR EACH ROW EXECUTE FUNCTION recruiting_reject_snapshot_update();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_assessments ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_assessments;
    CREATE POLICY rakazo_actor_isolation ON recruiting_assessments FOR ALL
    USING (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_assessments."roleId"))
    WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles parent WHERE parent."id"=recruiting_assessments."roleId") AND EXISTS (SELECT 1 FROM runs parent WHERE parent."id"=recruiting_assessments."createdByRunId") AND EXISTS (SELECT 1 FROM recruiting_role_revisions rev WHERE rev.id=recruiting_assessments."roleRevisionId" AND rev."roleId"=recruiting_assessments."roleId"));
  END IF;
END $$;
