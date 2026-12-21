import { randomUUID } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import { createThreadMessageInTransaction, type Prisma, type PrismaClient, withTransactionRetry } from "@rakazo/db"
import { appendEventInTransaction, lockConversationPair, submitConversationInput, submitConversationWakeOnce, touchGroupUpdatedAt } from "@rakazo/domain/conversations"
import { STOPPED_TURN } from "@rakazo/domain/jobs";
import { getLogger } from "@rakazo/logging";
import type { ExecutorDeps } from "./executor.js";
import { USER_PROGRESS_CLIENT_NONCE_PREFIX } from "./user-progress.js";

/**
 * Child jobs: the one way an agent gives work to another, as Workloop's `agent` tool starts a child
 * job (PRD M4: the job id comes back at once; the job ends when the child is finished and has
 * turned since the start; its output is the child's last reply in that job, delivered to the parent
 * once as "Job <id> ended (<status>)") and Claude Code's Agent tool returns only a subagent's final
 * message. More work for a child whose job from this parent is open steers into that job. Depth
 * comes from the job tree (Workloop MaxAgentDepth); a job never goes back to the agent that gave it.
 * A teammate in the same conversation and an agent in another conversation take the same path; only
 * the blocks that show it differ. Text either side reads states facts only (Development standard 7).
 */

type Deps = Pick<ExecutorDeps, "prisma" | "events" | "jobs">;
type Db = Pick<Prisma.TransactionClient, "childJob">;
type Side = { threadId: string; botId: string };
type Run = { id: string; spaceId: string; userId: string; threadId: string; botId: string };

/** Main chat → a role's lead → its teammate → the teammate's next stage. */
export const MAX_JOB_DEPTH = 3;
/** Only a recent job is still owed its end (Workloop's deadlock bound). */
export const CHILD_JOB_WINDOW_MS = 24 * 60 * 60 * 1000;
const ENDED = ["completed", "failed", "cancelled"];
const recent = () => ({ createdAt: { gte: new Date(Date.now() - CHILD_JOB_WINDOW_MS) } });

/** The open job this agent is doing in this conversation, newest first. */
export function currentJob(db: Db, side: Side) {
  return db.childJob.findFirst({
    where: { childThreadId: side.threadId, childBotId: side.botId, endedAt: null, ...recent() },
    orderBy: { createdAt: "desc" },
    select: { id: true, depth: true, parentThreadId: true, parentBotId: true },
  });
}

/** The open job from this parent that new work steers into, the new job's place, or why not. */
async function prepare(
  db: Db,
  parent: Side,
  child: Side,
  childName: string,
): Promise<{ steer: string } | { depth: number; parentJobId: string | null } | { error: string }> {
  const open = await db.childJob.findFirst({
    where: {
      parentThreadId: parent.threadId,
      parentBotId: parent.botId,
      childThreadId: child.threadId,
      childBotId: child.botId,
      endedAt: null,
      ...recent(),
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (open) return { steer: open.id };
  const own = await currentJob(db, parent);
  if (own && own.parentThreadId === child.threadId && own.parentBotId === child.botId)
    return {
      error: `Not given: ${childName} gave you job ${own.id}; it returns there when it ends.`,
    };
  const depth = (own?.depth ?? 0) + 1;
  if (depth > MAX_JOB_DEPTH)
    return { error: `Not given: job ${own?.id} is at the job depth limit (${MAX_JOB_DEPTH}).` };
  return { depth, parentJobId: own?.id ?? null };
}

export type GivenJob =
  | { error: string }
  | { ok: true; jobId?: string; status: string; steered?: true; alreadyGiven?: true };

/**
 * Gives a job, or steers more into the open one: the request message, the job record and the
 * child's input are written in one transaction. One delivery per key and child, whichever turn or
 * retry gives it.
 */
export async function giveJob(
  deps: Deps,
  run: Run,
  input: {
    child: Side & { name: string };
    senderName: string;
    message: string;
    deliveryKey: string;
    /** The recruiter's own words the request carries, kept apart for the child's records. */
    recruiterWords?: string;
    recruiterFiles?: Extract<MessageBlock, { kind: "file" | "image" }>[];
  },
): Promise<GivenJob> {
  const { child } = input;
  const inRoom = child.threadId === run.threadId;
  const parent = { threadId: run.threadId, botId: run.botId };
  const nonce = `job-request:${input.deliveryKey}:${child.botId}`;
  const replay = async (messageId: string) => {
    const job = await deps.prisma.childJob.findFirst({
      where: { messageIds: { has: messageId } },
      select: { id: true, endedAt: true, status: true },
    });
    return {
      ok: true as const,
      ...(job ? { jobId: job.id } : {}),
      status: job?.endedAt ? job.status : "running",
      alreadyGiven: true as const,
    };
  };
  type Committed =
    | { replayed: string }
    | { error: string }
    | { jobId: string; steered: boolean; sessionId: string; seqs: [string, number][] };
  const committed: Committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx): Promise<Committed> => {
      await lockConversationPair(tx, [run.threadId, child.threadId]);
      const already = await tx.message.findUnique({
        where: { threadId_clientNonce: { threadId: child.threadId, clientNonce: nonce } },
        select: { id: true },
      });
      if (already) return { replayed: already.id };
      const [running, target] = await Promise.all([
        tx.run.findFirst({
          where: {
            id: run.id,
            spaceId: run.spaceId,
            userId: run.userId,
            threadId: run.threadId,
            botId: run.botId,
            status: "running",
          },
          select: { id: true },
        }),
        tx.thread.findFirst({
          where: {
            id: child.threadId,
            spaceId: run.spaceId,
            userId: run.userId,
            OR: [
              { group: { archivedAt: null, members: { some: { botId: child.botId } } } },
              { botId: child.botId },
            ],
          },
          select: { groupId: true },
        }),
      ]);
      if (!running) return { error: "Not given: this turn is no longer running." };
      const bot = await tx.bot.findFirst({
        where: { id: child.botId, spaceId: run.spaceId, archivedAt: null },
        select: { id: true },
      });
      if (!target || !bot) return { error: `Not given: ${child.name} is no longer available.` };
      const prepared = await prepare(tx, parent, child, child.name);
      if ("error" in prepared) return { error: prepared.error };
      const shown: { parent?: MessageBlock; child: MessageBlock } = inRoom
        ? {
            child: {
              kind: "handoff",
              fromBotId: run.botId,
              toBotId: child.botId,
              text: input.message,
              reportBack: true,
            },
          }
        : {
            parent: {
              kind: "bot_message_sent",
              toBotId: child.botId,
              toBotName: child.name,
              text: input.message,
              intent: "request",
            },
            child: {
              kind: "bot_message_received",
              fromBotId: run.botId,
              fromBotName: input.senderName,
              text: input.message,
              intent: "request",
              ...(input.recruiterWords?.trim()
                ? { recruiterWords: input.recruiterWords.trim() }
                : {}),
            },
          };
      const echo = shown.parent
        ? await createThreadMessageInTransaction(tx, {
            threadId: run.threadId,
            role: "bot",
            blocks: [shown.parent],
            botId: run.botId,
            runId: run.id,
            markUnread: false,
          })
        : undefined;
      const childBlock: MessageBlock =
        shown.child.kind === "bot_message_received" && echo
          ? { ...shown.child, returnToMessageId: echo.id, returnThreadId: run.threadId }
          : shown.child;
      const blocks = [childBlock, ...(inRoom ? [] : (input.recruiterFiles ?? []))];
      const request = await createThreadMessageInTransaction(tx, {
        threadId: child.threadId,
        role: inRoom ? "bot" : "user",
        blocks,
        ...(inRoom ? { botId: run.botId, runId: run.id } : {}),
        clientNonce: nonce,
      });
      let jobId: string;
      if ("steer" in prepared) {
        jobId = prepared.steer;
        await tx.childJob.update({
          where: { id: jobId },
          data: { messageIds: { push: request.id } },
        });
      } else {
        jobId = randomUUID();
        await tx.childJob.create({
          data: {
            id: jobId,
            spaceId: run.spaceId,
            userId: run.userId,
            parentThreadId: run.threadId,
            parentBotId: run.botId,
            parentJobId: prepared.parentJobId,
            childThreadId: child.threadId,
            childBotId: child.botId,
            messageIds: [request.id],
            requestSeq: request.seq,
            depth: prepared.depth,
          },
        });
      }
      // Workloop agent{agent_id,message}: the child's lane takes it into the running turn, or
      // starts the next turn with it.
      const submitted = await submitConversationInput(
        tx,
        { spaceId: run.spaceId, userId: run.userId, threadId: child.threadId, botId: child.botId },
        {
          kind: "message",
          trigger: inRoom ? "follow_up" : "bot_message",
          messageId: request.id,
          payload: {
            text: `${"steer" in prepared ? "More for job" : "Job"} ${jobId} from ${input.senderName}. When it ends, your last reply in it goes to ${input.senderName} once.\n\n${input.message}`,
            internal: true,
          },
        },
      );
      const seqs: [string, number][] = [
        [
          child.threadId,
          (
            await appendEventInTransaction(tx, {
              spaceId: run.spaceId,
              threadId: child.threadId,
              botId: inRoom ? run.botId : child.botId,
              type: inRoom ? "group.handoff" : "thread.message.created",
              ...(inRoom ? { runId: run.id } : {}),
              payload: inRoom
                ? {
                    messageId: request.id,
                    fromBotId: run.botId,
                    toBotId: child.botId,
                    text: input.message,
                  }
                : { messageId: request.id, role: "user", blocks },
            })
          ).seq,
        ],
      ];
      if (echo && shown.parent)
        seqs.push([
          run.threadId,
          (
            await appendEventInTransaction(tx, {
              spaceId: run.spaceId,
              threadId: run.threadId,
              botId: run.botId,
              type: "thread.message.created",
              runId: run.id,
              payload: { messageId: echo.id, role: "bot", blocks: [shown.parent] },
            })
          ).seq,
        ]);
      if (inRoom && target.groupId) await touchGroupUpdatedAt(tx, target.groupId);
      return {
        jobId,
        steered: "steer" in prepared,
        sessionId: submitted.sessionId,
        seqs,
      };
    }),
  ).catch(async (error: unknown): Promise<Committed> => {
    // A concurrent retry won the unique (thread, nonce): it is delivered.
    if (!isUniqueConflict(error)) throw error;
    const winner = await deps.prisma.message.findUnique({
      where: { threadId_clientNonce: { threadId: child.threadId, clientNonce: nonce } },
      select: { id: true },
    });
    if (!winner) throw error;
    return { replayed: winner.id };
  });
  if ("replayed" in committed) return replay(committed.replayed);
  if ("error" in committed) return { error: committed.error };
  for (const [threadId, seq] of committed.seqs)
    await deps.events.notify(threadId, seq).catch((error) => {
      getLogger().error("child job notification", error);
    });
  await deps.events.wakeSessions([committed.sessionId]);
  return {
    ok: true,
    jobId: committed.jobId,
    status: "running",
    ...(committed.steered ? { steered: true as const } : {}),
  };
}

const isUniqueConflict = (error: unknown) =>
  Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");

/** After a run's terminal row is written: end the open jobs of its conversation that finished. */
export async function returnChildJob(deps: Deps, runId: string): Promise<void> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { threadId: true, status: true },
  });
  if (run && ENDED.includes(run.status)) await returnChildJobs(deps, run.threadId);
}

/** Ends every open job given into this conversation once nothing more runs there. */
export async function returnChildJobs(deps: Deps, threadId: string): Promise<void> {
  const jobs = await deps.prisma.childJob.findMany({
    where: { childThreadId: threadId, endedAt: null, ...recent() },
    // Deepest first: a job whose own sub-job is still open is not finished.
    orderBy: { createdAt: "desc" },
  });
  for (const job of jobs) {
    if (await working(deps.prisma, threadId)) return;
    if (await deps.prisma.childJob.count({ where: { parentJobId: job.id, endedAt: null } }))
      continue;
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

type Job = Awaited<ReturnType<PrismaClient["childJob"]["findMany"]>>[number];

/** Match the request or its recorded steer, never a later turn in the same chat. */
async function jobEnd(prisma: PrismaClient, job: Job) {
  const child = {
    userId: job.userId,
    spaceId: job.spaceId,
    threadId: job.childThreadId,
    botId: job.childBotId,
  };
  const deliveries = await prisma.sessionInput.findMany({
    where: { session: child, messageId: { in: job.messageIds }, operationId: { not: null } },
    select: { operationId: true },
  });
  const ended = await prisma.run.findFirst({
    where: {
      ...child,
      status: { in: ENDED },
      OR: [
        { sourceMessageId: { in: job.messageIds } },
        { id: { in: deliveries.flatMap(({ operationId }) => operationId ? [operationId] : []) } },
      ],
    },
    orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true, botId: true, status: true, error: true, bot: { select: { name: true } } },
  });
  if (!ended) return undefined;
  if (ended.status !== "completed")
    return {
      run: ended,
      status: ended.status === "failed" ? "failed" : "stopped",
      detail:
        ended.status === "failed"
          ? (ended.error ?? "the run failed")
          : ended.error === STOPPED_TURN || !ended.error
            ? "the person stopped it"
            : ended.error,
      answer: "",
    };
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
      botId: job.childBotId,
      runId: ended.id,
    },
    orderBy: { seq: "desc" },
    select: { blocks: true },
  });
  const blocks = Array.isArray(reply?.blocks) ? (reply.blocks as MessageBlock[]) : [];
  const answer = blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
  return { run: ended, status: "completed", detail: "", answer };
}

async function deliver(deps: Deps, job: Job): Promise<void> {
  const { prisma } = deps;
  const end = await jobEnd(prisma, job);
  if (!end) return;
  const inRoom = job.childThreadId === job.parentThreadId;
  const owner = await prisma.thread.findFirst({
    where: { id: job.childThreadId, spaceId: job.spaceId, userId: job.userId },
    select: { groupId: true, group: { select: { name: true } } },
  });
  const childName = !inRoom && owner?.group ? `${owner.group.name} team` : end.run.bot.name;
  const completed = end.status === "completed";
  // Facts only, as Workloop's end steer: the job, how it ended and its output.
  const text = [
    completed
      ? `Job ${job.id} (${childName}) ended: completed.`
      : `Job ${job.id} (${childName}) ended: ${end.status} (${end.detail.slice(0, 300)}).`,
    ...(completed
      ? [
          end.answer
            ? `The child’s reply for this job:\n${end.answer}`
            : "No reply was recorded for this job.",
        ]
      : []),
  ]
    .join("\n\n")
    .slice(0, 8_000);
  const nonce = `child-job:${job.id}`;
  const block: MessageBlock = inRoom
    ? {
        kind: "handoff",
        fromBotId: end.run.botId,
        toBotId: job.parentBotId,
        text,
        report: completed ? "completed" : "failed",
      }
    : {
        kind: "bot_message_received",
        fromBotId: end.run.botId,
        fromBotName: childName,
        text,
        intent: completed ? "result" : "status",
      };
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await lockConversationPair(tx, [job.childThreadId, job.parentThreadId]);
      // Exactly once: the job ends here, or another return already ended it.
      const claimed = await tx.childJob.updateMany({
        where: { id: job.id, endedAt: null },
        data: { endedAt: new Date(), status: end.status, output: end.answer || null },
      });
      if (claimed.count === 0) return null;
      const parentThere = await tx.bot.findFirst({
        where: { id: job.parentBotId, spaceId: job.spaceId, archivedAt: null },
        select: { id: true },
      });
      if (!parentThere) return null;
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
          payload: { text, internal: true, wakeKey: nonce },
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
    if (isUniqueConflict(error)) return null;
    throw error;
  });
  if (!committed) return;
  await deps.events.notify(job.parentThreadId, committed.seq).catch((error) => {
    getLogger().error("child job return notification", error);
  });
  if (committed.sessionId) await deps.events.wakeSessions([committed.sessionId]);
}
