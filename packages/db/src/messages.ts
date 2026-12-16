import type { Actor, MessageBlock } from "@rakazo/contracts";
import {
  MessageBlock as MessageBlockSchema,
  NativeAskAnswerPayloadSchema,
} from "@rakazo/contracts";
import { resolveAskChoice } from "@rakazo/core";
import type { Prisma, PrismaClient } from "./client.js";
import { IsolationError } from "./scope.js";
import { withTransactionRetry } from "./transaction-retry.js";

export const humanMessageInclude = { externalTranscriptFor: { select: { id: true } } } as const;
export type SourceMessage = Prisma.MessageGetPayload<{ include: typeof humanMessageInclude }>;

export function isNativeHumanMessage(message: SourceMessage): boolean {
  return (
    message.role === "user" &&
    message.botId === null &&
    message.externalTranscriptFor === null &&
    Array.isArray(message.blocks) &&
    message.blocks.length > 0 &&
    message.blocks.every(
      (block) =>
        block &&
        typeof block === "object" &&
        "kind" in block &&
        ["text", "file", "image"].includes(String(block.kind)),
    )
  );
}

/** Validate the same native answer chain for single-run and batched snapshot reads. */
export function validateRunHumanSourceRows(
  actor: Actor,
  run: { id: string; botId: string; threadId: string; sourceMessageId?: string | null },
  receipts: readonly Pick<
    Prisma.EventGetPayload<Record<string, never>>,
    "seq" | "type" | "payload"
  >[],
  messages: readonly SourceMessage[],
  options: { continuationOnly?: boolean } = {},
) {
  const choices = receipts.filter((receipt) => receipt.type === "thread.choice");
  const latestPause = receipts.findLast((receipt) => receipt.type !== "thread.choice");
  const latestChoice = choices.at(-1);
  if (options.continuationOnly && latestChoice && !latestPause) throw new IsolationError();
  const currentChoice =
    latestChoice && latestPause && latestChoice.seq > latestPause.seq ? latestChoice : undefined;
  const proofs = choices.map((receipt) => ({
    receipt,
    parsed: NativeAskAnswerPayloadSchema.safeParse(receipt.payload),
  }));
  const byId = new Map(messages.map((message) => [message.id, message]));
  const answeredAsks = proofs.flatMap(({ receipt, parsed }) => {
    if (!parsed.success || parsed.data.answeredByUserId !== actor.userId) return [];
    const proof = parsed.data;
    const card = byId.get(proof.messageId);
    const answer = byId.get(proof.answerMessageId);
    const blocks = MessageBlockSchema.array().safeParse(card?.blocks);
    const ask = blocks.success ? blocks.data[proof.askIndex] : undefined;
    if (
      card?.role !== "bot" ||
      card.runId !== run.id ||
      card.botId !== run.botId ||
      ask?.kind !== "ask" ||
      ask.status !== "answered" ||
      ask.approvalEffectId ||
      ask.input === "secret" ||
      ask.credential ||
      !answer ||
      !isNativeHumanMessage(answer) ||
      answer.seq <= card.seq
    )
      return [];
    const answerBlocks = MessageBlockSchema.array().safeParse(answer.blocks);
    const raw = answerBlocks.success
      ? answerBlocks.data
          .filter((block) => block.kind === "text")
          .map((block) => block.text)
          .join("\n")
      : "";
    if (!raw.trim() || !ask.answer) return [];
    const choice = resolveAskChoice(raw, ask.actions);
    const recorded = resolveAskChoice(ask.answer, ask.actions);
    if (choice || recorded ? choice?.id !== recorded?.id : raw !== ask.answer) return [];
    return [{ card, askIndex: proof.askIndex, answer, receiptSeq: receipt.seq }];
  });
  const current =
    currentChoice && answeredAsks.find((turn) => turn.receiptSeq === currentChoice.seq);
  if (
    currentChoice &&
    (!current || (options.continuationOnly && answeredAsks.length !== choices.length))
  )
    throw new IsolationError();
  return {
    answers: answeredAsks.map((turn) => turn.answer),
    answeredAsks,
    currentAnswer: current?.answer ?? null,
    originalSource: run.sourceMessageId ? (byId.get(run.sourceMessageId) ?? null) : null,
  };
}

/** Native card receipts, rather than text similarity or answer.runId, bind composer fanout answers. */
export async function loadRunHumanSources(
  tx: Prisma.TransactionClient,
  actor: Actor,
  run: { id: string; botId: string; threadId: string; sourceMessageId?: string | null },
  options: { continuationOnly?: boolean } = {},
) {
  const receipts = await tx.event.findMany({
    where: {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      runId: run.id,
      botId: run.botId,
      type: { in: ["thread.choice", "run.waiting_input", "computer.takeover.requested"] },
    },
    orderBy: { seq: "asc" },
  });
  const choices = receipts.filter((receipt) => receipt.type === "thread.choice");
  if (options.continuationOnly && choices.length && choices.length === receipts.length)
    throw new IsolationError();
  const ids = choices.flatMap((receipt) => {
    const parsed = NativeAskAnswerPayloadSchema.safeParse(receipt.payload);
    return parsed.success ? [parsed.data.messageId, parsed.data.answerMessageId] : [];
  });
  if (choices.length && run.sourceMessageId) ids.push(run.sourceMessageId);
  const messages = ids.length
    ? await tx.message.findMany({
        where: { threadId: run.threadId, id: { in: [...new Set(ids)] } },
        include: humanMessageInclude,
      })
    : [];
  return validateRunHumanSourceRows(actor, run, receipts, messages, options);
}

/**
 * The recruiter's own messages the agent took in during this run. Claude Code hands a message
 * typed while a turn runs to the model at its next step and records it in the transcript as a
 * queued_command attachment whose source_uuid is the message's session input; a message folded
 * into the turn's start is a user entry with that input's id. Either way the model read it.
 */
export async function absorbedRecruiterMessages(
  tx: Prisma.TransactionClient,
  run: { id: string; botId: string; threadId: string },
) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT m.id FROM runs r
    JOIN conversation_sessions s ON s."threadId"=r."threadId" AND s."botId"=r."botId"
    JOIN session_inputs i ON i."sessionId"=s.id AND i.kind='message' AND i.trigger='user'
    JOIN messages m ON m.id=i."messageId" AND m."threadId"=r."threadId" AND m.role='user'
    WHERE r.id=${run.id} AND r."threadId"=${run.threadId} AND r."botId"=${run.botId}
      AND EXISTS (SELECT 1 FROM session_entries e
        WHERE e."sessionId"=s.id AND e.type='claude'
          AND e.timestamp >= (extract(epoch FROM r."createdAt") * 1000)::bigint
          AND ((e.body->>'type'='user' AND e.body->>'uuid'=i.id)
            OR (e.body->>'type'='attachment' AND e.body#>>'{attachment,source_uuid}'=i.id)))`;
  if (!rows.length) return [];
  const found = await tx.message.findMany({
    where: { threadId: run.threadId, id: { in: rows.map((row) => row.id) } },
    include: humanMessageInclude,
  });
  return found.filter(isNativeHumanMessage);
}

/** Group turns use channel inputs and their own outputs, never private thread history. */
const RUN_HISTORY_SELECT = {
  id: true,
  threadId: true,
  seq: true,
  role: true,
  botId: true,
  runId: true,
  blocks: true,
  createdAt: true,
  updatedAt: true,
  replyToMessageId: true,
  replyQuote: true,
  clientNonce: true,
  replyTo: { select: { id: true, threadId: true, role: true, botId: true, blocks: true } },
  feedback: { select: { reasons: true, note: true } },
} as const;

function runHistoryWhere(run: { id: string; threadId: string }, channelId?: string) {
  return {
    threadId: run.threadId,
    ...(channelId
      ? {
          OR: [
            {
              role: "user",
              blocks: { array_contains: [{ kind: "channel_message", channelId }] },
            },
            { role: "bot", runId: run.id },
          ],
        }
      : {}),
  };
}

type RunHistoryRow = Awaited<ReturnType<typeof readRunHistory>>[number];
type CachedHistoryRow = { row: RunHistoryRow; replyToUpdatedAt: number | undefined };

function readRunHistory(
  prisma: PrismaClient,
  run: { id: string; threadId: string },
  limit: number,
  channelId?: string,
) {
  return prisma.message.findMany({
    where: runHistoryWhere(run, channelId),
    orderBy: { seq: "desc" },
    take: limit,
    select: RUN_HISTORY_SELECT,
  });
}

/**
 * Recent conversations a worker keeps in memory between runs. A run still asks the database
 * which rows belong in its window (ids and change times only) and re-reads in full only the
 * rows it has not seen or that changed since, so a long conversation is not read again per turn.
 */
export function createRunHistoryCache(maxRows = 20_000) {
  const rows = new Map<string, CachedHistoryRow>();
  const touch = (entry: CachedHistoryRow) => {
    rows.delete(entry.row.id);
    rows.set(entry.row.id, entry);
    while (rows.size > maxRows) rows.delete(rows.keys().next().value!);
  };
  return {
    async load(
      prisma: PrismaClient,
      run: { id: string; threadId: string },
      limit: number,
      channelId?: string,
    ): Promise<RunHistoryRow[]> {
      const window = await prisma.message.findMany({
        where: runHistoryWhere(run, channelId),
        orderBy: { seq: "desc" },
        take: limit,
        select: { id: true, updatedAt: true, replyTo: { select: { updatedAt: true } } },
      });
      // Without change times nothing can be trusted from memory: read the window as before.
      if (window.some((entry) => timeOf(entry.updatedAt) === undefined)) {
        return readRunHistory(prisma, run, limit, channelId);
      }
      const fresh = (entry: (typeof window)[number]) => {
        const kept = rows.get(entry.id);
        return (
          kept &&
          sameTime(kept.row.updatedAt, entry.updatedAt) &&
          // A reply carries its quoted message; re-read it when that message changed.
          (!entry.replyTo || kept.replyToUpdatedAt === timeOf(entry.replyTo.updatedAt))
        );
      };
      const missing = window.filter((entry) => !fresh(entry)).map((entry) => entry.id);
      if (missing.length) {
        const read = await prisma.message.findMany({
          where: { id: { in: missing }, threadId: run.threadId },
          select: {
            ...RUN_HISTORY_SELECT,
            replyTo: { select: { ...RUN_HISTORY_SELECT.replyTo.select, updatedAt: true } },
          },
        });
        for (const { replyTo, ...row } of read) {
          touch({
            row: {
              ...row,
              replyTo: replyTo
                ? {
                    id: replyTo.id,
                    threadId: replyTo.threadId,
                    role: replyTo.role,
                    botId: replyTo.botId,
                    blocks: replyTo.blocks,
                  }
                : null,
            },
            replyToUpdatedAt: timeOf(replyTo?.updatedAt),
          });
        }
      }
      const result: RunHistoryRow[] = [];
      for (const entry of window) {
        const kept = rows.get(entry.id);
        // Deleted between the two reads: the window no longer has it either.
        if (kept) {
          touch(kept);
          result.push(kept.row);
        }
      }
      return result;
    },
  };
}

export type RunHistoryCache = ReturnType<typeof createRunHistoryCache>;

function timeOf(value: unknown): number | undefined {
  return value instanceof Date ? value.getTime() : undefined;
}

function sameTime(a: unknown, b: unknown): boolean {
  const time = timeOf(a);
  return time !== undefined && time === timeOf(b);
}

export function loadRunHistoryMessages(
  prisma: PrismaClient,
  run: { id: string; threadId: string },
  limit: number,
  channelId?: string,
  cache?: RunHistoryCache,
) {
  return cache
    ? cache.load(prisma, run, limit, channelId)
    : readRunHistory(prisma, run, limit, channelId);
}

/** Stable identity of the recruiter's message when Kruit forwards it to a role. */
export const roleSourceNonce = (deliveryKey: string) => "start-role:" + deliveryKey;
export const nativeRecruiterDeliveryKey = (messageId: string) => "sdk-source:" + messageId;
export const nativeRecruiterNoncePrefix = roleSourceNonce(nativeRecruiterDeliveryKey(""));
export function originalRecruiterMessageId(nonce: string | null) {
  return nonce?.startsWith(nativeRecruiterNoncePrefix)
    ? nonce.slice(nativeRecruiterNoncePrefix.length)
    : undefined;
}

export interface CreateThreadMessageInput {
  threadId: string;
  role: "user" | "bot" | "system";
  blocks: MessageBlock[];
  botId?: string;
  replyToMessageId?: string;
  replyQuote?: string;
  runId?: string;
  clientNonce?: string;
  /** The Pi session entry this message projects (run-projection.ts). */
  piEntryId?: string;
  markUnread?: boolean;
  /** Terminal echo after the run is already cancelled. Every other write stays rejected. */
  allowCancelledRun?: boolean;
}

export async function createThreadMessage(prisma: PrismaClient, input: CreateThreadMessageInput) {
  return withTransactionRetry(() =>
    prisma.$transaction((tx: Prisma.TransactionClient) =>
      createThreadMessageInTransaction(tx, input),
    ),
  );
}

export async function createThreadMessageInTransaction(
  tx: Prisma.TransactionClient,
  input: CreateThreadMessageInput,
) {
  const thread = await tx.thread.update({
    where: { id: input.threadId },
    data: {
      nextMessageSeq: { increment: 1 },
      unread: (input.markUnread ?? input.role === "bot") ? true : undefined,
    },
    select: { nextMessageSeq: true },
  });
  await assertRunCanWriteHistory(tx, input.runId, { allowCancelled: input.allowCancelledRun });
  return tx.message.create({
    data: {
      threadId: input.threadId,
      seq: thread.nextMessageSeq - 1,
      role: input.role,
      blocks: input.blocks as Prisma.InputJsonValue,
      botId: input.botId,
      replyToMessageId: input.replyToMessageId,
      replyQuote: input.replyQuote,
      runId: input.runId,
      clientNonce: input.clientNonce,
      piEntryId: input.piEntryId,
    },
  });
}

export class RunHistoryWriteError extends Error {
  constructor() {
    super("Run cannot write thread history");
    this.name = "RunHistoryWriteError";
  }
}

export async function assertRunCanWriteHistory(
  tx: Prisma.TransactionClient,
  runId?: string,
  options?: { allowCancelled?: boolean },
): Promise<{ status: string; startedAt: Date | null } | undefined> {
  if (!runId) return;
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: { status: true, startedAt: true },
  });
  if (!run || (run.status === "cancelled" && !options?.allowCancelled)) {
    throw new RunHistoryWriteError();
  }
  return run;
}

/**
 * run.cancelled is recorded by the path that cancelled the run, after the row
 * already reads cancelled — where the liveness assert above would reject it.
 * The event must name its run (clients key off it) and the row must already be
 * cancelled, so it can never announce a cancellation nothing committed.
 */
export async function assertRunIsCancelled(
  tx: Prisma.TransactionClient,
  runId?: string,
): Promise<void> {
  if (!runId) throw new RunHistoryWriteError();
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: { status: true },
  });
  if (run?.status !== "cancelled") {
    throw new RunHistoryWriteError();
  }
}

/** Whether a message's text blocks contain these exact words of the recruiter. */
export function quotesText(blocks: Prisma.JsonValue, quote: string) {
  return (
    Array.isArray(blocks) &&
    blocks.some(
      (b) =>
        b &&
        typeof b === "object" &&
        "kind" in b &&
        b.kind === "text" &&
        typeof b.text === "string" &&
        b.text.includes(quote),
    )
  );
}
