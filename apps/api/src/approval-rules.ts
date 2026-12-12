import type { ActionApprovalRule } from "@rakazo/contracts";
import { ROLE_SEND_RULE } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

type RuleRow = {
  id: string;
  effect: string;
  matchKind: string;
  matchValue: string;
  createdAt: Date;
};

/**
 * The recruiter's approval rules as Settings lists them. A role's standing send rule
 * (`role_send`, chosen on a send card) carries its role's title, read in one query.
 */
export async function approvalRulesForList(
  prisma: Pick<PrismaClient, "thread">,
  spaceId: string,
  rows: RuleRow[],
): Promise<ActionApprovalRule[]> {
  const threadOf = (row: RuleRow) => row.matchValue.split(":")[0]!;
  const roleRows = rows.filter((row) => row.matchKind === ROLE_SEND_RULE);
  const roles = roleRows.length
    ? await prisma.thread.findMany({
        where: { id: { in: roleRows.map(threadOf) }, spaceId },
        select: { id: true, activeRecruitingRole: { select: { title: true } } },
      })
    : [];
  const titles = new Map(roles.map((role) => [role.id, role.activeRecruitingRole?.title ?? null]));
  return rows.map((row) => ({
    id: row.id,
    effect: row.effect as ActionApprovalRule["effect"],
    matchKind: row.matchKind as ActionApprovalRule["matchKind"],
    matchValue: row.matchValue,
    ...(row.matchKind === ROLE_SEND_RULE ? { roleTitle: titles.get(threadOf(row)) ?? null } : {}),
    createdAt: row.createdAt.toISOString(),
  }));
}
