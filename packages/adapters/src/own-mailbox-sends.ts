import type { AdapterContext } from "@rakazo/adapter-kit";
import { GMAIL_SEND_TOOLS } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { earlierConfirmedSends, Prisma, projectRecruitingInboxMessages } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { outreachStopRefusal, outreachStops } from "./outreach-stops.js";

/**
 * One-off emails from the recruiter's own mailbox get the same checks as a campaign send, from
 * records: nobody stopped, on hold or passed, and no second first email to someone this account
 * already emailed for this role unless the recruiter asks. Each send leaves its record keyed by the mailbox's own
 * message and thread ids, which role pages and the reply wake read.
 */

const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The run's conversation and its role, for this user's run only. */
async function runConversation(
  prisma: Pick<PrismaClient, "run">,
  context: Pick<AdapterContext, "runId" | "spaceId" | "userId">,
) {
  if (!context.runId) return null;
  const run = await prisma.run.findFirst({
    where: { id: context.runId, spaceId: context.spaceId, userId: context.userId },
    select: { thread: { select: { id: true, activeRecruitingRoleId: true } } },
  });
  return run?.thread ?? null;
}

async function runRoleId(
  prisma: Pick<PrismaClient, "run">,
  context: Pick<AdapterContext, "runId" | "spaceId" | "userId">,
) {
  return (await runConversation(prisma, context))?.activeRecruitingRoleId ?? null;
}

/** A proved send for another opening cannot consume this opening's first introduction.
 * Older sends without a frozen revision use the originating role conversation. Unassigned
 * sends retain their existing duplicate protection because their opening is unknown. */
function sendingRunScope(userId: string, roleId: string | null): Prisma.RunWhereInput {
  if (!roleId) return { userId };
  return {
    userId,
    OR: [
      { initialRecruitingRoleRevision: { roleId } },
      {
        initialRecruitingRoleRevisionId: null,
        thread: { sourcedRecruitingRoles: { some: { id: roleId } } },
      },
      { initialRecruitingRoleRevisionId: null, thread: { sourcedRecruitingRoles: { none: {} } } },
    ],
  };
}

/** The record an own-mailbox send leaves on its effect, or undefined for a failed or other one. */
export function ownMailboxSendRecord(result: unknown) {
  const content = object(object(result)?.structuredContent);
  const record = object(content?.result) ?? content;
  return record?.sent === true && typeof record.to === "string"
    ? {
        to: record.to.toLowerCase(),
        messageId: typeof record.messageId === "string" ? record.messageId : null,
        threadId: typeof record.threadId === "string" ? record.threadId : null,
      }
    : undefined;
}

/** The address an own-mailbox send was asked to reach, from its effect's request. */
const requestedTo = (request: unknown) => {
  const to = object(request)?.to;
  return Array.isArray(to) && typeof to[0] === "string" ? to[0].trim().toLowerCase() : undefined;
};

/**
 * This account's latest own-mailbox send to this address: sent, or with an unknown outcome
 * (the request was sent to Gmail and no confirmation came back), which is never taken as not sent.
 */
async function earlierOwnMailboxSend(
  prisma: Pick<PrismaClient, "externalEffect">,
  context: Pick<AdapterContext, "spaceId" | "userId">,
  to: string,
  roleId: string | null,
) {
  const rows = await prisma.externalEffect.findMany({
    where: {
      spaceId: context.spaceId,
      run: sendingRunScope(context.userId, roleId),
      status: { in: ["completed", "uncertain"] },
      kind: { endsWith: "__send_message" },
    },
    orderBy: { updatedAt: "desc" },
    take: 500,
    select: { status: true, request: true, result: true, updatedAt: true },
  });
  const sent = rows.find((row) =>
    row.status === "uncertain"
      ? requestedTo(row.request) === to
      : ownMailboxSendRecord(row.result)?.to === to,
  );
  return sent && { at: sent.updatedAt.toISOString(), unknown: sent.status === "uncertain" };
}

/**
 * Settles this account's earlier own-mailbox sends to this address whose outcome is unknown, from
 * the mailbox's own Sent folder, before another email goes to them. Stripe's idempotency rules
 * (docs.stripe.com/api/idempotent_requests): an unknown result is resolved from the provider's
 * state, never by sending blind. Found there: that send becomes sent and this one stops, returning
 * why. Not there: it becomes failed (it never went out) and this one goes ahead.
 */
export async function settleUnknownOwnMailboxSends(
  prisma: Pick<PrismaClient, "externalEffect" | "run">,
  context: Pick<AdapterContext, "spaceId" | "userId" | "runId">,
  to: string,
  sentSince: (to: string, after: Date) => Promise<{ id: string; threadId?: unknown } | undefined>,
): Promise<string | undefined> {
  const address = to.trim().toLowerCase();
  const rows = await prisma.externalEffect.findMany({
    where: {
      spaceId: context.spaceId,
      run: sendingRunScope(context.userId, await runRoleId(prisma, context)),
      status: "uncertain",
      kind: { endsWith: "__send_message" },
    },
    orderBy: { createdAt: "asc" },
    take: 50,
    select: { id: true, status: true, request: true, createdAt: true },
  });
  for (const row of rows) {
    if (requestedTo(row.request) !== address) continue;
    // A minute before the attempt, so a clock gap between us and the mailbox never hides it.
    const found = await sentSince(address, new Date(row.createdAt.getTime() - 60_000));
    await prisma.externalEffect.updateMany({
      where: { id: row.id, spaceId: context.spaceId, status: "uncertain" },
      data: found
        ? {
            status: "completed",
            result: {
              structuredContent: {
                sent: true,
                to: address,
                messageId: found.id,
                threadId: typeof found.threadId === "string" ? found.threadId : null,
              },
            },
          }
        : { status: "failed" },
    });
    if (found)
      return `Nothing was sent: the earlier email to ${address} (${row.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC) went out; it is in the mailbox's Sent folder.`;
  }
  return undefined;
}

/** Emails a day from a recruiter's own mailbox: more than a person sends by hand gets it flagged. */
export const OWN_MAILBOX_DAILY_SENDS = 50;

/** The daily limit's refusal once this recruiter's own mailbox sent that many in 24 hours. */
export async function ownMailboxDailyLimitRefusal(
  prisma: Pick<PrismaClient, "externalEffect">,
  context: Pick<AdapterContext, "spaceId" | "userId">,
): Promise<string | undefined> {
  const sent = await prisma.externalEffect.count({
    where: {
      spaceId: context.spaceId,
      run: { userId: context.userId },
      updatedAt: { gte: new Date(Date.now() - 24 * 60 * 60_000) },
      OR: GMAIL_SEND_TOOLS.map((tool) => ({ kind: { endsWith: `__${tool}` } })),
      // A batch approval contains emails[] but never delivers a message itself.
      request: { path: ["emails"], equals: Prisma.DbNull },
      status: { in: ["executing", "completed", "uncertain"] },
    },
  });
  return sent >= OWN_MAILBOX_DAILY_SENDS
    ? `This account already sent ${OWN_MAILBOX_DAILY_SENDS} emails from the recruiter's own mailbox in the last 24 hours, the daily limit that protects it from being flagged as spam; the rest can go out after 24 hours.`
    : undefined;
}

/** Claim one recipient's delivery slot across this recruiter's roles and workers. */
export async function beginOwnMailboxDelivery(
  prisma: PrismaClient,
  owner: Pick<AdapterContext, "spaceId" | "userId">,
  effectId: string,
  from: "approved" | "intended",
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const key = JSON.stringify(["gmail-daily", owner.spaceId, owner.userId]);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const where = {
      id: effectId,
      spaceId: owner.spaceId,
      run: { userId: owner.userId },
      status: from,
    };
    if (!(await tx.externalEffect.findFirst({ where, select: { id: true } }))) return false;
    const refusal = await ownMailboxDailyLimitRefusal(tx, owner);
    if (refusal) {
      await tx.externalEffect.updateMany({
        where,
        data: { status: "failed", result: { error: refusal } },
      });
      return false;
    }
    const claim = await tx.externalEffect.updateMany({ where, data: { status: "executing" } });
    return claim.count === 1;
  });
}

/**
 * Why this own-mailbox email must not go out, or undefined. Checked before its card and again
 * when its approved call replays, by the tool checks. A reply in an earlier thread (replyThreadId) is a follow-up, not a repeat; none goes out while the email before it has an unknown outcome.
 */
export async function ownMailboxSendRefusal(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "runId" | "spaceId" | "userId">,
  input: { to: string; replyThreadId?: string | undefined; resend?: boolean | undefined },
): Promise<string | undefined> {
  const to = input.to.trim().toLowerCase();
  const roleId = await runRoleId(prisma, context);
  const stops = await outreachStops(prisma, context, roleId, [to]);
  if (stops.size) return outreachStopRefusal(stops);
  if (input.resend) return undefined;
  const fromMailbox = await earlierOwnMailboxSend(prisma, context, to, roleId);
  // A follow-up waits too while the email before it may or may not have gone out.
  if (fromMailbox?.unknown)
    return `Nothing was sent and no card was shown: the earlier email to ${to} (${fromMailbox.at.slice(0, 16).replace("T", " ")} UTC) has an unknown outcome: the request was sent to Gmail and no confirmation came back.`;
  if (input.replyThreadId) return undefined;
  const fromCampaign = (
    await earlierConfirmedSends(prisma, context.spaceId, "", [to], {
      userId: context.userId,
      roleId,
    })
  ).get(to);
  const at = [fromCampaign, fromMailbox?.at].filter(Boolean).sort().at(-1);
  if (!at) return undefined;
  return `Nothing was sent and no card was shown: ${roleId ? "this role" : "this account"} already emailed ${to} (${at.slice(0, 16).replace("T", " ")} UTC, confirmed by the recruiter).`;
}

/**
 * Puts a sent own-mailbox email on the role's pages when the conversation has a role, and under
 * the conversation in the account Inbox when it has none; the send's own effect stays the receipt.
 * A failure here never turns a sent email into an error.
 */
export async function recordOwnMailboxSend(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "runId" | "spaceId" | "userId">,
  sent: {
    sourceId: string;
    sourceName: string;
    mailbox: string | null;
    to: string;
    subject: string;
    body: string;
    messageId: string;
    threadId: string | null;
    sentAt: string;
  },
) {
  const conversation = await runConversation(prisma, context).catch(() => null);
  if (!conversation) return;
  await projectRecruitingInboxMessages(
    prisma,
    { userId: context.userId, spaceId: context.spaceId, email: "", isDeploymentOwner: false },
    {
      ...(conversation.activeRecruitingRoleId
        ? { roleId: conversation.activeRecruitingRoleId }
        : { conversationId: conversation.id }),
      observedAt: new Date(sent.sentAt),
      emails: [
        {
          id: `${sent.sourceId}:${sent.messageId}`,
          sourceName: sent.sourceName,
          sourceId: sent.sourceId,
          providerMessageId: sent.messageId,
          ...(sent.threadId ? { providerThreadId: sent.threadId } : {}),
          ...(sent.mailbox ? { eaccount: sent.mailbox } : {}),
          savedRead: null,
          direction: "sent",
          sender: sent.mailbox,
          recipients: [sent.to],
          subject: sent.subject,
          body: sent.body,
          snippet: false,
          date: sent.sentAt,
          url: null,
        },
      ],
    },
  ).catch((error: unknown) =>
    getLogger().warn("own_mailbox_send.record_failed", {
      runId: context.runId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}
