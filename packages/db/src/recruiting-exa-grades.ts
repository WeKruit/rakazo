import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { RECRUITING_GRADES } from "./recruiting-person-record.js";

export type OriginalExaGrade = {
  roleId: string;
  candidateKey: string;
  grade: string;
  score: number;
  reason: string | null;
  pageId: string;
  roleRevisionId: string;
  providerEffectId: string;
};

/** The immutable occurrence is the normalized projection of this one connector result. The
 * report retains the provider's score even where a legacy self-grade already occupied grade.
 * A named recheck or an old save_grades page cannot become a person's discovery grade. */
export function originalExaGradesSql(roleIds: readonly string[], keys?: readonly string[]) {
  return Prisma.sql`SELECT DISTINCT ON (o."roleId",o."candidateKey")
    o."roleId",o."candidateKey",value.grade,value.score,o.reason,
    o."pageId",page."roleRevisionId", native.id AS "providerEffectId"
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
    WHERE o."roleId" IN (${Prisma.join(roleIds)}) ${keys ? Prisma.sql`AND o."candidateKey" IN (${Prisma.join(keys)})` : Prisma.empty}
      AND ((binding->>'roleId'=o."roleId" AND binding->'candidateKeys'='[]'::jsonb AND binding ? 'runId') OR historical.verified=1)
      AND value.grade IN (${Prisma.join([...RECRUITING_GRADES])}) AND value.score BETWEEN 0 AND 100
    ORDER BY o."roleId",o."candidateKey",page."observedAt",page."effectId" COLLATE "C",o."rowIndex"`;
}

export async function readOriginalExaGrades(
  db: Pick<PrismaClient, "$queryRaw">,
  roleId: string,
  keys?: readonly string[],
) {
  const rows =
    keys?.length === 0
      ? []
      : await db.$queryRaw<OriginalExaGrade[]>(originalExaGradesSql([roleId], keys));
  return new Map(rows.map((r) => [r.candidateKey, r]));
}

export async function countSavedPeopleByExaGrade(
  db: Pick<PrismaClient, "$queryRaw">,
  owner: { userId: string; spaceId: string },
  roleIds: readonly string[],
) {
  return db.$queryRaw<{ roleId: string; grade: string | null; count: number }[]>(Prisma.sql`
    WITH grades AS MATERIALIZED (${originalExaGradesSql(roleIds)})
    SELECT c."roleId",g.grade,count(*)::int AS count FROM recruiting_candidates c
    JOIN recruiting_roles r ON r.id=c."roleId" AND r."userId"=${owner.userId} AND r."spaceId"=${owner.spaceId}
    LEFT JOIN grades g USING ("roleId","candidateKey") WHERE c."roleId" IN (${Prisma.join(roleIds)})
    GROUP BY c."roleId",g.grade`);
}

/** The grades a search may give a person it found; anything else is not saved as a grade. */
export const SEARCH_MATCH_TIERS: ReadonlySet<string> = new Set(RECRUITING_GRADES);

/** The grade a saved search row shows the agent: its tier, score and the requirements not shown. */
export function gradeShown(
  row: Record<string, unknown>,
  original?: OriginalExaGrade,
  incoming?: { sourceEffectId: string },
) {
  if (original)
    return {
      alreadyGraded: true,
      grade: original.grade,
      score: original.score,
      gradeSource: "exa",
      gradeSourceEffectId: original.providerEffectId,
      gradeReason: original.reason,
    };
  if (
    !incoming ||
    typeof row.match_tier !== "string" ||
    !SEARCH_MATCH_TIERS.has(row.match_tier) ||
    typeof row.match_score !== "number"
  )
    return {};
  return {
    grade: row.match_tier,
    score: row.match_score,
    gradeSource: "exa",
    gradeSourceEffectId: incoming.sourceEffectId,
    gradeReason: row.why_recommended ?? null,
  };
}
