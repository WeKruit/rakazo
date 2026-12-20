import type {
  ArtifactStore,
  BackgroundJobPayloads,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { recruitingCheckinStartJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { campaignSendReceipt, projectRecruitingInboxMessages } from "@rakazo/domain/mail"
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import type { RunTrigger } from "@rakazo/contracts";
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { conversationBots, SENT_MAIL_WAKE_PREFIX } from "./recruiting-checkin.js";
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
    events?: Pick<ThreadEvents, "wakeSessions">;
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
  if (!sent.length) return skipped("not found");
  await projectRecruitingInboxMessages(deps.prisma, actor, {
    roleId: role.id,
    emails: sent,
    observedAt: new Date(read.checkedAt ?? Date.now()),
  });
  await wakeOnFirstApprovedSend(deps, thread, role.id, members.speaker, payload);
}

/**
 * The recruiter approves a send and the mail service sends it later (its sending hours and each
 * mailbox's daily limit), so the role told them it was queued. When the first email of the
 * latest approved send leaves, the role's conversation gets that fact once, as a follow-up input
 * (the same session input a reply check-in uses), and the agent decides what to tell them
 * (stage 12-20: the emails left nine minutes after approval and nobody said so).
 * https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode
 */
async function wakeOnFirstApprovedSend(
  deps: { prisma: PrismaClient; events?: Pick<ThreadEvents, "wakeSessions"> },
  thread: { id: string; spaceId: string; userId: string },
  roleId: string,
  botId: string,
  payload: BackgroundJobPayloads["recruiting_inbox.sent"],
): Promise<void> {
  const approved = await deps.prisma.externalEffect.findFirst({
    where: {
      spaceId: thread.spaceId,
      status: "completed",
      kind: { endsWith: "activate_campaign" },
      run: { threadId: thread.id, userId: thread.userId },
    },
    orderBy: { updatedAt: "desc" },
    select: { id: true, updatedAt: true, result: true },
  });
  const receipt = approved && campaignSendReceipt(approved.result);
  if (!approved || !receipt || receipt.campaignId !== payload.campaignId) return;
  const to = payload.email?.to?.trim().toLowerCase();
  if (to && receipt.recipients.length && !receipt.recipients.some((r) => r.toLowerCase() === to))
    return;
  const sentAt = payload.email?.sentAt ?? new Date().toISOString();
  const recipients = [...new Set(receipt.recipients.map((r) => r.trim().toLowerCase()))];
  const target = { spaceId: thread.spaceId, userId: thread.userId, threadId: thread.id, botId };
  const wakes = [
    {
      key: `${SENT_MAIL_WAKE_PREFIX}${approved.id}`,
      text: [
        `The mail service sent the first email of the send the recruiter approved at ${approved.updatedAt.toISOString()}:`,
        `to ${payload.email?.to ?? "one of its recipients"}${payload.email?.subject ? `, subject "${payload.email.subject}"` : ""}, at ${sentAt}.`,
        `That send has ${recipients.length} recipient(s); the role's sending records show which have left.`,
      ].join(" "),
    },
  ];
  // The last first email of the same approval leaving is its own fact, also given once (stage
  // 12-20: the role said it would say when every email had gone and nothing told it they had).
  if (recipients.length > 1) {
    const sent = await sentRecipientsSince(deps.prisma, thread, roleId, recipients, approved.updatedAt);
    if (sent === recipients.length)
      wakes.push({
        key: `${SENT_MAIL_WAKE_PREFIX}${approved.id}:all`,
        text: `Every recipient of the send the recruiter approved at ${approved.updatedAt.toISOString()} has now been sent an email: ${recipients.length} of ${recipients.length}, the last at ${sentAt}.`,
      });
  }
  const sessions: string[] = [];
  for (const wake of wakes) {
    const submitted = await deps.prisma.$transaction((tx) =>
      submitConversationWakeOnce(tx, target, {
        kind: "followUp",
        trigger: "recruiting_checkin" satisfies RunTrigger,
        payload: { text: wake.text, internal: true, wakeKey: wake.key },
      }),
    );
    if (submitted) sessions.push(submitted.sessionId);
  }
  if (sessions.length) await deps.events?.wakeSessions([...new Set(sessions)]);
}

/** How many of these addresses the role's stored sent mail reached at or after `since`. */
async function sentRecipientsSince(
  prisma: PrismaClient,
  thread: { spaceId: string; userId: string },
  roleId: string,
  recipients: string[],
  since: Date,
): Promise<number> {
  const rows = await prisma.$queryRaw<{ reached: number }[]>`
    SELECT count(DISTINCT a)::int AS reached
    FROM recruiting_inbox_messages m, unnest(m.addresses) a
    WHERE m.user_id = ${thread.userId} AND m.space_id = ${thread.spaceId} AND m.role_id = ${roleId}
      AND m.direction = 'sent' AND m.message_at >= ${since} AND a = ANY(${recipients}::text[])`;
  return rows[0]?.reached ?? 0;
}
