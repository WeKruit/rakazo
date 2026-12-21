import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createGroupInTransaction } from "../conversations/groups.js";
import { openRecruitingRoleInTransaction } from "./recruiting.js";
import { recruitingGlobalGroupId } from "./recruiting-bootstrap.js";
import { IsolationError } from "@rakazo/db";

/** A role opened with the New role button is untitled until its agent names it from the job. */
export const NEW_ROLE_TITLE = "New role";

/**
 * The New role button: a new, empty role conversation of its own, the way a CRM role opens one
 * (recruiting.ts, createGroupInTransaction + openRecruitingRoleInTransaction), with the account's
 * recruiting team (Kruit's members, as delegate_work new_role uses). The recruiter's first message
 * in it is the job; Kruit sees the role among the account's roles. Users 12-19/12-20: New role
 * opens a new conversation, it does not go through Kruit's chat. The client picks the id, so the
 * conversation opens at once and a retry gets the same one.
 */
export async function openNewRecruitingRole(
  prisma: Pick<PrismaClient, "$transaction">,
  actor: Actor,
  input: { groupId: string },
) {
  return prisma.$transaction(async (tx) => {
    const team = await tx.chatGroupMember.findMany({
      where: {
        groupId: recruitingGlobalGroupId(actor),
        group: { spaceId: actor.spaceId, userId: actor.userId },
      },
      select: { botId: true },
      orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
    });
    if (!team.length) throw new IsolationError("This account has no recruiting team yet.");
    const group = await createGroupInTransaction(tx, actor, {
      id: input.groupId,
      name: NEW_ROLE_TITLE,
      botIds: team.map((member) => member.botId),
    });
    if (!group.thread) throw new IsolationError();
    if (!group.thread.activeRecruitingRoleId)
      await openRecruitingRoleInTransaction(tx, actor, {
        threadId: group.thread.id,
        title: NEW_ROLE_TITLE,
      });
    return { groupId: group.id };
  });
}
