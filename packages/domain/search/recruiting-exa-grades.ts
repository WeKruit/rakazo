import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { RECRUITING_GRADES } from "../candidates/recruiting-person-record.js";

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

/** Each person's search grade on these roles, as saved when the page that gave it completed
 * (recruiting_candidate_exa_grades, kept by the recruiting_project_exa_grades trigger from the
 * immutable occurrences): the grade from their newest re-check after the requirements changed,
 * else the first grade a search gave them (maintainer's card 12-14). A re-check grades only the
 * people it names; an old save_grades page never grades anyone. */
export function originalExaGradesSql(roleIds: readonly string[], keys?: readonly string[]) {
  return Prisma.sql`SELECT g."roleId",g."candidateKey",g.grade,g.score,g.reason,
    g."pageId",g."roleRevisionId",g."providerEffectId"
    FROM recruiting_candidate_exa_grades g
    WHERE g."roleId" IN (${Prisma.join(roleIds)}) ${keys ? Prisma.sql`AND g."candidateKey" IN (${Prisma.join(keys)})` : Prisma.empty}`;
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
