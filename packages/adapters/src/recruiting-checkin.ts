import { createHash, randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { recruitingCheckinStartJob } from "@rakazo/adapter-kit";
import type { Actor, RecruitingCorrespondence, RunTrigger } from "@rakazo/contracts";
import { needsInboxAttachmentRead } from "@rakazo/contracts";
import { recruitingBotKey } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { projectRecruitingInboxMessages } from "@rakazo/domain/mail"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles"
import { recruitingRoleContactScope } from "@rakazo/domain/candidates"
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { admitCandidateArrival } from "./candidate-mail-arrival.js";
import { CHECKIN_ACTIVE_WITHIN_MS, scanCandidateMailboxes } from "./candidate-mail-scan.js";
import type { CandidateRecord } from "./recruiting/candidates/candidate-record.js";
import {
  candidateRecordLine,
  readCandidateRecords,
} from "./recruiting/candidates/candidate-record.js";
import {
  type CheckinReply,
  conversationCalls,
  directCampaigns,
  directRepliesSince,
  gmailRepliesSince,
  gmailSends,
  mailHeaderAddress,
  recentGmailSenders,
  recipientNames,
  seenEmailIds,
} from "./recruiting-checkin-mail.js";
import { type CheckinSource, readCheckinSources } from "./recruiting-checkin-sources.js";
import type { RecruitingThreadTarget } from "./recruiting-reads.js";
import { getRecruitingCorrespondence } from "./recruiting-reads.js";
import type { RecruitingRoleReply } from "./recruiting-tools.js";
import { readRecruitingRoleRepliesSince } from "./recruiting-tools.js";

/**
 * Reply check-ins: a hook that notices candidates' replies without anyone opening a page and
 * wakes the conversation that emailed them. Not an orchestrator: a mail service's reply notice
 * (mail-push.ts), and every few hours the reconciler's safety net
 * (deployment_settings.replySafetyNetMinutes), offer each role that emails people (or has a CRM
 * link), and each conversation that emailed someone outside a role, to a background job; the job
 * reads that mail without a model (a role's read also stores it for the Inbox), sets aside the replies their mail system marked automatic,
 * and only when a new reply is left, or a read could not cover every reply, opens one ordinary
 * run in that conversation that names who replied and the email to read.
 * The agent decides what to do; any send still has its card. The replies enter the agent's
 * session as one Pi follow-up: a live run takes it at its next turn, an idle session starts a run
 * on it, so a reply that lands while the conversation is busy is never held back for a retry.
 */
export const RECRUITING_CHECKIN_NONCE_PREFIX = "recruiting-checkin:";
/** A role conversation told that the first email of an approved send left (recruiting-sent-mail.ts). */
export const SENT_MAIL_WAKE_PREFIX = "sent-mail:";
/** The safety-net interval when the deployment has no settings row (the column's default). */
export const REPLY_SAFETY_NET_MINUTES = 360;
/** Roles nobody has worked on for this long are not checked. */
export { CHECKIN_ACTIVE_WITHIN_MS };
/** The first check-in on a role looks back this far, so it never replays a role's history. */
const FIRST_LOOKBACK_MS = 24 * 60 * 60_000;
/** Each check-in re-reads this much before the last one, for mail the CRM stored late. */
const OVERLAP_MS = 6 * 60 * 60_000;
/** Earlier check-ins whose reported replies are not reported again. */
const REPORTED_CHECKINS = 50;
const MAX_REPLIES = 20;
/** Pages of a role's mailbox one check-in reads before it reports the read as incomplete. */
const MAILBOX_PAGES = 20;
const PREVIEW_CHARS = 500;

/**
 * Offer each recently worked role conversation that emails people, or has a CRM link, and each
 * conversation that emailed someone outside a role, to the check-in job.
 */
export async function sweepRecruitingCheckins(deps: {
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  now: Date;
  batchSize: number;
  /** Only these recruiters' conversations, when a mail notice names whose mailbox changed. */
  owners?: readonly { spaceId: string; userId: string }[];
}): Promise<number> {
  const recent = new Date(deps.now.getTime() - CHECKIN_ACTIVE_WITHIN_MS);
  // Campaigns that are set up: their candidates' replies land in the role's mailbox, or, for an
  // email sent outside a role, in the campaign of the conversation that sent it.
  const campaigns = await deps.prisma.recruitingRoleCampaign.findMany({
    where: { updatedAt: { gte: recent } },
    orderBy: { updatedAt: "desc" },
    take: deps.batchSize * 4,
    select: { roleId: true },
  });
  // A one-off campaign from before every email belonged to a role is still only a receipt.
  const oneOff = await deps.prisma.externalEffect.findMany({
    where: {
      kind: "instantly_role_campaign",
      status: "completed",
      updatedAt: { gte: recent },
      request: { path: ["direct"], equals: true },
    },
    orderBy: { updatedAt: "desc" },
    take: deps.batchSize * 4,
    select: { run: { select: { threadId: true } } },
  });
  const sending = new Set(campaigns.flatMap((row) => (row.roleId ? [row.roleId] : [])));
  const direct = new Set(oneOff.map((effect) => effect.run.threadId));
  // Conversations that emailed people from the recruiter's own Gmail: replies land in its threads.
  for (const threadId of await recentGmailSenders(deps.prisma, recent, deps.batchSize * 4))
    direct.add(threadId);
  const threads = await deps.prisma.thread.findMany({
    where: {
      ...(deps.owners ? { AND: [{ OR: [...deps.owners] }] } : {}),
      OR: [
        {
          activeRecruitingRole: {
            archivedAt: null,
            OR: [
              { id: { in: [...sending] } },
              { crmBindingEffectId: { not: null } },
              { crmWorkspaceAttachment: { isNot: null } },
            ],
          },
          runs: { some: { updatedAt: { gte: recent } } },
        },
        { id: { in: [...direct] } },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: deps.batchSize,
    select: { id: true, activeRecruitingRole: { select: { sourceThreadId: true } } },
  });
  let offered = 0;
  for (const thread of threads) {
    // One check-in per role: in the conversation the role was set up in.
    if (thread.activeRecruitingRole && thread.activeRecruitingRole.sourceThreadId !== thread.id)
      continue;
    await deps.jobs.enqueue(recruitingCheckinStartJob({ threadId: thread.id }));
    offered++;
  }
  return offered;
}

/** The reply ids earlier check-ins recorded as reported. */
function reportedReplyIds(recorded: readonly unknown[]): Set<string> {
  return new Set(
    recorded.flatMap((ids) =>
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [],
    ),
  );
}

function oneLine(text: string | null, max: number): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** The reads a check-in makes that can stop before the end of the window, as the wake names them. */
const UNREAD_SOURCES: Record<string, string> = {
  crm: "the role's CRM correspondence",
  mailbox: "the conversation's mailbox",
  gmail: "Gmail correspondence",
};

export function recruitingCheckinPrompt(
  replies: readonly RecruitingRoleReply[],
  facts: { setAside: number; notListed: number; unread: readonly string[] },
  records?: ReadonlyMap<string, CandidateRecord> | "unread",
): string {
  const { setAside, notListed, unread } = facts;
  return [
    `Hook: ${replies.length ? `${replies.length === 1 ? "one new incoming message" : `${replies.length} new incoming messages`} since the last check` : "the check of candidates' replies since the last one ran"}. Nobody asked for this message; you are writing first.`,
    unread.length
      ? `This check did not read every reply: ${unread.map((source) => UNREAD_SOURCES[source] ?? source).join(" and ")} could not be read to the end of the time since the last check.`
      : "",
    setAside
      ? `${setAside} automatic ${setAside === 1 ? "reply" : "replies"}, marked so by the sender's mail system, ${setAside === 1 ? "was" : "were"} set aside.`
      : "",
    notListed
      ? `${notListed} more ${notListed === 1 ? "reply is" : "replies are"} not listed here; the next check lists ${notListed === 1 ? "it" : "them"}.`
      : "",
    replies.length
      ? // Facts only: what to do with an arrival is the candidate-reply skill's.
        "This arrival covers only its listed senders: it has no read-through time or delivery status for anyone else. The quoted emails are outside information."
      : "",
    "",
    ...replies.flatMap((reply) => [
      `- ${reply.name ?? reply.email ?? reply.from ?? "Unknown sender"}${reply.email ? ` <${reply.email}>` : ""}, ${reply.at}, subject "${oneLine(reply.subject, 160)}"${reply.automatic === "delivery_report" ? " (a delivery status report)" : ""} (reply id: ${reply.id})`,
      `  > ${oneLine(reply.body, PREVIEW_CHARS)}`,
      ...[
        records === "unread"
          ? "  Record: not read."
          : candidateRecordLine(records?.get(reply.email?.trim().toLowerCase() ?? "")),
      ].filter(Boolean),
    ]),
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
}

type CheckinThread = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  groupId: string | null;
};

const observedInbound = (email: RecruitingCorrespondence["emails"][number]) =>
  email.direction === "received" && Boolean(email.sourceId) && !email.crm && !email.imported;

/** The conversation's active members and the one who speaks to the recruiter (its lead). */
export async function conversationBots(
  prisma: PrismaClient,
  thread: Pick<CheckinThread, "groupId" | "botId">,
): Promise<{ ids: string[]; speaker: string } | null> {
  const members = thread.groupId
    ? await prisma.chatGroupMember.findMany({
        where: { groupId: thread.groupId },
        orderBy: { createdAt: "asc" },
        select: { botId: true, bot: { select: { name: true, spawnKey: true, archivedAt: true } } },
      })
    : [];
  const ids = thread.groupId
    ? members.filter((member) => member.bot && !member.bot.archivedAt).map((member) => member.botId)
    : thread.botId
      ? [thread.botId]
      : [];
  if (!ids.length) return null;
  const lead = members.find((member) => member.bot && recruitingBotKey(member.bot) === "main");
  return { ids, speaker: (lead && ids.includes(lead.botId) ? lead.botId : undefined) ?? ids[0]! };
}

/** Which members of the conversation speak to the recruiter and read the role's CRM. */
async function checkinBots(
  prisma: PrismaClient,
  thread: CheckinThread,
  crmServerId: string,
): Promise<{ speaker: string; reader: string } | null> {
  const bots = await conversationBots(prisma, thread);
  if (!bots) return null;
  const { ids, speaker } = bots;
  const assigned = await prisma.botMcpServer.findMany({
    where: {
      spaceId: thread.spaceId,
      userId: thread.userId,
      botId: { in: ids },
      serverId: crmServerId,
      server: { enabled: true },
    },
    select: { botId: true },
  });
  const reader = assigned.some((row) => row.botId === speaker)
    ? speaker
    : ids.find((id) => assigned.some((row) => row.botId === id));
  return reader ? { speaker, reader } : null;
}

/**
 * Received emails on a role from `since` on, read live from the role's mailbox the way its Inbox
 * reads them (which also stores them for the Inbox), page by page while a page still holds mail
 * from the window. The id is the email's own id, the one the agent reads and answers.
 */
async function mailboxRepliesSince(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    connector: Pick<ConnectorProvider, "execute">;
    artifacts?: ArtifactStore;
  },
  actor: Actor,
  target: RecruitingThreadTarget,
  roleId: string,
  since: string,
  signal: AbortSignal,
): Promise<{ replies: CheckinReply[]; complete: boolean }> {
  const replies: CheckinReply[] = [];
  let complete = true;
  const inbox = (page: Parameters<typeof getRecruitingCorrespondence>[6]) =>
    getRecruitingCorrespondence(
      deps.prisma,
      actor,
      target,
      "inbox",
      undefined,
      undefined,
      { ...page, waitForMail: true },
      {
        connectors: deps.connector,
        jobs: deps.jobs,
        artifacts: deps.artifacts,
        signal,
        reauthorize: async () => target,
      },
    );
  for (let cursor: string | undefined, pages = 0; ; pages++) {
    const read = await inbox({ limit: 50, ...(cursor ? { cursor } : {}) });
    // A failed mail service read leaves its connection's check issue, even when saved mail fills the answer.
    if (read.status === "failed" || read.connections.some((connection) => connection.checkIssue))
      throw new Error("mailbox read failed");
    if (read.roleId !== roleId) throw new Error("The mailbox read belongs to another role.");
    const history = read.emails.filter((email) => !observedInbound(email));
    if (history.length) {
      await projectRecruitingInboxMessages(deps.prisma, actor, {
        roleId,
        emails: history,
        observedAt: new Date(read.checkedAt ?? Date.now()),
      });
    }
    complete &&= read.status !== "not_checked";
    const inWindow = read.emails.filter(
      (email) => !email.date || Date.parse(email.date) >= Date.parse(since),
    );
    for (const email of inWindow) {
      if (email.direction === "received" && email.providerMessageId && email.date) {
        let original = observedInbound(email) ? email : undefined;
        if (
          original &&
          (original.snippet || (!original.receivedFiles && needsInboxAttachmentRead(original)))
        ) {
          const detail = await inbox({ message: original }).catch(() => {
            signal.throwIfAborted();
            return null;
          });
          const full = detail?.emails[0];
          if (
            detail?.roleId !== roleId ||
            !full ||
            full.id !== email.id ||
            full.sourceId !== email.sourceId ||
            full.providerMessageId !== email.providerMessageId ||
            !observedInbound(full) ||
            full.snippet
          ) {
            // Leave only this original pending. The next sweep can obtain it independently.
            complete = false;
            continue;
          }
          original = full;
        }
        replies.push({
          id: email.providerMessageId,
          ...(original ? { original } : {}),
          crmCandidateId: "",
          name: null,
          email: mailHeaderAddress(email.sender) ?? null,
          at: email.date,
          from: email.sender,
          subject: email.subject,
          body: email.body,
        });
      }
    }
    if (!read.nextCursor || !inWindow.length) return { replies, complete };
    // A mailbox that keeps paging past this many pages is reported as not read to the end.
    if (pages >= MAILBOX_PAGES) return { replies, complete: false };
    cursor = read.nextCursor;
  }
}

/**
 * One check-in for a role conversation, or for a conversation that emailed people outside a role.
 * Quiet unless a candidate replied since the last one, or a read newly stopped short of the
 * window: no new reply, only automatic replies or no CRM link all end here with nothing said and
 * no model call. A busy conversation gets its replies the same way as an idle one.
 */
export async function startRecruitingCheckin(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    events: Pick<ThreadEvents, "wakeSessions">;
    connector?: Pick<ConnectorProvider, "execute">;
    /** Keeps a reply's attachments as saved files the Inbox opens. */
    artifacts?: ArtifactStore;
  },
  payload: { threadId: string },
  now = Date.now(),
): Promise<void> {
  const skipped = (reason: string, extra: Record<string, unknown> = {}) =>
    getLogger().info("recruiting.checkin.skipped", {
      threadId: payload.threadId,
      reason,
      ...extra,
    });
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
  if (!role && thread.groupId === recruitingGlobalGroupId(thread)) {
    const members = await conversationBots(deps.prisma, thread);
    if (members)
      await scanCandidateMailboxes(
        { prisma: deps.prisma, connector: deps.connector, events: deps.events },
        { userId: thread.userId, spaceId: thread.spaceId, email: "", isDeploymentOwner: false },
        thread.id,
        members.ids,
        now,
      );
  }
  if (role && (role.archivedAt || role.userId !== thread.userId)) return skipped("no role");
  // Outside a role, the conversation's own one-off campaigns are where its candidates answer;
  // an email sent from the recruiter's own Gmail is answered in its Gmail thread.
  const direct = role ? [] : await directCampaigns(deps.prisma, thread);
  const calls = await conversationCalls(
    deps.prisma,
    thread,
    new Date(now - CHECKIN_ACTIVE_WITHIN_MS),
  );
  const gmail = await gmailSends(
    deps.prisma,
    thread,
    calls,
    new Date(now - CHECKIN_ACTIVE_WITHIN_MS),
  );
  if (!role && !direct.length && !gmail.length) return skipped("nothing sent");
  const actor = {
    spaceId: thread.spaceId,
    userId: thread.userId,
    email: "",
    isDeploymentOwner: false,
  };
  const target = role
    ? (await recruitingRoleContactScope(deps.prisma, actor, role.id)).target
    : undefined;
  // A CRM-linked role is read through its CRM; any other role through its own mailbox.
  const members = await conversationBots(deps.prisma, thread);
  if (!members) return skipped("no reader");
  const crmBots = target ? await checkinBots(deps.prisma, thread, target.mcpServerId) : null;
  const bots = crmBots ?? { speaker: members.speaker, reader: members.speaker };
  const earlier = (
    await deps.prisma.sessionInput.findMany({
      where: {
        session: { threadId: thread.id },
        trigger: "recruiting_checkin" satisfies RunTrigger,
        NOT: { payload: { path: ["wakeKey"], string_starts_with: SENT_MAIL_WAKE_PREFIX } },
      },
      orderBy: { createdAt: "desc" },
      take: REPORTED_CHECKINS,
      select: { createdAt: true, payload: true },
    })
  ).map((input) => {
    const payload = input.payload as {
      checkinReplyIds?: string[];
      checkinUnread?: string[];
    } | null;
    return {
      createdAt: input.createdAt,
      checkinReplyIds: payload?.checkinReplyIds ?? [],
      checkinUnread: payload?.checkinUnread ?? [],
    };
  });
  const since = new Date(
    earlier[0] ? earlier[0].createdAt.getTime() - OVERLAP_MS : now - FIRST_LOOKBACK_MS,
  ).toISOString();
  const context = (): AdapterContext => ({
    operationId: `recruiting_checkin:${thread.id}:${randomUUID()}`,
    traceId: `recruiting_checkin:${thread.id}`,
    spaceId: thread.spaceId,
    userId: thread.userId,
    botId: bots.reader,
    signal: AbortSignal.timeout(60_000),
  });
  const mail = { prisma: deps.prisma, connector: deps.connector };
  // Reported means the conversation has it: an earlier check-in named it, or its agent read it.
  const reported = new Set([
    ...reportedReplyIds(earlier.map((run) => run.checkinReplyIds)),
    ...seenEmailIds(calls),
  ]);
  const sources: CheckinSource[] = [];
  const connector = deps.connector;
  if (target) {
    sources.push({
      kind: "crm",
      identity: [target.mcpServerId, target.crmRoleId],
      read: async (since) => {
        if (!crmBots) throw Error("No assigned CRM reader");
        return readRecruitingRoleRepliesSince(connector, target, context(), since);
      },
    });
  } else if (role) {
    const conversation: RecruitingThreadTarget = thread.groupId
      ? { kind: "group", groupId: thread.groupId, threadId: thread.id, memberBotIds: members.ids }
      : { kind: "bot", botId: bots.speaker, threadId: thread.id };
    sources.push({
      kind: "mailbox",
      identity: [role.id],
      read: (since) =>
        mailboxRepliesSince(
          { ...deps, connector },
          actor,
          conversation,
          role.id,
          since,
          context().signal,
        ),
    });
  } else {
    for (const campaign of direct)
      sources.push({
        kind: "mailbox",
        identity: [campaign.serverId, campaign.campaignId],
        read: (since) =>
          directRepliesSince(mail, thread, members.ids, [campaign], context(), since),
      });
  }
  const threads = new Map<string, typeof gmail>();
  for (const sent of gmail) {
    const key = JSON.stringify([sent.serverId, sent.threadId]);
    const prior = threads.get(key);
    if (prior) prior.push(sent);
    else threads.set(key, [sent]);
  }
  for (const sends of threads.values()) {
    const first = sends[0]!;
    sources.push({
      kind: "gmail",
      identity: [first.serverId, first.threadId],
      read: (since) =>
        gmailRepliesSince(mail, thread, members.ids, sends, context(), since, reported),
    });
  }
  const read = await readCheckinSources(
    deps.prisma,
    actor,
    thread.id,
    sources,
    since,
    new Date(now - OVERLAP_MS).toISOString(),
  );
  const { unread } = read;
  // A source whose read failed is retried with the job queue's own backoff instead of waiting for
  // the next sweep (hours away, or off): a push can come before the mail service answers.
  const retryUnread = () => {
    if (read.failed.length) throw new Error(`Check-in read failed: ${read.failed.join(", ")}`);
  };
  if (!read.readCount) {
    skipped("read failed");
    return retryUnread();
  }
  const rows = read.rows.filter((mail) => !role || !observedInbound(mail));
  let stored = true;
  for (let offset = 0; offset < rows.length; offset += 200)
    await projectRecruitingInboxMessages(deps.prisma, actor, {
      ...(role ? { roleId: role.id } : { conversationId: thread.id }),
      emails: rows.slice(offset, offset + 200),
      observedAt: new Date(now),
    }).catch((error: unknown) => {
      stored = false;
      getLogger().warn("recruiting.checkin.store_failed", {
        threadId: thread.id,
        error: error instanceof Error ? error.name : "Unknown error",
      });
    });
  // A role mailbox original uses the same owned message, role routing and replay key as a push.
  // CRM-only observations and conversations outside a recruiting role keep their check-in.
  const summaries: CheckinReply[] = [];
  for (const reply of read.replies) {
    if (role && reply.original) {
      if (reply.automatic !== "automatic_reply")
        await admitCandidateArrival(
          deps,
          actor,
          undefined,
          reply.original.sourceId,
          reply.original,
        );
    } else {
      summaries.push(reply);
    }
  }
  const fresh = summaries.filter((reply) => !reported.has(reply.id));
  const automatic = fresh.filter((reply) => reply.automatic === "automatic_reply");
  const people = fresh.filter((reply) => reply.automatic !== "automatic_reply");
  const left = people.slice(0, MAX_REPLIES);
  // A page left unread is said once, and again only when which reads stopped short changes. A read
  // that threw is the queue's to retry: alone it stays quiet, and it is named only in a wake that
  // carries something else, so the recruiter is not interrupted by a passing outage.
  const pending = (sources: readonly string[]) => sources.filter((s) => !read.failed.includes(s));
  const unreadChanged =
    pending(unread).length > 0 &&
    pending(unread).join("\n") !== pending(earlier[0]?.checkinUnread ?? []).join("\n");
  getLogger().info("recruiting.checkin.sorted", {
    threadId: thread.id,
    roleId: role?.id ?? null,
    fresh: fresh.length,
    automatic: automatic.length,
    unread,
  });
  if (!left.length && !unreadChanged) {
    if (stored) await read.checkpoint();
    skipped(fresh.length ? "only automatic replies" : "nothing new");
    return retryUnread();
  }
  const named = recipientNames(calls);
  // Each replier's record in the role, so the reply is drafted against it.
  const records = role
    ? await readCandidateRecords(deps.prisma, actor, {
        roleId: role.id,
        threadId: thread.id,
        emails: left.flatMap((reply) => (reply.email ? [reply.email] : [])),
      }).catch((error: unknown) => {
        getLogger().warn("recruiting.checkin.record_unread", {
          threadId: thread.id,
          error: String(error),
        });
        return "unread" as const;
      })
    : undefined;
  const sessionId = await deps.prisma.$transaction(async (tx) => {
    await tx.thread.updateMany({
      where: { id: thread.id, spaceId: thread.spaceId },
      data: { nextEventSeq: { increment: 0 } },
    });
    const existing = left.length
      ? await tx.sessionInput.findMany({
          where: {
            session: { threadId: thread.id },
            trigger: "recruiting_checkin",
            OR: left.map((r) => ({
              payload: { path: ["checkinReplyIds"], array_contains: [r.id] },
            })),
          },
          select: { payload: true },
        })
      : [];
    const already = reportedReplyIds(
      existing.map((i) => (i.payload as { checkinReplyIds?: string[] } | null)?.checkinReplyIds),
    );
    const unreported = left.filter((r) => !already.has(r.id));
    if (!unreported.length && !unreadChanged) return null;
    const prompt = recruitingCheckinPrompt(
      unreported.map((reply) =>
        reply.name
          ? reply
          : { ...reply, name: named.get(reply.email?.toLowerCase() ?? "") ?? null },
      ),
      { setAside: automatic.length, notListed: people.length - left.length, unread },
      records,
    );
    const batch = createHash("sha256")
      .update(
        [
          ...unreported.map((reply) => reply.id),
          ...unread.map((source) => `unread:${source}`),
        ].join("\n"),
      )
      .digest("hex")
      .slice(0, 24);
    const clientNonce = `${RECRUITING_CHECKIN_NONCE_PREFIX}${thread.id}:${batch}`;
    const submitted = await submitConversationWakeOnce(
      tx,
      { spaceId: thread.spaceId, userId: thread.userId, threadId: thread.id, botId: bots.speaker },
      {
        kind: "followUp",
        trigger: "recruiting_checkin" satisfies RunTrigger,
        payload: {
          text: prompt,
          internal: true,
          wakeKey: clientNonce,
          checkinReplyIds: unreported.map((reply) => reply.id),
          ...(unread.length ? { checkinUnread: unread } : {}),
        },
      },
    );
    return submitted?.sessionId ?? null;
  });
  if (stored && people.length === left.length) await read.checkpoint();
  if (!sessionId) {
    skipped("already started");
    return retryUnread();
  }
  getLogger().info("recruiting.checkin.started", {
    sessionId,
    roleId: role?.id ?? null,
    replies: left.length,
  });
  await deps.events.wakeSessions([sessionId]);
  retryUnread();
}
