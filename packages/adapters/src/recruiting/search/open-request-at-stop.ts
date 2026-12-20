import type { Actor } from "@rakazo/contracts";
import { openRequestFacts } from "@rakazo/domain/search";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/**
 * As the role's turn ends, the facts of an authorized find-N request that is short, not stopped,
 * not limited and has no search running, or null. The role's Stop hook returns them as its block
 * reason, so the same turn keeps going (P6: "find N" keeps going until it is met), as a Claude Code
 * Stop hook does with `decision: "block"` (agent-sdk/hooks). Round BA mandarin 12-11: a role
 * ended its turn with 9 still owed and nothing running, and nothing woke it again. The SDK blocks a
 * stop once per turn (`stop_hook_active`), so this cannot loop. It replaces the separate wake that
 * was submitted after the turn ended.
 */
export async function openRequestAtStop(
  prisma: PrismaClient,
  scope: Pick<Actor, "userId" | "spaceId"> & { threadId: string; botId: string },
) {
  try {
    const thread = await prisma.thread.findFirst({
      where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
      select: { activeRecruitingRoleId: true },
    });
    const roleId = thread?.activeRecruitingRoleId;
    if (!roleId) return null;
    // Saved verified people not yet shown also leave the request open: only the role posts them
    // before the target is met.
    const open = await prisma.$transaction((tx) =>
      openRequestFacts(tx, { ...scope, roleId }, undefined, false, Number.NEGATIVE_INFINITY, true),
    );
    return open?.text ?? null;
  } catch (error) {
    getLogger().warn("recruiting.request.open_at_stop_skipped", { threadId: scope.threadId, error: String(error) });
    return null;
  }
}
