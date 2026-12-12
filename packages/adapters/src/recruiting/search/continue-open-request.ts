import type { Actor } from "@rakazo/contracts";
import { verifiedRequestCount } from "@rakazo/contracts";
import { continueRoleDiscovery, roleRequestProgress } from "@rakazo/db";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/**
 * As the role's turn ends, an authorized find-N request that is short, not stopped, not limited
 * and has no search running gets the same continuation notice a collected search gives (P6: "find
 * N" keeps going until it is met). Round BA mandarin 12-11: the search's completion woke the role
 * with remaining 9 and nothing running; it posted the last batch, said it would wait for people it
 * misread as being verified, and no later event woke it, so the request stopped at 31 of 40. The
 * notice is keyed by the request's count and the role's saved people, so it goes out again after a
 * search saved people who do not count (round BM 12-12: a must-confirm requirement left each
 * search's people unconfirmed and the count unchanged), and never twice for a search that saved
 * nobody, so it cannot loop.
 */
export async function continueOpenRequest(
  prisma: PrismaClient,
  scope: Pick<Actor, "userId" | "spaceId"> & { threadId: string; botId: string },
) {
  try {
    const thread = await prisma.thread.findFirst({
      where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
      select: { activeRecruitingRoleId: true },
    });
    const roleId = thread?.activeRecruitingRoleId;
    if (!roleId) return;
    const progress = await roleRequestProgress(prisma, { ...scope, roleId });
    if (!progress.requestId || !progress.remaining) return;
    const saved = await prisma.recruitingCandidate.count({ where: { roleId } });
    const sessionId = await prisma.$transaction((tx) =>
      continueRoleDiscovery(
        tx,
        { ...scope, roleId },
        `turn-ended:${verifiedRequestCount(progress)}:${saved}`,
        progress.requestId!,
        false,
        // Saved verified people not yet shown also leave the request open: the notice goes out even
        // when they cover the shortage, since only the role posts them before the target is met
        // (they were the re-sent completion notice's case, which the user dropped on 12-11 14:56).
        Number.NEGATIVE_INFINITY,
      ),
    );
    if (sessionId) getLogger().info("recruiting.request.continued_at_turn_end", { roleId, remaining: progress.remaining });
    return sessionId;
  } catch (error) {
    getLogger().warn("recruiting.request.continue_skipped", { threadId: scope.threadId, error: String(error) });
  }
}
