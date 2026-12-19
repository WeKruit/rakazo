import type {
  ArtifactStore,
  BackgroundJobPayloads,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { recruitingCheckinStartJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { projectRecruitingInboxMessages } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { conversationBots } from "./recruiting-checkin.js";
import type { RecruitingThreadTarget } from "./recruiting-reads.js";
import { getRecruitingCorrespondence } from "./recruiting-reads.js";

/**
 * Saves one sent email the mail service announced (its `email_sent` notice) to its role's mail.
 * The notice carries the email itself, and that copy is stored through the same role read, so a
 * slow or unreachable mail service never keeps a sent email off the Emails page. A notice without
 * that copy reads the one email by id, the service's per-email read, instead of listing the
 * campaign: the list read has a small per-minute limit for the whole workspace.
 * https://developer.instantly.ai/guides/webhook-events
 * https://developer.instantly.ai/api-reference/email/get-email
 */
export async function storeSentRecruitingEmail(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    connector?: Pick<ConnectorProvider, "execute">;
    artifacts?: ArtifactStore;
  },
  payload: BackgroundJobPayloads["recruiting_inbox.sent"],
): Promise<void> {
  const skipped = (reason: string) =>
    getLogger().info("recruiting.sent_mail.skipped", { threadId: payload.threadId, reason });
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
  if (!thread) return skipped("no conversation");
  const role = thread.activeRecruitingRole;
  // A conversation's own one-off campaign has no role mail: its check-in reads it as before.
  if (!role)
    return void (await deps.jobs.enqueue(recruitingCheckinStartJob({ threadId: thread.id })));
  if (role.archivedAt || role.userId !== thread.userId) return skipped("no role");
  const members = await conversationBots(deps.prisma, thread);
  if (!members) return skipped("no reader");
  const target: RecruitingThreadTarget = thread.groupId
    ? { kind: "group", groupId: thread.groupId, threadId: thread.id, memberBotIds: members.ids }
    : { kind: "bot", botId: members.speaker, threadId: thread.id };
  const actor = {
    spaceId: thread.spaceId,
    userId: thread.userId,
    email: "",
    isDeploymentOwner: false,
  };
  const read = await getRecruitingCorrespondence(
    deps.prisma,
    actor,
    target,
    "inbox",
    undefined,
    undefined,
    {
      sentEmail: {
        campaignId: payload.campaignId,
        providerMessageId: payload.emailId,
        ...(payload.email ? { notice: payload.email } : {}),
      },
    },
    {
      connectors: deps.connector,
      jobs: deps.jobs,
      artifacts: deps.artifacts,
      signal: AbortSignal.timeout(60_000),
      reauthorize: async () => target,
    },
  );
  // A read the service did not answer is retried with the job queue's own backoff.
  if (read.status === "failed" || read.connections.some((connection) => connection.checkIssue))
    throw new Error("Sent email read failed");
  if (read.roleId !== role.id) throw new Error("The mail read belongs to another role.");
  // Stored the way the reply check-in stores the mail it reads.
  const sent = read.emails.filter((email) => email.direction === "sent");
  if (sent.length)
    await projectRecruitingInboxMessages(deps.prisma, actor, {
      roleId: role.id,
      emails: sent,
      observedAt: new Date(read.checkedAt ?? Date.now()),
    });
  else skipped("not found");
}
