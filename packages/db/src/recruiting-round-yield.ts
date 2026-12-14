import { Prisma } from "./client.js";

/** Two collected rounds in a row that each add at most this many counted people pause the
 * request once (maintainer card 2026-12-14: pause and ask once whether to continue). */
export const LOW_YIELD_ROUND_PEOPLE = 2;

type Db = Pick<Prisma.TransactionClient, "$queryRaw">;

/**
 * Counted people each collected discovery round of a request added, oldest first, and whether
 * the request is paused for low yield: its last two rounds each added at most
 * LOW_YIELD_ROUND_PEOPLE, and the recruiter has not written in the role's conversation since the
 * first time that happened on this request (the pause asks once; their answer ends it).
 * A person belongs to the round whose search first saved them; quick-search rows share their
 * round's creation id.
 */
export async function requestRoundYield(
  db: Db,
  scope: { roleId: string },
  requestId: string,
  counted: readonly string[],
): Promise<{ rounds: { at: Date; added: number }[]; lowYield: boolean }> {
  const rows = await db.$queryRaw<{ round: string; at: Date; keys: string[] }[]>(Prisma.sql`
    WITH rounds AS (
      SELECT split_part(e."idempotencyKey", ':', 2) AS round, e."createdAt" AS at
      FROM external_effects e
      WHERE starts_with(e."idempotencyKey", 'recruiting-terminal:') AND e.status='completed'
        AND e.result#>>'{recruitingSearchBinding,roleId}'=${scope.roleId}
        AND e.result#>>'{recruitingSearchBinding,requestId}'=${requestId}
    ), first_seen AS (
      SELECT DISTINCT ON (o."candidateKey") o."candidateKey", split_part(e."idempotencyKey", ':', 2) AS round
      FROM recruiting_candidate_occurrences o JOIN external_effects e ON e.id=o."profileSourceEffectId"
      WHERE o."roleId"=${scope.roleId} AND o."candidateKey" IN (${counted.length ? Prisma.join(counted) : Prisma.sql`NULL`})
      ORDER BY o."candidateKey", e."createdAt"
    )
    SELECT r.round, r.at, COALESCE(array_agg(f."candidateKey") FILTER (WHERE f."candidateKey" IS NOT NULL), '{}') AS keys
    FROM rounds r LEFT JOIN first_seen f ON f.round=r.round
    GROUP BY r.round, r.at ORDER BY r.at`);
  const rounds = rows.map((row) => ({ at: row.at, added: row.keys.length }));
  const low = (i: number) =>
    i >= 1 && rounds[i]!.added <= LOW_YIELD_ROUND_PEOPLE && rounds[i - 1]!.added <= LOW_YIELD_ROUND_PEOPLE;
  const last = rounds.length - 1;
  if (!low(last)) return { rounds, lowYield: false };
  const first = rounds.findIndex((_, i) => low(i));
  const [answered] = await db.$queryRaw<{ answered: boolean }[]>(Prisma.sql`
    SELECT EXISTS(SELECT 1 FROM messages m JOIN recruiting_roles r ON r."sourceThreadId"=m."threadId"
      WHERE r.id=${scope.roleId} AND m.role='user' AND m."createdAt">${rounds[first]!.at}) AS answered`);
  return { rounds, lowYield: !answered?.answered };
}
