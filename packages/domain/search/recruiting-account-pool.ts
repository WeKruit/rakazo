import { createHash } from "node:crypto";
import type { RecruitingCriterion } from "@rakazo/contracts";
import { recruitingCriterionText } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

/**
 * People in our internal pool (every person any account found, recruiter 2026-12-14: the pool is
 * ours, shared across accounts, never shown to recruiters) that match a new search's words, best
 * matches first, leaving out everyone the role already has or excluded. This is retrieval only:
 * every person returned is graded by the judge on the full profile for the new role before it
 * counts (P3), and only then reaches the recruiter, like any search result. Any word of the query
 * may match (Postgres full-text search, the lexemes OR-ed); headline, titles, companies and schools
 * weigh ten times job descriptions and long profiles are length-normalised, so a title match
 * outranks a description that repeats many of the search's words (stage check 12-13: unweighted,
 * recruiters and interns outranked ML engineers for an inference search). The industry and summary
 * of the companies and schools a person was at match too, at half a profile match's weight, so a
 * search naming an industry finds people whose own profile never names it (recruiter 2026-12-14:
 * "preferably worked in industry X").
 */
export async function poolPersonKeys(
  prisma: Pick<PrismaClient, "$queryRaw">,
  query: string,
  excluded: readonly string[],
  limit: number,
): Promise<string[]> {
  if (!query.trim() || limit <= 0) return [];
  const rows = await prisma.$queryRaw<{ personKey: string }[]>`
    WITH q AS (
      SELECT to_tsquery('english', nullif(replace(plainto_tsquery('english', ${query})::text, ' & ', ' | '), '')) AS tq
    ), by_organization AS (
      SELECT po."personId", max(ts_rank(c.search_doc, q.tq, 1)) AS rank
      FROM q, recruiting_companies c
      JOIN recruiting_pool_organizations po ON po."organizationId" = c.id
      WHERE c.search_doc @@ q.tq
      GROUP BY po."personId"
    )
    SELECT p."personKey"
    FROM recruiting_pool_people p CROSS JOIN q
    LEFT JOIN by_organization bo ON bo."personId" = p.id
    WHERE q.tq IS NOT NULL
      AND (p.search_doc @@ q.tq OR bo."personId" IS NOT NULL)
      AND NOT (p."personKey" = ANY(${[...excluded]}::text[]))
    ORDER BY
      (CASE WHEN p.search_doc @@ q.tq THEN ts_rank('{0,0,0.1,1}', p.search_doc, q.tq, 1) ELSE 0 END)
        + coalesce(bo.rank, 0) * 0.5 DESC,
      p."personKey"
    LIMIT ${limit}`;
  return rows.map((row) => row.personKey);
}

/**
 * What each person's companies and schools are, from the shared organization table, for the judge
 * to read beside the profile: one line per job or school whose organization has been read, in the
 * profile's order.
 */
export async function poolOrganizationFacts(
  prisma: Pick<PrismaClient, "$queryRaw">,
  personKeys: readonly string[],
): Promise<Map<string, { companies: string[]; schools: string[] }>> {
  if (!personKeys.length) return new Map();
  const rows = await prisma.$queryRaw<
    { personKey: string; kind: string; name: string; facts: string }[]
  >`
    SELECT p."personKey", po.kind, c.name, concat_ws(' ', c.industry, c.description) AS facts
    FROM recruiting_pool_people p
    JOIN recruiting_pool_organizations po ON po."personId" = p.id
    JOIN recruiting_companies c ON c.id = po."organizationId"
    WHERE p."personKey" = ANY(${[...personKeys]}::text[])
      AND (c.industry IS NOT NULL OR c.description IS NOT NULL)
    ORDER BY p."personKey", po.kind, po.position`;
  const facts = new Map<string, { companies: string[]; schools: string[] }>();
  for (const row of rows) {
    const line = `${row.name}: ${row.facts}`;
    const entry = facts.get(row.personKey) ?? { companies: [], schools: [] };
    const lines = row.kind === "school" ? entry.schools : entry.companies;
    if (!lines.includes(line)) lines.push(line);
    facts.set(row.personKey, entry);
  }
  return facts;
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
    select: { currentRevision: { select: { criteria: true, preferences: true } } },
  });
  return preferredCriteriaForRevision(role?.currentRevision?.criteria, role?.currentRevision?.preferences);
}

export function preferredCriteriaForRevision(criteria: unknown, preferences: unknown) {
  // The role saves a nice-to-have either as a preferred criterion or as a preference line in the
  // recruiter's words (branch play 12-19: "最好有视频或图像生成模型经验" went to preferences); both
  // are nice-to-haves, each with an id that stays while its words do.
  return [
    ...(Array.isArray(criteria) ? (criteria as unknown as RecruitingCriterion[]) : [])
      .filter((item) => item.priority === "preferred" && item.verificationMethod !== "spoken_language")
      .map((item) => ({ id: item.id, statement: recruitingCriterionText(item.expression) })),
    ...(Array.isArray(preferences) ? preferences : [])
      .filter((item): item is string => typeof item === "string" && item.trim() !== "")
      .map((statement) => ({
        id: `preference:${createHash("sha256").update(statement.trim()).digest("hex").slice(0, 16)}`,
        statement: statement.trim(),
      })),
  ];
}
