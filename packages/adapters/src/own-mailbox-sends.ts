import type { AdapterContext } from "@rakazo/adapter-kit";
import { GMAIL_SEND_TOOLS } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db"
import { earlierConfirmedSends, projectRecruitingInboxMessages } from "@rakazo/domain/mail";
import { getLogger } from "@rakazo/logging";
import { ownMailboxSendingAllowed } from "./instantly-senders.js";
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

/** Only a positive match for the original dispatch can settle a lost send receipt. */
export async function settleUnknownOwnMailboxSends(
  prisma: Pick<PrismaClient, "externalEffect" | "run">,
  context: Pick<AdapterContext, "spaceId" | "userId" | "runId">,
  to: string,
  findSent: (key: string, original: { runId?: string; body: string }) => Promise<{ id: string; threadId: string } | undefined>,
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
    select: { id: true, idempotencyKey: true, request: true, runId: true },
  });
  const row = rows.find(row => requestedTo(row.request) === address);
  if (row) {
    const body = object(row.request)?.body;
    const found = await findSent(row.idempotencyKey, {runId:row.runId, body:typeof body === "string" ? body : ""});
    if (!found) return `An earlier email to ${address} is awaiting delivery confirmation. No new email was sent.`;
    await prisma.externalEffect.updateMany({
      where: { id: row.id, spaceId: context.spaceId, status: "uncertain" },
      data: { status: "completed", result: { structuredContent: {
        sent: true, to: address, messageId: found.id, threadId: found.threadId,
      } } },
    });
    return `The mailbox confirms the earlier email to ${address} was sent. No new email was sent.`;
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
 * The one route rule for the recruiter's own Gmail: an account whose candidate email goes out
 * from an outreach mailbox may still attach an approved role PDF or reply in an earlier Gmail
 * thread here. The live schema, the descriptions and the refusals all come from it.
 */
const GMAIL_OUTREACH_ROUTE =
  "This account sends ordinary candidate email from its outreach mailbox, so this Gmail send takes only an email that attaches an approved role PDF (attachmentArtifactId) or replies in an earlier Gmail thread (replyThreadId). Send any other email with mail__ensure_role_campaign or mail__add_shortlist_leads, then mail__activate_campaign; mail__ensure_sender read shows how this account sends.";
const OUTREACH_ROUTE_ONLY = [{ required: ["attachmentArtifactId"] }, { required: ["replyThreadId"] }];

/** The Gmail send's schema on an account that sends from an outreach mailbox. */
export function withGmailOutreachRoute<T extends Record<string, unknown>>(schema: T): T {
  return { ...schema, anyOf: OUTREACH_ROUTE_ONLY };
}

/** The route sentence a Gmail send's description carries, read from its live schema. */
export function gmailRouteNote(schema: unknown): string {
  const anyOf = (schema as { anyOf?: unknown } | null)?.anyOf;
  return JSON.stringify(anyOf) === JSON.stringify(OUTREACH_ROUTE_ONLY) ? ` ${GMAIL_OUTREACH_ROUTE}` : "";
}

type RoutedEmail = { attachmentArtifactId?: unknown; replyThreadId?: unknown };

/** Why this email cannot go from the recruiter's Gmail, given the account's route; else undefined. */
export function gmailRouteRefusalFor(assignedOutreach: boolean, email: RoutedEmail): string | undefined {
  return assignedOutreach && !email.attachmentArtifactId && !email.replyThreadId ? GMAIL_OUTREACH_ROUTE : undefined;
}

/** Read the route once per card. Dispatch independently rechecks the current account. */
export async function gmailBatchRoute(
  prisma: Parameters<typeof ownMailboxSendingAllowed>[0],
  context: Parameters<typeof ownMailboxSendingAllowed>[1],
) {
  const assigned = !(await ownMailboxSendingAllowed(prisma, context));
  return (email: RoutedEmail) => gmailRouteRefusalFor(assigned, email);
}

/** Check stops and previous delivery before opening a card and again on approval. */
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
