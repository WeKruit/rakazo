import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { recruitingWorkspaceInTransaction, roleSnapshotOf } from "./recruiting.js";
import { IsolationError } from "./scope.js";

type Actor = Parameters<typeof recruitingWorkspaceInTransaction>[1];
type Workspace = NonNullable<Awaited<ReturnType<typeof recruitingWorkspaceInTransaction>>>;

/**
 * getRecruitingWorkspace for many role conversations in one transaction and a fixed number of
 * statements, instead of one transaction and about ten statements per role (the N+1 an account
 * page paid per role, as Rails' `includes` or a dataloader avoids). Each conversation gets the
 * same answer the one-conversation read gives: its workspace, null when it has no role, or the
 * error that read would throw. A role with a CRM link or whose conversation is not the role's own
 * takes the one-conversation path inside the same transaction, since those checks reach further.
 */
export async function getRecruitingWorkspaces(
  prisma: PrismaClient,
  actor: Actor,
  threadIds: readonly string[],
): Promise<Map<string, Workspace | null | Error>> {
  const ids = [...new Set(threadIds)];
  const answers = new Map<string, Workspace | null | Error>();
  if (!ids.length) return answers;
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  await prisma.$transaction(
    async (tx) => {
      const threads = await tx.thread.findMany({
        where: { id: { in: ids }, ...owner },
        select: {
          id: true,
          botId: true,
          groupId: true,
          externalConversationId: true,
          activeRecruitingRoleId: true,
        },
      });
      const ofKind = (key: "botId" | "groupId" | "externalConversationId") => [
        ...new Set(threads.flatMap((thread) => (thread[key] ? [thread[key]] : []))),
      ];
      const botIds = ofKind("botId");
      const groupIds = ofKind("groupId");
      const conversationIds = ofKind("externalConversationId");
      const roleIds = [
        ...new Set(threads.flatMap((t) => (t.activeRecruitingRoleId ? [t.activeRecruitingRoleId] : []))),
      ];
      const [bots, groups, conversations, roles, attachments] = await Promise.all([
        botIds.length
          ? tx.bot.findMany({ where: { id: { in: botIds }, ...owner }, select: { id: true } })
          : [],
        groupIds.length
          ? tx.chatGroup.findMany({ where: { id: { in: groupIds }, ...owner }, select: { id: true } })
          : [],
        conversationIds.length
          ? tx.externalConversation.findMany({
              where: { id: { in: conversationIds }, ...owner, bot: owner },
              select: { id: true },
            })
          : [],
        roleIds.length ? tx.recruitingRole.findMany({ where: { id: { in: roleIds }, ...owner } }) : [],
        roleIds.length
          ? tx.recruitingCrmWorkspaceAttachment.findMany({
              where: { roleId: { in: roleIds } },
              select: { roleId: true },
            })
          : [],
      ]);
      const owned = new Set([...bots, ...groups, ...conversations].map((row) => row.id));
      const roleById = new Map(roles.map((role) => [role.id, role]));
      const attached = new Set(attachments.map((row) => row.roleId));
      const revisions = roles.length
        ? await tx.recruitingRoleRevision.findMany({
            where: { id: { in: roles.map((role) => role.currentRevisionId) } },
          })
        : [];
      const revisionById = new Map(revisions.map((row) => [row.id, row]));
      const threadById = new Map(threads.map((thread) => [thread.id, thread]));
      for (const id of ids) {
        const thread = threadById.get(id);
        const ownerId = thread?.botId ?? thread?.groupId ?? thread?.externalConversationId;
        if (!thread || !ownerId || !owned.has(ownerId)) {
          answers.set(id, new IsolationError());
          continue;
        }
        if (!thread.activeRecruitingRoleId) {
          answers.set(id, null);
          continue;
        }
        const role = roleById.get(thread.activeRecruitingRoleId);
        if (!role) {
          answers.set(id, new IsolationError());
          continue;
        }
        try {
          if (role.sourceThreadId !== thread.id || role.crmBindingEffectId || attached.has(role.id)) {
            answers.set(id, await recruitingWorkspaceInTransaction(tx, actor, id));
            continue;
          }
          // The same row the one-conversation read selects by id, role and revision.
          const row = revisionById.get(role.currentRevisionId);
          const current = row?.roleId === role.id && row.revision === role.revision ? row : null;
          const snapshot = roleSnapshotOf(role, current);
          answers.set(id, { ...snapshot, crmTarget: null });
        } catch (error) {
          // A refused statement aborts the transaction, so no later conversation could be read in it.
          if (error instanceof Prisma.PrismaClientKnownRequestError) throw error;
          answers.set(id, error instanceof Error ? error : new Error(String(error)));
        }
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return answers;
}
