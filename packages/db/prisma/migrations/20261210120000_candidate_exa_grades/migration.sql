-- Each person's original search grade on a role, saved once when the search page that gave it
-- completes, instead of being derived again from the page, its saving receipt and the provider
-- receipt on every read (that derivation took 1.1–1.8 s per call on stage 12-10 and ran inside
-- Results, calibration rounds, the role list, live updates and the agent's role state).
-- The derivation itself is unchanged: recruiting_original_exa_grades is the former read query.
SET statement_timeout = 0;
BEGIN;
CREATE FUNCTION recruiting_original_exa_grades(role_ids text[], keys text[])
RETURNS TABLE ("roleId" text, "candidateKey" text, grade text, score double precision, reason text,
  "pageId" text, "roleRevisionId" text, "providerEffectId" text)
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT ON (o."roleId",o."candidateKey")
    o."roleId",o."candidateKey",value.grade,value.score,o.reason,
    o."pageId",page."roleRevisionId", native.id
    FROM recruiting_candidate_occurrences o
    JOIN recruiting_candidate_pages page ON page."effectId"=o."pageId" AND page."roleId"=o."roleId"
    JOIN external_effects saving ON saving.id=page."effectId" AND saving.kind='recruiting_research'
      AND saving.status='completed' AND saving.request->>'operation'='save_search'
    JOIN external_effects native ON native.id=o."profileSourceEffectId" AND native."spaceId"=saving."spaceId" AND native."runId"=saving."runId"
      AND native."recruitingExaSource" AND native.status='completed'
    CROSS JOIN LATERAL (SELECT COALESCE(native.result->'providerResult',native.result) AS result) provider
    CROSS JOIN LATERAL (SELECT COALESCE(provider.result->'recruitingSearchBinding',provider.result#>'{recruitingQuickSearch,binding}') AS binding) bound
    LEFT JOIN LATERAL (
      SELECT 1 AS verified
      FROM (SELECT provider.result#>>'{content,0,text}' AS raw) call
      CROSS JOIN LATERAL (SELECT CASE WHEN call.raw IS JSON OBJECT THEN call.raw::jsonb END AS receipt) terminal
      WHERE binding IS NULL
        AND receipt->>'status'='completed' AND starts_with(receipt->>'id','agent_run_')
        AND jsonb_typeof(receipt->'request')='object' AND receipt#>'{request,input,data}' IS NULL
        AND jsonb_typeof(receipt#>'{output,structured,people}')='array'
      LIMIT 1
    ) historical ON binding IS NULL
    CROSS JOIN LATERAL (SELECT
      jsonb_path_query_first(o.report,'$.fields[*] ? (@.label == "Match tier").value') #>> '{}' AS tier,
      jsonb_path_query_first(o.report,'$.fields[*] ? (@.label == "Match score").value') #>> '{}' AS score
    ) report
    CROSS JOIN LATERAL (SELECT COALESCE(o."matchFields"->>'match_tier',report.tier) AS grade,
      CASE WHEN jsonb_typeof(o."matchFields"->'match_score')='number' THEN (o."matchFields"->>'match_score')::float8
        WHEN report.score ~ '^[0-9]{1,3}$' THEN report.score::float8 END AS score) value
    WHERE o."roleId" = ANY(role_ids) AND (keys IS NULL OR o."candidateKey" = ANY(keys))
      AND ((binding->>'roleId'=o."roleId" AND binding->'candidateKeys'='[]'::jsonb AND binding ? 'runId') OR historical.verified=1)
      AND value.grade IN ('Strong','Promising','Partial','Uncertain') AND value.score BETWEEN 0 AND 100
    ORDER BY o."roleId",o."candidateKey",page."observedAt",page."effectId" COLLATE "C",o."rowIndex"
$$;

CREATE TABLE recruiting_candidate_exa_grades (
  "roleId" text NOT NULL REFERENCES recruiting_roles(id) ON DELETE CASCADE,
  "candidateKey" text NOT NULL,
  "userId" text NOT NULL,
  "spaceId" text NOT NULL,
  grade text NOT NULL,
  score double precision NOT NULL,
  reason text,
  "pageId" text NOT NULL REFERENCES recruiting_candidate_pages("effectId") ON DELETE CASCADE,
  "roleRevisionId" text NOT NULL,
  "providerEffectId" text NOT NULL,
  PRIMARY KEY ("roleId","candidateKey")
);
CREATE INDEX recruiting_candidate_exa_grades_page_idx ON recruiting_candidate_exa_grades ("pageId");

-- A person's first grade can only change when a page with their row completes: recompute those
-- people from every page of the role, so an earlier page always wins.
CREATE FUNCTION recruiting_project_exa_grades(page_id text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO recruiting_candidate_exa_grades
    ("roleId","candidateKey","userId","spaceId",grade,score,reason,"pageId","roleRevisionId","providerEffectId")
  SELECT g."roleId",g."candidateKey",r."userId",r."spaceId",g.grade,g.score,g.reason,g."pageId",g."roleRevisionId",g."providerEffectId"
    FROM recruiting_candidate_pages p
    JOIN recruiting_roles r ON r.id=p."roleId"
    CROSS JOIN LATERAL recruiting_original_exa_grades(ARRAY[p."roleId"],
      ARRAY(SELECT DISTINCT o."candidateKey" FROM recruiting_candidate_occurrences o WHERE o."pageId"=p."effectId")) g
   WHERE p."effectId"=page_id
  ON CONFLICT ("roleId","candidateKey") DO UPDATE SET grade=EXCLUDED.grade, score=EXCLUDED.score,
    reason=EXCLUDED.reason, "pageId"=EXCLUDED."pageId", "roleRevisionId"=EXCLUDED."roleRevisionId",
    "providerEffectId"=EXCLUDED."providerEffectId"
$$;

-- A page's grades are projected when the last of its two parts lands: the saving receipt turning
-- completed (the product writes the rows first), or the rows arriving under a receipt that is
-- already completed (imports and replays).
CREATE FUNCTION project_exa_grades_effect() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM public.recruiting_project_exa_grades(NEW.id);
  RETURN NULL;
END
$$;
CREATE TRIGGER project_exa_grades_update AFTER UPDATE OF status ON external_effects FOR EACH ROW
WHEN (NEW.kind='recruiting_research' AND NEW.status='completed' AND OLD.status IS DISTINCT FROM 'completed'
  AND NEW.request->>'operation'='save_search')
EXECUTE FUNCTION project_exa_grades_effect();

CREATE FUNCTION project_exa_grades_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE page text;
BEGIN
  FOR page IN SELECT DISTINCT n."pageId" FROM added n
    JOIN public.external_effects e ON e.id=n."pageId" AND e.kind='recruiting_research'
      AND e.status='completed' AND e.request->>'operation'='save_search'
  LOOP
    PERFORM public.recruiting_project_exa_grades(page);
  END LOOP;
  RETURN NULL;
END
$$;
CREATE TRIGGER project_exa_grades_rows AFTER INSERT ON recruiting_candidate_occurrences
REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION project_exa_grades_rows();

ALTER TABLE recruiting_candidate_exa_grades ENABLE ROW LEVEL SECURITY;
CREATE POLICY candidate_exa_grades_owner_read ON recruiting_candidate_exa_grades FOR SELECT USING (
  "userId"=NULLIF(current_setting('app.user_id',true),'') AND "spaceId"=NULLIF(current_setting('app.space_id',true),'')
  AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId"="spaceId" AND m."userId"="userId")
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT ON recruiting_candidate_exa_grades TO rakazo_actor;
  END IF;
END $$;
COMMIT;

-- The backfill reads every saved page (76 s on stage 12-10), so it runs after the triggers are
-- committed: holding the trigger lock on external_effects that long would stop every write.
-- A page completing meanwhile is projected by its trigger with the same derivation.
INSERT INTO recruiting_candidate_exa_grades
  ("roleId","candidateKey","userId","spaceId",grade,score,reason,"pageId","roleRevisionId","providerEffectId")
SELECT g."roleId",g."candidateKey",r."userId",r."spaceId",g.grade,g.score,g.reason,g."pageId",g."roleRevisionId",g."providerEffectId"
  FROM recruiting_roles r
  CROSS JOIN LATERAL recruiting_original_exa_grades(ARRAY[r.id], NULL) g
ON CONFLICT ("roleId","candidateKey") DO NOTHING;
