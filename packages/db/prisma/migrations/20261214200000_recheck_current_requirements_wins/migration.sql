-- A re-check bound to earlier requirements that returns after the re-check under newer ones never
-- replaces the newer one's grade (PM fieldbook 12-14: requirements changed twice, the first re-check
-- came back last and its grade won because re-checks were ordered by when they were saved). Among a
-- person's re-checks the one under the highest requirements version wins; save time breaks ties.
SET statement_timeout = 0;
BEGIN;
CREATE OR REPLACE FUNCTION recruiting_original_exa_grades(role_ids text[], keys text[])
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
      AND ((binding->>'roleId'=o."roleId" AND binding ? 'runId'
          AND (binding->'candidateKeys'='[]'::jsonb OR binding->'candidateKeys' ? o."candidateKey"))
        OR historical.verified=1)
      AND value.grade IN ('Strong','Promising','Partial','Uncertain') AND value.score BETWEEN 0 AND 100
    ORDER BY o."roleId",o."candidateKey",
      -- The re-check under the newest requirements, else their first grade.
      (jsonb_typeof(binding->'candidateKeys')='array' AND binding->'candidateKeys'<>'[]'::jsonb) DESC,
      CASE WHEN jsonb_typeof(binding->'candidateKeys')='array' AND binding->'candidateKeys'<>'[]'::jsonb
        AND jsonb_typeof(binding->'requirementsRevision')='number'
        THEN (binding->>'requirementsRevision')::int END DESC NULLS LAST,
      CASE WHEN jsonb_typeof(binding->'candidateKeys')='array' AND binding->'candidateKeys'<>'[]'::jsonb
        THEN page."observedAt" END DESC,
      page."observedAt",page."effectId" COLLATE "C",o."rowIndex"
$$;

-- People re-checked more than once take the grade of the re-check under the newest requirements.
SELECT recruiting_project_exa_grades(p."effectId")
  FROM recruiting_candidate_pages p
 WHERE EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o
   JOIN external_effects native ON native.id=o."profileSourceEffectId"
   WHERE o."pageId"=p."effectId"
     AND jsonb_typeof(COALESCE(native.result->'providerResult',native.result)#>'{recruitingSearchBinding,candidateKeys}')='array'
     AND COALESCE(native.result->'providerResult',native.result)#>'{recruitingSearchBinding,candidateKeys}'<>'[]'::jsonb);
COMMIT;
