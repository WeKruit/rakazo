import type { Actor } from "@rakazo/contracts";
import { openRequestFacts } from "@rakazo/domain/search";
import { originalRecruiterMessageId, type PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/**
 * As the role's turn ends, the facts of this turn's authorized find-N request if short, not stopped,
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
  source: {
    messageId?: string | null;
    originalRequestId?: string | null;
    recruitingRequestId?: string;
  } | undefined,
) {
  const ids = [source?.messageId, source?.originalRequestId].filter((id): id is string => !!id);
  const notice = source?.recruitingRequestId;
  if (!notice && !ids.length) return null;
  try {
    const { spaceId, userId, threadId, botId } = scope;
    const thread = await prisma.thread.findFirst({
      where: { id: threadId, spaceId, userId },
      select: {
        activeRecruitingRoleId: true,
        activeRecruitingRole: { select: {
          searchRequests: { orderBy: { sourceSeq: "desc" }, take: 1, select: { sourceMessageId: true } },
        } },
        messages: {
          where: { id: { in: ids }, role: "user", botId: null, externalTranscriptFor: null },
          select: { id: true, clientNonce: true },
        },
      },
    });
    const roleId = thread?.activeRecruitingRoleId;
    const requestId = thread?.activeRecruitingRole?.searchRequests[0]?.sourceMessageId;
    if (!roleId || !requestId) return null;
    if (notice) {
      if (notice !== requestId) return null;
    } else if (!thread.messages.some(m => (originalRecruiterMessageId(m.clientNonce) ?? m.id) === requestId)) {
      // Resume retains the original request id. Only its completed operation binds a newer turn.
      if (!thread.messages.length) return null;
      const resumed = await prisma.externalEffect.findFirst({
        where: {
          spaceId, kind: "recruiting_research", status: "completed",
          run: { spaceId, userId, threadId, botId, sourceMessageId: { in: thread.messages.map(m => m.id) } },
          request: { path: ["operation"], equals: "resume_search" },
          result: { path: ["requestId"], equals: requestId },
        },
        select: { id: true },
      });
      if (!resumed) return null;
    }
    // Saved verified people not yet shown also leave the request open: only the role posts them
    // before the target is met.
    const open = await prisma.$transaction((tx) =>
      openRequestFacts(tx, { ...scope, roleId }, requestId, false, Number.NEGATIVE_INFINITY, true),
    );
    return open?.text ?? null;
  } catch (error) {
    getLogger().warn("recruiting.request.open_at_stop_skipped", { threadId: scope.threadId, error: String(error) });
    return null;
  }
}
