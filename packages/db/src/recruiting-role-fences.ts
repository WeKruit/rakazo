import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { IsolationError } from "./scope.js";

/** A read's claim that a conversation still has this live role when the read is returned. */
export type RoleFence = {
  threadId: string;
  roleId: string;
  /** The role revision the read used, when it depends on one. */
  revision?: number;
  /** The CRM binding the read used, when it depends on one. */
  crmBindingEffectId?: string | null;
};

function holds(
  thread: {
    activeRecruitingRole: {
      id: string;
      revision: number;
      crmBindingEffectId: string | null;
      archivedAt: Date | null;
    } | null;
  },
  fence: RoleFence,
) {
  const role = thread.activeRecruitingRole;
  return (
    !!role &&
    role.id === fence.roleId &&
    role.archivedAt === null &&
    (fence.revision === undefined || role.revision === fence.revision) &&
    (fence.crmBindingEffectId === undefined || role.crmBindingEffectId === fence.crmBindingEffectId)
  );
}

const roleSelect = {
  id: true,
  activeRecruitingRole: {
    select: { id: true, revision: true, crmBindingEffectId: true, archivedAt: true },
  },
} as const;

/**
 * The end-of-read fence: refuses a read whose conversation changed role (or revision, or CRM
 * binding) while it was read. Given `deferred` (an account read over many roles), the check is
 * kept for one read of every role's conversation when the whole account read ends
 * (failedRoleFences), so a page of N roles costs one fence instead of several per role.
 */
export async function fenceThreadRole(
  prisma: Pick<PrismaClient, "thread">,
  actor: Pick<Actor, "userId" | "spaceId">,
  fence: RoleFence,
  deferred?: RoleFence[],
) {
  if (deferred) {
    deferred.push(fence);
    return;
  }
  const current = await prisma.thread.findFirst({
    where: {
      id: fence.threadId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      activeRecruitingRoleId: fence.roleId,
      activeRecruitingRole: {
        archivedAt: null,
        ...(fence.revision === undefined ? {} : { revision: fence.revision }),
        ...(fence.crmBindingEffectId === undefined
          ? {}
          : { crmBindingEffectId: fence.crmBindingEffectId }),
      },
    },
    select: { id: true },
  });
  if (!current) throw new IsolationError();
}

/** Checks every deferred fence in one read; returns the conversations whose fence failed. */
export async function failedRoleFences(
  prisma: Pick<PrismaClient, "thread">,
  actor: Pick<Actor, "userId" | "spaceId">,
  fences: readonly RoleFence[],
): Promise<Set<string>> {
  const failed = new Set<string>();
  if (fences.length === 0) return failed;
  const threads = await prisma.thread.findMany({
    where: {
      id: { in: [...new Set(fences.map((fence) => fence.threadId))] },
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
    select: roleSelect,
  });
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  for (const fence of fences) {
    const thread = byId.get(fence.threadId);
    if (!thread || !holds(thread, fence)) failed.add(fence.threadId);
  }
  return failed;
}
