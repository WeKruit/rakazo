import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { candidateIndexQuery } from "./recruiting.js";
import { readRoleMailContacts } from "../mail/recruiting-role-mail-contacts.js";
import { IsolationError } from "@rakazo/db";

/**
 * Each role's Results total (what `listRecruitingCandidates` reports unfiltered), for many roles in
 * one transaction: one mail-contact read for the account, one newest-page read, one count
 * statement. The roles table read every role's Results page for this number (25 roles: 4.9 s on
 * stage 12-12). A CRM-bound role adds CRM-only people to its total, so its caller reads it in full.
 */
export async function countRoleResults(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  roleIds: readonly string[],
): Promise<Map<string, number>> {
  const ids = [...new Set(roleIds)];
  if (!ids.length) return new Map();
  return prisma.$transaction(
    async (tx) => {
      const owned = await tx.recruitingRole.findMany({
        where: { id: { in: ids }, userId: actor.userId, spaceId: actor.spaceId },
        select: { id: true },
      });
      if (owned.length !== ids.length) throw new IsolationError();
      const named = await readRoleMailContacts(tx, actor);
      // The same grade domain listRecruitingCandidates sorts by: each role's newest saved result.
      const newest = await tx.$queryRaw<{ roleId: string; effectId: string }[]>(Prisma.sql`
        SELECT DISTINCT ON ("roleId") "roleId", "effectId" FROM recruiting_candidate_pages
        WHERE "roleId" IN (${Prisma.join(ids)})
        ORDER BY "roleId", "observedAt" DESC, "effectId" DESC`);
      const page = new Map(newest.map((row) => [row.roleId, row.effectId]));
      const counts = ids.map(
        (id) => Prisma.sql`SELECT ${id}::text AS "roleId", (${candidateIndexQuery(
          id,
          "ranking",
          page.get(id),
          {},
          named.filter((contact) => contact.roleId === id),
        )} SELECT count(*) FROM base)::int AS total`,
      );
      const rows = await tx.$queryRaw<{ roleId: string; total: number }[]>(
        Prisma.join(counts, " UNION ALL "),
      );
      return new Map(rows.map((row) => [row.roleId, row.total]));
    },
    { isolationLevel: "RepeatableRead" },
  );
}
