import type { ActionApprovalRule, Actor } from "@rakazo/contracts";
import { ROLE_SEND_RULE } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

type Scope = Pick<Actor, "spaceId" | "userId">;

/**
 * The recruiter's standing approval rules in this Space, as Settings lists them and as their
 * agents read them. A role's standing send rule (`role_send`, chosen on a send card) carries its
 * role's title, read in one query.
 */
export async function listApprovalRules(
  prisma: Pick<PrismaClient, "actionApprovalRule" | "thread">,
  actor: Scope,
  input: { offset?: number } = {},
): Promise<ActionApprovalRule[]> {
  const rows = await prisma.actionApprovalRule.findMany({
    take: 200,
    skip: input.offset ?? 0,
    where: { spaceId: actor.spaceId, createdByUserId: actor.userId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const threadOf = (matchValue: string) => matchValue.split(":")[0]!;
  const roleRows = rows.filter((row) => row.matchKind === ROLE_SEND_RULE);
  const roles = roleRows.length
    ? await prisma.thread.findMany({
        where: { id: { in: roleRows.map((row) => threadOf(row.matchValue)) }, spaceId: actor.spaceId },
        select: { id: true, activeRecruitingRole: { select: { title: true } } },
      })
    : [];
  const titles = new Map(roles.map((role) => [role.id, role.activeRecruitingRole?.title ?? null]));
  return rows.map((row) => ({
    id: row.id,
    effect: row.effect as ActionApprovalRule["effect"],
    matchKind: row.matchKind as ActionApprovalRule["matchKind"],
    matchValue: row.matchValue,
    ...(row.matchKind === ROLE_SEND_RULE ? { roleTitle: titles.get(threadOf(row.matchValue)) ?? null } : {}),
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function setApprovalRule(
  prisma: Pick<PrismaClient, "actionApprovalRule">,
  actor: Scope,
  input: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue">,
) {
  const key = {
    spaceId: actor.spaceId,
    createdByUserId: actor.userId,
    effect: input.effect,
    matchKind: input.matchKind,
    matchValue: input.matchValue,
  };
  return prisma.actionApprovalRule.upsert({
    where: { spaceId_createdByUserId_effect_matchKind_matchValue: key },
    create: key,
    update: {},
  });
}

/**
 * Remove one of the recruiter's own rules; true when it existed. `effect` limits which kind may
 * go: an agent removes only "always_allow" rules, so a removal only ever asks more, never lifts a
 * block.
 */
export async function removeApprovalRule(
  prisma: Pick<PrismaClient, "actionApprovalRule">,
  actor: Scope,
  id: string,
  effect?: ActionApprovalRule["effect"],
): Promise<boolean> {
  const removed = await prisma.actionApprovalRule.deleteMany({
    where: { id, spaceId: actor.spaceId, createdByUserId: actor.userId, ...(effect ? { effect } : {}) },
  });
  return removed.count > 0;
}
