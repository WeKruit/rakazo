import type { ConnectorProvider, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { saveRoleInterviews } from "@rakazo/domain/interviews";
import { getLogger } from "@rakazo/logging";
import { conversationBots } from "../../recruiting-checkin.js";
import type { RecruitingThreadTarget } from "../../recruiting-reads.js";
import { getRecruitingCorrespondence } from "../../recruiting-reads.js";

/**
 * Reads a role's interviews again after a calendar write from its conversation and saves them, the
 * read the Interview page saves in the background (its page size, no plans, so the saved plans
 * stay). The day-before, hour-before and ended-interview sweeps read only saved interviews, which
 * otherwise followed a booking, move or cancellation only once someone opened a page.
 */
export async function refreshRoleInterviews(
  deps: { prisma: PrismaClient; jobs: JobPublisher; connector?: Pick<ConnectorProvider, "execute"> },
  payload: { threadId: string },
): Promise<void> {
  const skipped = (reason: string) =>
    getLogger().info("recruiting.interviews_refresh.skipped", { threadId: payload.threadId, reason });
  if (!deps.connector) return skipped("no connector");
  const thread = await deps.prisma.thread.findUnique({
    where: { id: payload.threadId },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      botId: true,
      groupId: true,
      activeRecruitingRole: { select: { id: true, userId: true, archivedAt: true } },
    },
  });
  const role = thread?.activeRecruitingRole;
  if (!thread || !role || role.archivedAt || role.userId !== thread.userId)
    return skipped("no role");
  const members = await conversationBots(deps.prisma, thread);
  if (!members) return skipped("no reader");
  const target: RecruitingThreadTarget = thread.groupId
    ? { kind: "group", groupId: thread.groupId, threadId: thread.id, memberBotIds: members.ids }
    : { kind: "bot", botId: members.speaker, threadId: thread.id };
  const actor = { spaceId: thread.spaceId, userId: thread.userId, email: "", isDeploymentOwner: false };
  const read = await getRecruitingCorrespondence(
    deps.prisma,
    actor,
    target,
    "interview",
    undefined,
    undefined,
    { limit: 200 },
    {
      connectors: deps.connector,
      jobs: deps.jobs,
      signal: AbortSignal.timeout(60_000),
      reauthorize: async () => target,
    },
  );
  // A calendar the read could not reach keeps the saved interviews; the queue's backoff retries.
  if (read.status === "failed" || read.connections.some((connection) => connection.checkIssue))
    throw new Error("Interview read failed");
  if (read.roleId !== role.id) throw new Error("The interview read belongs to another role.");
  await saveRoleInterviews(deps.prisma, actor, {
    roleId: role.id,
    threadId: thread.id,
    correspondence: read,
    scheduling: undefined,
  });
}
