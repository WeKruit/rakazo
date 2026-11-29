import type { MessageBlock } from "@rakazo/contracts";
import {
  buildBotMessageWakePrompt,
  clampBotMessage,
  stuckWorkStatusMessages,
  waitingApprovalCards,
  waitingApprovalNote,
} from "@rakazo/core";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  lockConversationPair,
  mirrorAskInTransaction,
  type Prisma,
  type PrismaClient,
  questionClosedByChat,
  STOPPED_TURN,
  submitConversationWakeOnce,
  touchGroupUpdatedAt,
  waitingCardBlocks,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ExecutorDeps } from "./executor.js";
import { readMailReplyOutcomeReport } from "./mail-reply.js";
import { ROLE_START_NONCE } from "./role-start.js";
import { USER_PROGRESS_CLIENT_NONCE_PREFIX } from "./user-progress.js";

/**
 * The one way a child job's result comes back (harness audit 11-29, class 4). delegate_work gives
 * work to another agent as a job; when the child conversation's operation ends and nothing more
 * runs there, the child's own final answer reaches the parent's session once, as one input. This
 * is the Claude Code Agent tool (only the subagent's final message returns to its parent) and
 * Workloop's child jobs (PRD §1.12/§1.14: done when idle, the parent woken once by the end, never
 * pinged while it runs). A card the child waits on is shown where the recruiter is instead, and the
 * parent is not woken. The text states facts only (Development standard 7).
 */

type Deps = Pick<ExecutorDeps, "prisma" | "events" | "jobs">;

/** In-room job requests carry this nonce prefix; the return carries `child-job:<request id>`. */
export const CHILD_JOB_REQUEST_NONCE = "child-job-request:";
const returnNonce = (requestId: string) => `child-job:${requestId}`;

/** Only a recent request is still waiting for its result (Workloop's deadlock bound). */
const CHILD_JOB_WINDOW_MS = 24 * 60 * 60 * 1000;
const ENDED = ["completed", "failed", "cancelled"];

type Job = {
  requestId: string;
  seq: number;
  createdAt: Date;
  hop?: number;
  parent: { threadId: string; botId: string; botName: string; echoId?: string };
  /** The request was given inside the child's own conversation (a teammate in a role). */
  inRoom: boolean;
};

/** After a run's terminal row is written: return its conversation's finished job, or show its card. */
export async function returnChildJob(deps: Deps, runId: string): Promise<void> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { id: true, spaceId: true, userId: true, threadId: true, botId: true, status: true },
  });
  if (!run) return;
  if (run.status === "waiting_input") return showChildCard(deps, run);
  if (!ENDED.includes(run.status)) return;
  const jobs = await openJobs(deps.prisma, run.threadId);
  const job = jobs[0];
  if (!job || (await working(deps.prisma, run.threadId, job))) return;
  await deliver(deps, { id: run.threadId, spaceId: run.spaceId, userId: run.userId }, job);
}

/** Requests in this conversation whose result is still owed, newest first, one per parent. */
async function openJobs(prisma: PrismaClient, threadId: string): Promise<Job[]> {
  const since = new Date(Date.now() - CHILD_JOB_WINDOW_MS);
  const requests = await prisma.message.findMany({
    where: {
      threadId,
      createdAt: { gte: since },
      OR: [
        { role: "user", blocks: { array_contains: [{ kind: "bot_message_received" }] } },
        { role: "bot", clientNonce: { startsWith: CHILD_JOB_REQUEST_NONCE } },
      ],
    },
    orderBy: { seq: "desc" },
    take: 20,
    select: { id: true, seq: true, createdAt: true, blocks: true },
  });
  const seen = new Set<string>();
  const jobs: Job[] = [];
  for (const request of requests) {
    const job = jobOf(request, threadId);
    if (!job) continue;
    const parentKey = `${job.parent.threadId}:${job.parent.botId}`;
    // A newer request from the same parent carries the result of an older one.
    if (seen.has(parentKey)) continue;
    seen.add(parentKey);
    if (!(await delivered(prisma, job))) jobs.push(job);
  }
  return jobs;
}

function jobOf(
  request: { id: string; seq: number; createdAt: Date; blocks: Prisma.JsonValue },
  threadId: string,
): Job | undefined {
  const blocks = Array.isArray(request.blocks) ? (request.blocks as MessageBlock[]) : [];
  for (const block of blocks) {
    if (block.kind === "handoff" && block.reportBack && !block.report)
      return {
        requestId: request.id,
        seq: request.seq,
        createdAt: request.createdAt,
        hop: block.hop,
        parent: { threadId, botId: block.fromBotId, botName: "" },
        inRoom: true,
      };
    if (
      block.kind === "bot_message_received" &&
      block.returnThreadId &&
      (block.intent === undefined || block.intent === "request" || block.intent === "question")
    )
      return {
        requestId: request.id,
        seq: request.seq,
        createdAt: request.createdAt,
        hop: block.hop,
        parent: {
          threadId: block.returnThreadId,
          botId: block.fromBotId,
          botName: block.fromBotName,
          echoId: block.returnToMessageId,
        },
        inRoom: false,
      };
  }
  return undefined;
}

/** Returned by this path, or (a request given before it) by the earlier per-run return. */
async function delivered(prisma: PrismaClient, job: Job): Promise<boolean> {
  const takers = await prisma.run.findMany({
    where: { sourceMessageId: job.requestId },
    select: { id: true },
  });
  const returned = await prisma.message.findFirst({
    where: {
      threadId: job.parent.threadId,
      clientNonce: {
        in: [
          returnNonce(job.requestId),
          ...takers.map((run) => `bot-message:auto-outcome:${run.id}`),
        ],
      },
    },
    select: { id: true },
  });
  return Boolean(returned);
}

/** Something still runs, or is about to, in the child's conversation. */
async function working(prisma: PrismaClient, threadId: string, job: Job): Promise<boolean> {
  if (Date.now() - job.createdAt.getTime() >= CHILD_JOB_WINDOW_MS) return false;
  // A run waiting on a card is not working: its card is shown where the recruiter is.
  const [runs, inputs] = await Promise.all([
    prisma.run.count({
      where: { threadId, status: { in: ["queued", "leased", "running"] } },
    }),
    prisma.sessionInput.count({
      where: { session: { threadId }, deliveredAt: null, kind: { not: "stop" } },
    }),
  ]);
  return runs + inputs > 0;
}

/** How the job ended: the newest run in the child's conversation that ended after the request. */
async function jobEnd(prisma: PrismaClient, threadId: string, job: Job) {
  const ended = await prisma.run.findFirst({
    where: {
      threadId,
      status: { in: ENDED },
      createdAt: { gte: job.createdAt },
      ...(job.inRoom ? { botId: { not: job.parent.botId } } : {}),
    },
    orderBy: [{ completedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    select: {
      id: true,
      spaceId: true,
      userId: true,
      threadId: true,
      botId: true,
      status: true,
      error: true,
      bot: { select: { name: true } },
    },
  });
  if (!ended) return undefined;
  if (ended.status === "completed") return { run: ended, status: "completed" as const };
  if (ended.status === "failed")
    return { run: ended, status: "failed" as const, detail: ended.error ?? "the run failed" };
  // Stopped by the person or expired as stuck is an end; any other cancel (a stop asked from the
  // conversation that gave the work, a superseded turn) returns nothing.
  if (ended.error === STOPPED_TURN)
    return { run: ended, status: "stopped" as const, detail: "the person stopped it" };
  if (ended.error && stuckWorkStatusMessages().includes(ended.error))
    return { run: ended, status: "stopped" as const, detail: ended.error };
  return undefined;
}

/**
 * The child's own final answer: its newest written reply in that conversation since the request,
 * not a progress line it posted while working.
 */
async function finalAnswer(prisma: PrismaClient, threadId: string, job: Job): Promise<string> {
  const reply = await prisma.message.findFirst({
    where: {
      threadId,
      role: "bot",
      seq: { gt: job.seq },
      blocks: { array_contains: [{ kind: "text" }] },
      OR: [
        { clientNonce: null },
        { NOT: { clientNonce: { startsWith: USER_PROGRESS_CLIENT_NONCE_PREFIX } } },
      ],
      ...(job.inRoom ? { botId: { not: job.parent.botId } } : {}),
    },
    orderBy: { seq: "desc" },
    select: { blocks: true },
  });
  const blocks = Array.isArray(reply?.blocks) ? (reply.blocks as MessageBlock[]) : [];
  return blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
}

async function deliver(
  deps: Deps,
  thread: { id: string; spaceId: string; userId: string },
  job: Job,
): Promise<void> {
  const { prisma } = deps;
  const end = await jobEnd(prisma, thread.id, job);
  if (!end) return;
  const owner = await prisma.thread.findFirst({
    where: { id: thread.id, spaceId: thread.spaceId, userId: thread.userId },
    select: { groupId: true, group: { select: { name: true } } },
  });
  // A role team, or an agent working in its own conversation.
  const childName = !job.inRoom && owner?.group ? `${owner.group.name} team` : end.run.bot.name;
  const [answer, mail] = await Promise.all([
    end.status === "completed" ? finalAnswer(prisma, thread.id, job) : Promise.resolve(""),
    end.status === "completed" ? readMailReplyOutcomeReport(prisma, end.run) : undefined,
  ]);
  const nonce = returnNonce(job.requestId);
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await lockConversationPair(tx, [thread.id, job.parent.threadId]);
      const already = await tx.message.findUnique({
        where: { threadId_clientNonce: { threadId: job.parent.threadId, clientNonce: nonce } },
        select: { id: true },
      });
      if (already) return null;
      const parentStillThere = await tx.bot.findFirst({
        where: { id: job.parent.botId, spaceId: thread.spaceId, archivedAt: null },
        select: { id: true },
      });
      if (!parentStillThere) return null;
      // Facts from records: how it ended, the child's final answer, the verified mail outcome,
      // the cards still waiting on the recruiter and (in a role) a question the recruiter answered
      // by typing instead.
      const cards = waitingApprovalNote(
        waitingApprovalCards(await waitingCardBlocks(tx, thread.id)),
      );
      const reask = job.inRoom
        ? await questionClosedByChat(tx, { threadId: thread.id, botId: job.parent.botId })
        : undefined;
      const text = clampBotMessage(
        [
          end.status === "completed"
            ? `${childName} ended the work you gave it: completed.`
            : `${childName} ended the work you gave it: ${end.status} (${end.detail.slice(0, 300)}).`,
          ...(mail ? [`Verified reply-card outcome:\n${mail.text}`] : []),
          ...(end.status === "completed"
            ? [answer ? `Its final answer:\n${answer}` : "It wrote no answer."]
            : []),
          ...(cards ? [cards] : []),
          ...(reask
            ? [
                `Your question "${reask.question}" was closed when the recruiter typed "${reask.reply.slice(0, 300)}" in the chat.`,
              ]
            : []),
        ].join("\n\n"),
      );
      const block: MessageBlock = job.inRoom
        ? {
            kind: "handoff",
            fromBotId: end.run.botId,
            toBotId: job.parent.botId,
            text,
            ...(job.hop ? { hop: job.hop } : {}),
            report: end.status === "completed" ? "completed" : "failed",
          }
        : {
            kind: "bot_message_received",
            fromBotId: end.run.botId,
            fromBotName: childName,
            text,
            intent: end.status === "completed" ? "result" : "status",
            ...(job.hop !== undefined ? { hop: job.hop } : {}),
          };
      const message = await createThreadMessageInTransaction(tx, {
        threadId: job.parent.threadId,
        role: job.inRoom ? "bot" : "user",
        blocks: [block],
        ...(job.inRoom ? { botId: end.run.botId } : {}),
        replyToMessageId: job.inRoom ? undefined : job.parent.echoId,
        clientNonce: nonce,
        markUnread: false,
      });
      const submitted = await submitConversationWakeOnce(
        tx,
        {
          spaceId: thread.spaceId,
          userId: thread.userId,
          threadId: job.parent.threadId,
          botId: job.parent.botId,
        },
        {
          kind: "message",
          trigger: job.inRoom ? "follow_up" : "bot_message",
          messageId: message.id,
          payload: {
            text: job.inRoom
              ? text
              : buildBotMessageWakePrompt({
                  from: { id: end.run.botId, name: childName },
                  text,
                  intent: end.status === "completed" ? "result" : "status",
                }),
            internal: true,
            wakeKey: nonce,
          },
        },
      );
      const event = await appendEventInTransaction(tx, {
        spaceId: thread.spaceId,
        threadId: job.parent.threadId,
        botId: job.inRoom ? end.run.botId : job.parent.botId,
        type: job.inRoom ? "group.handoff" : "thread.message.created",
        payload: job.inRoom
          ? {
              messageId: message.id,
              fromBotId: end.run.botId,
              toBotId: job.parent.botId,
              text,
            }
          : { messageId: message.id, role: "user", blocks: [block] },
      });
      if (job.inRoom && owner?.groupId) await touchGroupUpdatedAt(tx, owner.groupId);
      // The runs that took the request have had their result returned.
      await tx.run.updateMany({
        where: { sourceMessageId: job.requestId, botOutcomeReturnedAt: null },
        data: { botOutcomeReturnedAt: new Date() },
      });
      return { sessionId: submitted?.sessionId, seq: event.seq };
    }),
  ).catch((error: unknown) => {
    // A concurrent return of the same job won the unique (thread, nonce): it is delivered.
    if (error && typeof error === "object" && "code" in error && error.code === "P2002")
      return null;
    throw error;
  });
  if (!committed) return;
  await deps.events.notify(job.parent.threadId, committed.seq).catch((error) => {
    getLogger().error("child job return notification", error);
  });
  if (committed.sessionId) await deps.events.wakeSessions([committed.sessionId]);
}

/**
 * The recruiter's newest own message since the request was written in the child's conversation:
 * they are there, so its card is already in front of them and needs no copy in the conversation
 * that asked. Branch sends 11-20: with Kruit docked beside the role's chat, the send card and its
 * result showed in both. Workloop posts a child's card in the user's thread only because the user
 * is not in the child's.
 */
async function recruiterInChildConversation(
  prisma: PrismaClient,
  input: { childThreadId: string; parentThreadId: string; since: Date },
): Promise<boolean> {
  const recent = await prisma.message.findMany({
    where: {
      threadId: { in: [input.childThreadId, input.parentThreadId] },
      role: "user",
      createdAt: { gt: input.since },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      threadId: true,
      clientNonce: true,
      botId: true,
      externalTranscriptFor: { select: { id: true } },
      blocks: true,
    },
  });
  // The recruiter's own words: not a teammate's hand-in, a role's opening copy of the request or a
  // mail transcript.
  const latest = recent.find(
    (message) =>
      message.botId === null &&
      !message.externalTranscriptFor &&
      !message.clientNonce?.startsWith(ROLE_START_NONCE) &&
      Array.isArray(message.blocks) &&
      message.blocks.length > 0 &&
      (message.blocks as MessageBlock[]).every((block) =>
        ["text", "file", "image"].includes(block?.kind),
      ),
  );
  return latest?.threadId === input.childThreadId;
}

/**
 * A child stopped on a card (a question, form or approval): show that card in the conversation
 * that gave the work, where the recruiter is, and route the answer back to the waiting run; the
 * parent is not woken. Workloop does the same for a child agent waiting on a person.
 */
async function showChildCard(
  deps: Deps,
  run: { id: string; spaceId: string; threadId: string },
): Promise<void> {
  const job = (await openJobs(deps.prisma, run.threadId)).find((open) => !open.inRoom);
  if (!job) return;
  const card = await deps.prisma.message.findFirst({
    where: {
      threadId: run.threadId,
      runId: run.id,
      role: "bot",
      blocks: { array_contains: [{ kind: "ask", status: "pending" }] },
    },
    orderBy: { seq: "desc" },
    select: { id: true },
  });
  if (!card) return;
  if (
    await recruiterInChildConversation(deps.prisma, {
      childThreadId: run.threadId,
      parentThreadId: job.parent.threadId,
      since: job.createdAt,
    })
  )
    return;
  const shown = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      // The source card's row too, so an answer to it cannot write the copy's row mid-way.
      await lockConversationPair(tx, [run.threadId, job.parent.threadId]);
      return mirrorAskInTransaction(tx, {
        spaceId: run.spaceId,
        sourceThreadId: run.threadId,
        sourceMessageId: card.id,
        runId: run.id,
        targetThreadId: job.parent.threadId,
        botId: job.parent.botId,
      });
    }),
  );
  if (shown) await deps.events.notify(shown.threadId, shown.seq);
}
