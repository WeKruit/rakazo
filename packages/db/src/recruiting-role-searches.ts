import { Prisma } from "./client.js";

/** One search the recruiter started on a role: a new find-N request, or the role's requirements
 * changed and a search ran under them. Its people are the ones first found from its start until
 * the next search started (user 12-15: one tab per search, the newest shown). */
export type RoleSearch = { id: string; startedAt: Date; people: number };

/** The role's searches, oldest first, from stored records only: search requests, the requirement
 * versions a saved result was searched under, and each person's stored first-seen time. A search
 * with nobody first found in it is left out unless it is the newest (it may still be running). */
export async function roleSearches(
  tx: Prisma.TransactionClient,
  roleId: string,
): Promise<RoleSearch[]> {
  const rows = await tx.$queryRaw<
    { id: string; startedAt: Date; until: Date | null; people: number }[]
  >(Prisma.sql`
    WITH searched AS (
      SELECT v.id, v.revision, v."createdAt" FROM recruiting_role_revisions v
      WHERE v."roleId"=${roleId}
        AND EXISTS (SELECT 1 FROM recruiting_candidate_pages p WHERE p."roleRevisionId"=v.id)
    ), starts AS (
      SELECT q."sourceMessageId" AS id, q."createdAt" AS at FROM recruiting_search_requests q
      WHERE q."roleId"=${roleId}
      UNION ALL
      SELECT s.id, s."createdAt" FROM searched s WHERE s.revision > (SELECT min(revision) FROM searched)
    ), ordered AS (
      SELECT id, at, lead(at) OVER (ORDER BY at, id) AS until, row_number() OVER (ORDER BY at, id) AS n
      FROM starts
    )
    SELECT o.id, o.at AS "startedAt", o.until, (
      SELECT count(*)::int FROM recruiting_candidates c
      WHERE c."roleId"=${roleId} AND c."sourcingFirstSeenAt" IS NOT NULL
        AND (o.n=1 OR c."sourcingFirstSeenAt">=o.at)
        AND (o.until IS NULL OR c."sourcingFirstSeenAt"<o.until)
    ) AS people
    FROM ordered o ORDER BY o.n`);
  return rows
    .filter((row, index) => row.people > 0 || index === rows.length - 1)
    .map(({ id, startedAt, people }) => ({ id, startedAt, people }));
}

/** The search a list shows: "latest" is the newest that found someone when the role has more
 * than one (PM 12-15: a requirement change that found no one new opened an empty table under a
 * header counting 11); "all", an unknown id or a role with one search shows everyone. */
export function selectRoleSearch(searches: readonly RoleSearch[], requested: string | undefined) {
  if (!requested || requested === "all" || searches.length < 2) return null;
  const index =
    requested === "latest"
      ? searches.findLastIndex((s) => s.people > 0)
      : searches.findIndex((s) => s.id === requested);
  if (index < 0) return null;
  // A search left out for having nobody adds no one to the one before it.
  return {
    id: searches[index]!.id,
    from: index === 0 ? null : searches[index]!.startedAt,
    until: index === searches.length - 1 ? null : searches[index + 1]!.startedAt,
  };
}

/** Rows of the candidate index first found within the selected search. */
export function roleSearchClause(window: NonNullable<ReturnType<typeof selectRoleSearch>>) {
  return Prisma.sql`EXISTS (SELECT 1 FROM recruiting_candidates s
    WHERE s."roleId"=b."roleId" AND s."candidateKey"=b."candidateKey" AND s."sourcingFirstSeenAt" IS NOT NULL
      ${window.from ? Prisma.sql`AND s."sourcingFirstSeenAt">=${window.from}` : Prisma.empty}
      ${window.until ? Prisma.sql`AND s."sourcingFirstSeenAt"<${window.until}` : Prisma.empty})`;
}
