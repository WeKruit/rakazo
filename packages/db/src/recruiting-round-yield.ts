import { Prisma } from "./client.js";

type Db = Pick<Prisma.TransactionClient, "$queryRaw">;

/**
 * Counted people each collected discovery round of a request added, oldest first: a fact for the
 * role, never a pause (user 12-19: no blocks on the recruiter's request; it replaces the low-yield
 * pause of 2026-12-14). A person belongs to the round whose search first saved them; quick-search
 * rows share their round's creation id.
 */
export async function requestRoundYield(
  db: Db,
  scope: { roleId: string },
  requestId: string,
  counted: readonly string[],
): Promise<{ rounds: { at: Date; added: number }[] }> {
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
  return { rounds: rows.map((row) => ({ at: row.at, added: row.keys.length })) };
}
