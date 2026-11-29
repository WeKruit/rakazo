import type { MessageBlock } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  botMessageContext,
  buildBotMessageWakePrompt,
  resolveBotAddress,
} from "@rakazo/core";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  lockConversationPair,
  type PrismaClient,
  submitConversationInput,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { jobOfMessage, prepareChildJob, recordChildJob } from "./child-jobs.js";
import type { ExecutorDeps } from "./executor.js";

/**
 * The hop the current run sits at, read back from the message that woke this
 * bot. A run a person started carries no bot message, so it starts at 0.
 */
export async function currentBotMessageHop(
  prisma: PrismaClient,
  sourceMessageId: string | null | undefined,
): Promise<number> {
  if (!sourceMessageId) return 0;
  const source = await prisma.message.findUnique({
    where: { id: sourceMessageId },
    select: { blocks: true },
  });
  const blocks = Array.isArray(source?.blocks) ? (source.blocks as MessageBlock[]) : [];
  return botMessageContext(blocks)?.hop ?? 0;
}

export async function loadBotMessageContext(
  prisma: PrismaClient,
  sourceMessageId: string | null | undefined,
) {
  if (!sourceMessageId) return undefined;
  const source = await prisma.message.findUnique({
    where: { id: sourceMessageId },
    select: { blocks: true },
  });
  return botMessageContext(Array.isArray(source?.blocks) ? (source.blocks as MessageBlock[]) : []);
}

/**
 * Gives a child job to an agent in another conversation (delegate_work): a role's conversation, or
 * the agent's own. The job's end and output come back once through child-jobs.ts.
 */
export async function messageBot(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
    sourceMessageId?: string | null;
  },
  sender: { id: string; name: string },
  input: {
    bot_id?: string;
    confirm_name?: string;
    message: string;
    deliveryKey?: string;
    /**
     * Another conversation of this user that the target bot works in: a team's chat, or the
     * target's own conversation (where an answer returns to a request asked there).
     */
    thread_id?: string;
    /** Names shown for each side when they differ from the bots' own names. */
    sender_label?: string;
    target_label?: string;
    /** The recruiter's own words the message hands over, kept apart from the brief. */
    recruiter_words?: string;
  },
) {
  const message = String(input.message ?? "").trim();
  if (!message) return { ok: false as const, error: "message is required" };
  if (message.length > BOT_MESSAGE_MAX_LENGTH) {
    return {
      ok: false as const,
      error: `message exceeds the ${BOT_MESSAGE_MAX_LENGTH} character limit`,
    };
  }

  const intent = "request";

  const candidates = await deps.prisma.bot.findMany({
    where: { spaceId: run.spaceId, userId: run.userId, archivedAt: null },
    select: { id: true, name: true, title: true, thread: { select: { id: true } } },
  });
  const target = resolveBotAddress(candidates, {
    botId: input.bot_id,
    name: input.confirm_name,
  });
  if (!target) return { ok: false as const, error: "no bot found with that id or name" };
  // The same bot may work in another conversation (Kruit and a role team's coordinator).
  const crossThread = Boolean(input.thread_id && input.thread_id !== run.threadId);
  if (target.id === sender.id && !crossThread)
    return { ok: false as const, error: "a bot cannot message itself" };
  const targetName = input.target_label ?? target.name;
  const senderName = input.sender_label ?? sender.name;
  const addressedThread = input.thread_id
    ? await deps.prisma.thread.findFirst({
        where: {
          id: input.thread_id,
          spaceId: run.spaceId,
          userId: run.userId,
          OR: [
            { group: { archivedAt: null, members: { some: { botId: target.id } } } },
            { botId: target.id },
          ],
        },
        select: { id: true },
      })
    : target.thread;
  if (!addressedThread)
    return { ok: false as const, error: `${targetName} has no chat to deliver to` };
  const targetThreadId = addressedThread.id;

  // A tool call can be re-executed after a lease expiry, so a delivery has to be
  // replayable: without this the recipient is messaged twice and woken twice.
  const deliveryKey = input.deliveryKey ? `bot-message:${input.deliveryKey}` : undefined;
  const replayed = async (messageId: string) => {
    const job = await jobOfMessage(deps.prisma, messageId);
    return {
      ok: true as const,
      botId: target.id,
      name: targetName,
      delivered: message,
      replayed: true as const,
      ...(job ? { jobId: job.id, status: job.endedAt ? job.status : "running" } : {}),
      note: `Already given to ${targetName}; it was not given again.`,
    } as const;
  };

  const wakePrompt = buildBotMessageWakePrompt({
    from: { ...sender, name: senderName },
    text: message,
    intent,
  });
  const outboundBlock: MessageBlock = {
    kind: "bot_message_sent",
    toBotId: target.id,
    toBotName: targetName,
    text: message,
    intent,
  };

  let committed:
    | {
        ok: true;
        sessionId: string;
        targetEventSeq: number;
        senderEventSeq: number;
        jobId: string;
        steered: boolean;
      }
    | { ok: false; error: string }
    | { ok: true; replayed: string };
  try {
    committed = await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        await lockConversationPair(tx, [run.threadId, targetThreadId]);
        // Claim the delivery key inside the transaction so a concurrent retry
        // either sees the winner or loses on the unique (threadId, clientNonce).
        if (deliveryKey) {
          const already = await tx.message.findUnique({
            where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
            select: { id: true },
          });
          if (already) return { ok: true as const, replayed: already.id };
        }

        const senderStillRunning = await tx.run.findFirst({
          where: {
            id: run.id,
            spaceId: run.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            userId: run.userId,
            status: "running",
          },
          select: { id: true },
        });
        if (!senderStillRunning)
          return { ok: false as const, error: "source run is no longer active" };

        // Re-read the target inside the transaction: it can be archived between
        // resolving it above and committing here.
        const stillAddressable = await tx.bot.findFirst({
          where: {
            id: target.id,
            spaceId: run.spaceId,
            userId: run.userId,
            archivedAt: null,
          },
          select: { id: true },
        });
        if (!stillAddressable)
          return { ok: false as const, error: `${targetName} is no longer available` };

        const parent = { threadId: run.threadId, botId: run.botId };
        const child = { threadId: targetThreadId, botId: target.id };
        const prepared = await prepareChildJob(tx, { parent, child, childName: targetName });
        if ("error" in prepared) return { ok: false as const, error: prepared.error };

        // Echo into the sender's chat in the same transaction so a failed notify
        // cannot leave one side delivered and the other blank.
        const outbound = await createThreadMessageInTransaction(tx, {
          threadId: run.threadId,
          role: "bot",
          blocks: [outboundBlock],
          botId: run.botId,
          runId: run.id,
          markUnread: false,
        });
        const inboundBlock: MessageBlock = {
          kind: "bot_message_received",
          fromBotId: sender.id,
          fromBotName: senderName,
          text: message,
          intent,
          returnToMessageId: outbound.id,
          ...(crossThread ? { returnThreadId: run.threadId } : {}),
          ...(input.recruiter_words?.trim()
            ? { recruiterWords: input.recruiter_words.trim() }
            : {}),
        };
        const inbound = await createThreadMessageInTransaction(tx, {
          threadId: targetThreadId,
          role: "user",
          blocks: [inboundBlock],
          clientNonce: deliveryKey,
        });
        const jobId = await recordChildJob(tx, prepared, {
          spaceId: run.spaceId,
          userId: run.userId,
          parent,
          child,
          message: inbound,
        });
        // Workloop agent{agent_id,message}: more work for an open job is steered into it; the
        // child's lane takes it into the running turn, or starts the next turn with it.
        const submitted = await submitConversationInput(
          tx,
          { spaceId: run.spaceId, userId: run.userId, threadId: targetThreadId, botId: target.id },
          {
            kind: "message",
            trigger: "bot_message",
            messageId: inbound.id,
            payload: { text: wakePrompt, internal: true },
          },
        );
        const inboundEvent = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: targetThreadId,
          botId: target.id,
          type: "thread.message.created",
          payload: { messageId: inbound.id, role: "user", blocks: [inboundBlock] },
        });
        const outboundEvent = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          type: "thread.message.created",
          runId: run.id,
          payload: { messageId: outbound.id, role: "bot", blocks: [outboundBlock] },
        });
        return {
          ok: true as const,
          sessionId: submitted.sessionId,
          targetEventSeq: inboundEvent.seq,
          senderEventSeq: outboundEvent.seq,
          jobId,
          steered: "steer" in prepared,
        };
      }),
    );
  } catch (error) {
    // Two concurrent retries can both miss the in-transaction lookup; the
    // loser hits the unique key. Treat that as a successful replay.
    if (deliveryKey && isUniqueConstraintError(error)) {
      const winner = await deps.prisma.message.findUnique({
        where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
        select: { id: true },
      });
      if (winner) return replayed(winner.id);
    }
    throw error;
  }
  if ("replayed" in committed) return replayed(committed.replayed);
  if (!committed.ok) return committed;

  await deps.events.notify(targetThreadId, committed.targetEventSeq).catch((error) => {
    getLogger().error("bot message realtime notification", error);
  });
  await deps.events.notify(run.threadId, committed.senderEventSeq).catch((error) => {
    getLogger().error("bot message sender echo notification", error);
  });
  await deps.events.wakeSessions([committed.sessionId]);
  return {
    ok: true as const,
    botId: target.id,
    name: targetName,
    delivered: message,
    jobId: committed.jobId,
    status: "running" as const,
    ...(committed.steered ? { steered: true as const } : {}),
  };
}

function isUniqueConstraintError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}
