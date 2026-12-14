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
 * 12-13: unweighted, recruiters and interns outranked ML engineers for an inference search). The
 * industry and summary of the companies a person worked at match too, at half a profile match's
 * weight, so a search naming an industry finds people whose own profile never names it (recruiter
 * 2026-12-14: "preferably worked in industry X").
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
      SELECT to_tsquery('english', nullif(replace(plainto_tsquery('english', ${query})::text, ' & ', ' | '), '')) AS tq
    ), owned AS (
      SELECT p.id, p."personKey", p.search_doc
      FROM recruiting_saved_profiles p
      WHERE p."spaceId" = ${owner.spaceId}
        AND p."ownerUserId" = ${owner.userId}
        AND p."personKey" LIKE 'linkedin:%'
        AND NOT (p."personKey" = ANY(${[...excluded]}::text[]))
    ), by_company AS (
      SELECT pc."profileId", max(ts_rank(c.search_doc, q.tq, 1)) AS rank
      FROM q, recruiting_companies c
      JOIN recruiting_profile_companies pc ON pc."companyId" = c.id
      JOIN owned o ON o.id = pc."profileId"
      WHERE c.search_doc @@ q.tq
      GROUP BY pc."profileId"
    )
    SELECT o."personKey"
    FROM owned o CROSS JOIN q
    LEFT JOIN by_company bc ON bc."profileId" = o.id
    WHERE q.tq IS NOT NULL AND (o.search_doc @@ q.tq OR bc."profileId" IS NOT NULL)
    ORDER BY
      (CASE WHEN o.search_doc @@ q.tq THEN ts_rank('{0,0,0.1,1}', o.search_doc, q.tq, 1) ELSE 0 END)
        + coalesce(bc.rank, 0) * 0.5 DESC,
      o."personKey"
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

/**
 * What each person's companies do, from the shared company table, for the judge to read beside the
 * profile: one line per job whose company has been read, in the profile's order.
 */
export async function accountPoolCompanyFacts(
  prisma: Pick<PrismaClient, "$queryRaw">,
  owner: { spaceId: string; userId: string },
  personKeys: readonly string[],
): Promise<Map<string, string[]>> {
  if (!personKeys.length) return new Map();
  const rows = await prisma.$queryRaw<{ personKey: string; name: string; facts: string }[]>`
    SELECT p."personKey", c.name, concat_ws(' ', c.industry, c.description) AS facts
    FROM recruiting_saved_profiles p
    JOIN recruiting_profile_companies pc ON pc."profileId" = p.id
    JOIN recruiting_companies c ON c.id = pc."companyId"
    WHERE p."spaceId" = ${owner.spaceId} AND p."ownerUserId" = ${owner.userId}
      AND p."personKey" = ANY(${[...personKeys]}::text[])
      AND (c.industry IS NOT NULL OR c.description IS NOT NULL)
    ORDER BY p."personKey", pc.position`;
  const facts = new Map<string, string[]>();
  for (const row of rows) {
    const line = `${row.name}: ${row.facts}`;
    const lines = facts.get(row.personKey) ?? [];
    if (!lines.includes(line)) lines.push(line);
    facts.set(row.personKey, lines);
  }
  return facts;
}
