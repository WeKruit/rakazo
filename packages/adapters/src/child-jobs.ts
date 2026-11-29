import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import {
  buildBotMessageWakePrompt,
  clampBotMessage,
  waitingApprovalCards,
  waitingApprovalNote,
} from "@rakazo/core";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  lockConversationPair,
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
import { USER_PROGRESS_CLIENT_NONCE_PREFIX } from "./user-progress.js";

/**
 * Child jobs (harness audit 11-29, hand-off and session layer): delegate_work gives work to another
 * agent as one job record, the way Workloop's `agent` tool starts a child job (PRD M4: the job's id
 * comes back at once; it ends when the child is finished and has turned since the start; its output
 * is the child's last reply in that job, delivered to the parent once) and Claude Code's Agent tool
 * returns only a subagent's final message. Giving the same agent more while its job from this
 * parent is open steers into that job. Depth comes from the job tree (Workloop MaxAgentDepth),
 * and a job never goes back to the agent that gave it. A card the child waits on stays in the
 * child's conversation, where the recruiter answers it (the user's decision 11-29 13:14); the job
 * is not finished while it waits. Text the parent reads states facts only (Development standard 7).
 */

type Deps = Pick<ExecutorDeps, "prisma" | "events" | "jobs">;
type Db = Pick<Prisma.TransactionClient, "childJob">;

/** In-room job requests carry this nonce prefix; the return carries `child-job:<job id>`. */
export const CHILD_JOB_REQUEST_NONCE = "child-job-request:";
const returnNonce = (jobId: string) => `child-job:${jobId}`;

/** Main chat → a role's lead → its teammate → the teammate's next stage. */
export const MAX_JOB_DEPTH = 3;
/** Only a recent job is still owed its end (Workloop's deadlock bound). */
export const CHILD_JOB_WINDOW_MS = 24 * 60 * 60 * 1000;
const ENDED = ["completed", "failed", "cancelled"];
/** A job older than the window is no longer open to steer into or to wait on. */
const recent = () => ({ createdAt: { gte: new Date(Date.now() - CHILD_JOB_WINDOW_MS) } });

type Job = {
  id: string;
  spaceId: string;
  userId: string;
  parentThreadId: string;
  parentBotId: string;
  childThreadId: string;
  childBotId: string;
  requestSeq: number;
  createdAt: Date;
};

type Side = { threadId: string; botId: string };

/** The open job this agent is doing in this conversation, newest first. */
export function currentJob(db: Db, side: Side) {
  return db.childJob.findFirst({
    where: { childThreadId: side.threadId, childBotId: side.botId, endedAt: null, ...recent() },
    orderBy: { createdAt: "desc" },
    select: { id: true, depth: true, parentThreadId: true, parentBotId: true },
  });
}

/**
 * Before a job is given: the open job from this parent to this child that new work steers into,
 * or the new job's place in the tree, or why it is not given.
 */
export async function prepareChildJob(
  db: Db,
  input: { parent: Side; child: Side; childName: string },
): Promise<
  { steer: { id: string } } | { depth: number; parentJobId: string | null } | { error: string }
> {
  const open = await db.childJob.findFirst({
    where: {
      parentThreadId: input.parent.threadId,
      parentBotId: input.parent.botId,
      childThreadId: input.child.threadId,
      childBotId: input.child.botId,
      endedAt: null,
      ...recent(),
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (open) return { steer: open };
  const own = await currentJob(db, input.parent);
  if (own && own.parentThreadId === input.child.threadId && own.parentBotId === input.child.botId)
    return {
      error: `Not given: ${input.childName} gave you job ${own.id}; your last reply in it returns there when it ends.`,
    };
  const depth = (own?.depth ?? 0) + 1;
  if (depth > MAX_JOB_DEPTH)
    return { error: `Not given: job ${own?.id} is at the job depth limit (${MAX_JOB_DEPTH}).` };
  return { depth, parentJobId: own?.id ?? null };
}

/** Records the job, or adds the message to the open job it steers into. Returns the job id. */
export async function recordChildJob(
  db: Db,
  prepared: { steer: { id: string } } | { depth: number; parentJobId: string | null },
  input: {
    spaceId: string;
    userId: string;
    parent: Side;
    child: Side;
    message: { id: string; seq: number };
  },
): Promise<string> {
  if ("steer" in prepared) {
    await db.childJob.update({
      where: { id: prepared.steer.id },
      data: { messageIds: { push: input.message.id } },
    });
    return prepared.steer.id;
  }
  const id = randomUUID();
  await db.childJob.create({
    data: {
      id,
      spaceId: input.spaceId,
      userId: input.userId,
      parentThreadId: input.parent.threadId,
      parentBotId: input.parent.botId,
      parentJobId: prepared.parentJobId,
      childThreadId: input.child.threadId,
      childBotId: input.child.botId,
      messageIds: [input.message.id],
      requestSeq: input.message.seq,
      depth: prepared.depth,
    },
  });
  return id;
}

/** The job a delivered message belongs to (a replayed delegate_work returns the same job). */
export async function jobOfMessage(db: Db, messageId: string) {
  return db.childJob.findFirst({
    where: { messageIds: { has: messageId } },
    select: { id: true, endedAt: true, status: true },
  });
}

/** After a run's terminal row is written: end the open jobs of its conversation that finished. */
export async function returnChildJob(deps: Deps, runId: string): Promise<void> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { threadId: true, status: true },
  });
  if (!run || !ENDED.includes(run.status)) return;
  await returnChildJobs(deps, run.threadId);
}

/** Ends every open job given into this conversation once nothing more runs there. */
export async function returnChildJobs(deps: Deps, threadId: string): Promise<void> {
  const jobs = await deps.prisma.childJob.findMany({
    where: {
      childThreadId: threadId,
      endedAt: null,
      ...recent(),
    },
    // Deepest first: a job whose own sub-job is still open is not finished.
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      parentThreadId: true,
      parentBotId: true,
      childThreadId: true,
      childBotId: true,
      requestSeq: true,
      createdAt: true,
    },
  });
  for (const job of jobs) {
    if (await working(deps.prisma, threadId)) return;
    const subJobOpen = await deps.prisma.childJob.count({
      where: { parentJobId: job.id, endedAt: null },
    });
    if (subJobOpen) continue;
    // Its return wakes the agent that gave it, so the next job waits for that turn.
    await deliver(deps, job);
  }
}

/**
 * The child is not finished: a turn runs, waits on a card or is about to start in its conversation,
 * or a job it gave out is still open (Workloop: IsFinished(child)).
 */
async function working(prisma: PrismaClient, threadId: string): Promise<boolean> {
  const [runs, inputs, given] = await Promise.all([
    prisma.run.count({
      where: { threadId, status: { in: ["queued", "leased", "running", "waiting_input"] } },
    }),
    prisma.sessionInput.count({
      where: { session: { threadId }, deliveredAt: null, kind: { not: "stop" } },
    }),
    prisma.childJob.count({
      where: {
        parentThreadId: threadId,
        childThreadId: { not: threadId },
        endedAt: null,
        ...recent(),
      },
    }),
  ]);
  return runs + inputs + given > 0;
}

/** How the job ended: the newest run in the child's conversation that ended since it started. */
async function jobEnd(prisma: PrismaClient, job: Job) {
  const inRoom = job.childThreadId === job.parentThreadId;
  const ended = await prisma.run.findFirst({
    where: {
      threadId: job.childThreadId,
      status: { in: ENDED },
      // A turn the job was steered into counts too (Workloop: childTurnedSince(start)).
      completedAt: { gte: job.createdAt },
      ...(inRoom ? { botId: { not: job.parentBotId } } : {}),
    },
    orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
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
  // Not turned since the job started: not finished.
  if (!ended) return undefined;
  if (ended.status === "completed") return { run: ended, status: "completed" as const };
  if (ended.status === "failed")
    return { run: ended, status: "failed" as const, detail: ended.error ?? "the run failed" };
  return {
    run: ended,
    status: "stopped" as const,
    detail: ended.error === STOPPED_TURN || !ended.error ? "the person stopped it" : ended.error,
  };
}

/** The child's last reply in the job: its newest written reply since the request. */
async function finalAnswer(prisma: PrismaClient, job: Job): Promise<string> {
  const inRoom = job.childThreadId === job.parentThreadId;
  const reply = await prisma.message.findFirst({
    where: {
      threadId: job.childThreadId,
      role: "bot",
      seq: { gt: job.requestSeq },
      blocks: { array_contains: [{ kind: "text" }] },
      OR: [
        { clientNonce: null },
        { NOT: { clientNonce: { startsWith: USER_PROGRESS_CLIENT_NONCE_PREFIX } } },
      ],
      ...(inRoom ? { botId: { not: job.parentBotId } } : {}),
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

async function deliver(deps: Deps, job: Job): Promise<boolean> {
  const { prisma } = deps;
  const end = await jobEnd(prisma, job);
  if (!end) return false;
  const inRoom = job.childThreadId === job.parentThreadId;
  const owner = await prisma.thread.findFirst({
    where: { id: job.childThreadId, spaceId: job.spaceId, userId: job.userId },
    select: { groupId: true, group: { select: { name: true } } },
  });
  // A role team, or an agent working in its own conversation.
  const childName = !inRoom && owner?.group ? `${owner.group.name} team` : end.run.bot.name;
  const [answer, mail] = await Promise.all([
    end.status === "completed" ? finalAnswer(prisma, job) : Promise.resolve(""),
    end.status === "completed" ? readMailReplyOutcomeReport(prisma, end.run) : undefined,
  ]);
  const nonce = returnNonce(job.id);
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await lockConversationPair(tx, [job.childThreadId, job.parentThreadId]);
      // Exactly once: the job ends here, or another return already ended it.
      const claimed = await tx.childJob.updateMany({
        where: { id: job.id, endedAt: null },
        data: { endedAt: new Date(), status: end.status, output: answer || null },
      });
      if (claimed.count === 0) return null;
      const parentStillThere = await tx.bot.findFirst({
        where: { id: job.parentBotId, spaceId: job.spaceId, archivedAt: null },
        select: { id: true },
      });
      if (!parentStillThere) return null;
      // Facts from records: the job's end, its output, the verified mail outcome, the cards still
      // waiting on the recruiter and (in a role) a question the recruiter answered by typing.
      const cards = waitingApprovalNote(
        waitingApprovalCards(await waitingCardBlocks(tx, job.childThreadId)),
      );
      const reask = inRoom
        ? await questionClosedByChat(tx, { threadId: job.childThreadId, botId: job.parentBotId })
        : undefined;
      const text = clampBotMessage(
        [
          end.status === "completed"
            ? `Job ${job.id} (${childName}) ended: completed.`
            : `Job ${job.id} (${childName}) ended: ${end.status} (${end.detail.slice(0, 300)}).`,
          ...(mail ? [`Verified reply-card outcome:\n${mail.text}`] : []),
          ...(end.status === "completed"
            ? [answer ? `Its last reply in the job:\n${answer}` : "It wrote no reply in the job."]
            : []),
          ...(cards ? [cards] : []),
          ...(reask
            ? [
                `Your question "${reask.question}" was closed when the recruiter typed "${reask.reply.slice(0, 300)}" in the chat.`,
              ]
            : []),
        ].join("\n\n"),
      );
      const block: MessageBlock = inRoom
        ? {
            kind: "handoff",
            fromBotId: end.run.botId,
            toBotId: job.parentBotId,
            text,
            report: end.status === "completed" ? "completed" : "failed",
          }
        : {
            kind: "bot_message_received",
            fromBotId: end.run.botId,
            fromBotName: childName,
            text,
            intent: end.status === "completed" ? "result" : "status",
          };
      const message = await createThreadMessageInTransaction(tx, {
        threadId: job.parentThreadId,
        role: inRoom ? "bot" : "user",
        blocks: [block],
        ...(inRoom ? { botId: end.run.botId } : {}),
        clientNonce: nonce,
        markUnread: false,
      });
      // The return wakes the parent for the job it is itself doing, if it is a child too.
      const parentJob = await currentJob(tx, {
        threadId: job.parentThreadId,
        botId: job.parentBotId,
      });
      if (parentJob)
        await tx.childJob.update({
          where: { id: parentJob.id },
          data: { messageIds: { push: message.id } },
        });
      const submitted = await submitConversationWakeOnce(
        tx,
        {
          spaceId: job.spaceId,
          userId: job.userId,
          threadId: job.parentThreadId,
          botId: job.parentBotId,
        },
        {
          kind: "message",
          trigger: inRoom ? "follow_up" : "bot_message",
          messageId: message.id,
          payload: {
            text: inRoom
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
        spaceId: job.spaceId,
        threadId: job.parentThreadId,
        botId: inRoom ? end.run.botId : job.parentBotId,
        type: inRoom ? "group.handoff" : "thread.message.created",
        payload: inRoom
          ? { messageId: message.id, fromBotId: end.run.botId, toBotId: job.parentBotId, text }
          : { messageId: message.id, role: "user", blocks: [block] },
      });
      if (inRoom && owner?.groupId) await touchGroupUpdatedAt(tx, owner.groupId);
      return { sessionId: submitted?.sessionId, seq: event.seq };
    }),
  ).catch((error: unknown) => {
    // A concurrent return of the same job won the unique (thread, nonce): it is delivered.
    if (error && typeof error === "object" && "code" in error && error.code === "P2002")
      return null;
    throw error;
  });
  if (!committed) return false;
  await deps.events.notify(job.parentThreadId, committed.seq).catch((error) => {
    getLogger().error("child job return notification", error);
  });
  if (committed.sessionId) await deps.events.wakeSessions([committed.sessionId]);
  return true;
}
