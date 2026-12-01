import type { Prisma, PrismaClient } from "./client.js";
import { IsolationError } from "./scope.js";

/** The actual conversation determines personal publication. Role agents can share one bot. */
export async function readSkillConversation(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  threadId: string,
) {
  const thread = await prisma.thread.findFirst({
    where: { id: threadId, spaceId: owner.spaceId, userId: owner.userId },
    select: {
      groupId: true,
      bot: { select: { name: true, spawnKey: true } },
      activeRecruitingRole: { select: { id: true, userId: true, spaceId: true, archivedAt: true } },
    },
  });
  if (!thread) throw new IsolationError();
  const role = thread.activeRecruitingRole;
  const accountWide = Boolean(thread.groupId?.startsWith("recruiting-global-"));
  const roleId =
    !accountWide &&
    role &&
    !role.archivedAt &&
    role.userId === owner.userId &&
    role.spaceId === owner.spaceId
      ? role.id
      : null;
  const publication: Prisma.AgentSkillWhereInput = roleId
    ? {
        enabled: true,
        OR: [{ roleIds: { isEmpty: true } }, { roleIds: { has: roleId } }],
      }
    : { enabled: true, roleIds: { isEmpty: true } };
  return { groupId: thread.groupId, bot: thread.bot, roleId, accountWide, publication };
}
