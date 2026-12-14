import type { RecruitingCriterion } from "@rakazo/contracts";
import { recruitingCriterionText } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";

/**
 * People this account already found for any of its roles that match a new search's words, best
 * matches first, leaving out everyone the role already has or excluded. This is retrieval only:
 * every person returned is graded by the judge on the full profile for the new role before it
 * counts (P3). Any word of the query may match (Postgres full-text search, the lexemes OR-ed);
 * titles and headline weigh ten times job descriptions and long profiles are length-normalised, so
 * a title match outranks a description that repeats many of the search's words (stage check
 * 12-13: unweighted, recruiters and interns outranked ML engineers for an inference search).
 */
export async function accountPoolPersonKeys(
  prisma: Pick<PrismaClient, "$queryRaw">,
  owner: { spaceId: string; userId: string },
  query: string,
  excluded: readonly string[],
  limit: number,
): Promise<string[]> {
  if (!query.trim() || limit <= 0) return [];
  const rows = await prisma.$queryRaw<{ personKey: string }[]>`
    WITH q AS (
      SELECT nullif(replace(plainto_tsquery('english', ${query})::text, ' & ', ' | '), '') AS text
    )
    SELECT p."personKey"
    FROM recruiting_saved_profiles p, q
    WHERE q.text IS NOT NULL
      AND p."spaceId" = ${owner.spaceId}
      AND p."ownerUserId" = ${owner.userId}
      AND p."personKey" LIKE 'linkedin:%'
      AND NOT (p."personKey" = ANY(${[...excluded]}::text[]))
      AND p.search_doc @@ to_tsquery('english', q.text)
    ORDER BY ts_rank('{0,0,0.1,1}', p.search_doc, to_tsquery('english', q.text), 1) DESC, p."personKey"
    LIMIT ${limit}`;
  return rows.map((row) => row.personKey);
}

/**
 * The recruiter's nice-to-haves for a role, as its current requirements state them. A person found
 * for another role is reused only when the judge reads these too (recruiter 2026-12-14: a reused
 * person must really fit and be really good, e.g. "preferably worked in industry X").
 */
export async function rolePreferredCriteria(
  prisma: Pick<PrismaClient, "recruitingRole">,
  roleId: string,
): Promise<{ id: string; statement: string }[]> {
  const role = await prisma.recruitingRole.findUnique({
    where: { id: roleId },
    select: { currentRevision: { select: { criteria: true } } },
  });
  const criteria = role?.currentRevision?.criteria;
  if (!Array.isArray(criteria)) return [];
  return (criteria as unknown as RecruitingCriterion[])
    .filter((item) => item.priority === "preferred" && item.verificationMethod !== "spoken_language")
    .map((item) => ({ id: item.id, statement: recruitingCriterionText(item.expression) }));
}
