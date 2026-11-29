import type { MessageBlock } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  botMessageContext,
  botMessageHopExhausted,
  buildBotMessageWakePrompt,
  nextBotMessageHop,
  resolveBotAddress,
} from "@rakazo/core";
import {
  appendEventInTransaction,
  cancelRunsInTransaction,
  conversationWork,
  countRecruitingPeopleFoundSince,
  createThreadMessageInTransaction,
  lockConversationPair,
  type PrismaClient,
  submitConversationInput,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ExecutorDeps } from "./executor.js";
import { roundListedNotRecorded } from "./recruiting-round-check.js";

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
 * the agent's own. Its result comes back once through child-jobs.ts.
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

  const sourceContext = await loadBotMessageContext(deps.prisma, run.sourceMessageId);
  const intent = "request";
  const hop = nextBotMessageHop(sourceContext?.hop);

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
  const replayed = () =>
    ({
      ok: true as const,
      botId: target.id,
      name: targetName,
      delivered: message,
      replayed: true as const,
      note: `Already sent to ${targetName} in this turn; it was not sent again.`,
    }) as const;

  if (botMessageHopExhausted(hop)) {
    // A delivery made before is no new hop (branch play 11-28, candidate-long-conversation: a
    // recruiter message given again at hop 7 read as "not delivered", though the role had it).
    const delivered =
      deliveryKey &&
      (await deps.prisma.message.findUnique({
        where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
        select: { id: true },
      }));
    if (delivered) return replayed();
    return {
      ok: false as const,
      error: "Not sent: this chain reached its bot-to-bot message limit.",
    };
  }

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
        working: boolean;
      }
    | {
        ok: false;
        error: string;
      }
    | {
        ok: true;
        replayed: true;
      };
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
          if (already) return { ok: true as const, replayed: true as const };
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
          hop,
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
        // Staging 11-14: Kruit passed each "where is it?" on as its own request while the team
        // worked, and they ran one after another behind it, each redoing the round. A newer
        // request from the same conversation replaces one not yet started; that turn still sees
        // the older request in the conversation.
        const superseded = crossThread
          ? await tx.run.findMany({
              where: {
                threadId: targetThreadId,
                botId: target.id,
                trigger: "bot_message",
                status: "queued",
                sourceMessage: {
                  is: {
                    blocks: {
                      array_contains: [
                        { kind: "bot_message_received", returnThreadId: run.threadId },
                      ],
                    },
                  },
                },
              },
              select: { id: true, taskId: true },
            })
          : [];
        if (superseded.length) {
          await cancelRunsInTransaction(tx, superseded, new Date());
          for (const stale of superseded)
            await appendEventInTransaction(tx, {
              spaceId: run.spaceId,
              threadId: targetThreadId,
              botId: target.id,
              type: "run.cancelled",
              runId: stale.id,
              payload: { reason: "superseded" },
            });
        }
        // Staging 11-14: asked "where are they?" while the team was still searching, Kruit read
        // the role's status, saw no new round and told the recruiter the search had not started.
        const working = crossThread
          ? await teamWorkingFor(tx, { threadId: targetThreadId, returnThreadId: run.threadId })
          : null;
        // Staging 11-15: "where are the new ones?" queued behind the round it asked about, then
        // ran a second paid search after that round was shown. A request from the same
        // conversation goes to the session of the agent doing that work, like a person's message:
        // its lane steers it into the running turn, or starts the next turn with it.
        const recipientBotId = working?.botId ?? target.id;
        const submitted = await submitConversationInput(
          tx,
          {
            spaceId: run.spaceId,
            userId: run.userId,
            threadId: targetThreadId,
            botId: recipientBotId,
          },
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
          botId: recipientBotId,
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
          working: Boolean(working),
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
      if (winner) return replayed();
    }
    throw error;
  }
  if ("replayed" in committed) return replayed();
  if (!committed.ok) return committed;

  await deps.events.notify(targetThreadId, committed.targetEventSeq).catch((error) => {
    getLogger().error("bot message realtime notification", error);
  });
  await deps.events.notify(run.threadId, committed.senderEventSeq).catch((error) => {
    getLogger().error("bot message sender echo notification", error);
  });
  await deps.events.wakeSessions([committed.sessionId]);
  const progress = committed.working
    ? await teamProgress(deps.prisma, {
        threadId: targetThreadId,
        returnThreadId: run.threadId,
      }).catch(() => null)
    : null;
  return {
    ok: true as const,
    botId: target.id,
    name: targetName,
    delivered: message,
    note: progress
      ? `${progress.note} This message reaches that work now and is answered there.`
      : `Given to ${targetName}; its result comes back here once, when that work ends.`,
  };
}

/**
 * The role team's turn still working on a request sent from the given conversation, if any: read
 * from the conversation's one list of live work.
 */
export async function teamWorkingFor(
  prisma: Parameters<typeof conversationWork>[0],
  input: {
    threadId: string;
    returnThreadId: string;
    /** A turn requeued after a follow-up was steered into it is still on the request. */
    queued?: boolean;
  },
): Promise<{
  id: string;
  botId: string;
  createdAt: Date;
  startedAt: Date | null;
  bot: { name: string };
} | null> {
  const statuses = input.queued ? ["queued", "leased", "running"] : ["leased", "running"];
  const turn = (await conversationWork(prisma, input.threadId)).turns
    .filter(
      (run) =>
        statuses.includes(run.status) &&
        ((run.trigger === "bot_message" && run.returnThreadId === input.returnThreadId) ||
          // The teammate the work was handed to: with one lane per agent, a request that missed
          // it would start a second turn beside it instead of steering the one doing the work.
          run.trigger === "follow_up"),
    )
    .at(-1);
  return turn
    ? {
        id: turn.id,
        botId: turn.botId,
        createdAt: turn.createdAt,
        startedAt: turn.startedAt,
        bot: { name: turn.bot.name },
      }
    : null;
}

/**
 * What the role team is doing on a request from the given conversation, with live numbers, so a
 * "where are they?" is answered with progress instead of "still in progress".
 */
export async function teamProgress(
  prisma: PrismaClient,
  input: { threadId: string; returnThreadId: string; roleId?: string },
): Promise<{ name: string; minutes: number; peopleFound: number; note: string } | null> {
  // Staging 11-15: a follow-up requeued the team's turn for 50 s, and in between Kruit listed
  // three pages of unchecked people from Results.
  const working = await teamWorkingFor(prisma, { ...input, queued: true });
  if (!working) {
    // fosp 11-22 (352978a2): the team's turn had ended while its people were still being checked,
    // so Kruit read the record, saw nothing new and said "0 new" three times. A finished turn
    // whose answer has not come back yet is still the team working on the request.
    const pending = await prisma.run.findFirst({
      where: {
        threadId: input.threadId,
        trigger: "bot_message",
        status: "completed",
        botOutcomeReturnedAt: null,
        sourceMessage: {
          is: {
            blocks: {
              array_contains: [
                { kind: "bot_message_received", returnThreadId: input.returnThreadId },
              ],
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, bot: { select: { name: true } } },
    });
    if (!pending) return null;
    const minutes = Math.max(0, Math.round((Date.now() - pending.createdAt.getTime()) / 60_000));
    return {
      name: pending.bot.name,
      minutes,
      peopleFound: 0,
      note: `The team has searched for the recruiter's request (${minutes < 1 ? "under a minute" : `${minutes} min`} ago) and the people it found are being checked against the requirements; the result shows in the role's conversation.`,
    };
  }
  const since = working.startedAt ?? working.createdAt;
  const roleId =
    input.roleId ??
    (
      await prisma.thread.findUnique({
        where: { id: input.threadId },
        select: { activeRecruitingRoleId: true },
      })
    )?.activeRecruitingRoleId;
  const [peopleFound, recorded] = roleId
    ? await Promise.all([
        countRecruitingPeopleFoundSince(prisma, { roleId, since }),
        // Staging 11-15: the team kept working after recording round 2, and Kruit said the new
        // ten were not finalized a minute after they were shown.
        Promise.resolve()
          .then(() =>
            prisma.recruitingCalibrationRound.findFirst({
              where: { roleId, createdAt: { gte: since } },
              orderBy: { round: "desc" },
              select: { round: true },
            }),
          )
          .catch(() => null),
      ])
    : [0, null];
  // Staging 11-15: listed in the role's chat 23 s before its record was written, the new round
  // read as "not ready" in between.
  const listed =
    roleId && !recorded
      ? await Promise.resolve()
          .then(() => roundListedNotRecorded(prisma, { roleId, after: since.toISOString() }))
          .catch(() => false)
      : false;
  const minutes = Math.max(0, Math.round((Date.now() - since.getTime()) / 60_000));
  const started = minutes < 1 ? "under a minute" : `${minutes} min`;
  // fr/fosp 11-20: "found 35 so far, with 43 saved overall" was stale a minute later and read as
  // people the recruiter would get ("我只要20个"), so the note gives only time.
  return {
    name: working.bot.name,
    minutes,
    peopleFound,
    // Staging 11-15: asked twice to "just show me the new ten" mid-round, Kruit only repeated the
    // count; the people found so far can be listed, marked as not yet reviewed.
    note: listed
      ? `The next round is being posted in the role's conversation right now.`
      : recorded
        ? `Round ${recorded.round} is recorded and shown in the role's conversation; ${working.bot.name} is still working on the rest of the recruiter's request (${started}).`
        : `${working.bot.name} has been working on the recruiter's request for ${started}; its rounds show in the role's conversation.`,
  };
}

function isUniqueConstraintError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}
