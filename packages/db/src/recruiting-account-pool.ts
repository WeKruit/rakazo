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
 * How many people credited to this request of a role are also people of the same owner's other
 * roles: the share of a role's list the recruiter has already seen elsewhere.
 */
export async function requestPeopleSharedWithOtherRoles(
  prisma: Pick<PrismaClient, "$queryRaw">,
  scope: { roleId: string; userId: string; requestId: string },
): Promise<number> {
  const [row] = await prisma.$queryRaw<{ shared: bigint }[]>`
    SELECT count(*) AS shared
    FROM recruiting_candidates c
    WHERE c."roleId" = ${scope.roleId}
      AND c."creditedRequestId" = ${scope.requestId}
      AND EXISTS (
        SELECT 1
        FROM recruiting_roles r
        JOIN recruiting_candidates o ON o."roleId" = r.id AND o."candidateKey" = c."candidateKey"
        WHERE r."userId" = ${scope.userId} AND r.id <> c."roleId"
      )`;
  return Number(row?.shared ?? 0);
}
