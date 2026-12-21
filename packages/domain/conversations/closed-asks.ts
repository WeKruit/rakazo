import { isDeepStrictEqual } from "node:util";
import type { AskAnswer, MessageBlock } from "@rakazo/contracts";
import { MailReplySendAnswerSchema, MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import type { ClosedAskAnswer } from "@rakazo/core";
import { closedAskAnswer, connectCardOpen, isApprovalAskBlock, isOpenAskBlock } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { appendEventInTransaction } from "./events.js";

/**
 * Close every card a run is still waiting on, so web, mobile and the agent history all read the
 * card as no longer waiting. The caller holds the thread lock and has already ended the run.
 */
export async function closeRunAsksInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    runId: string;
    cancelIntendedApprovals?: boolean;
  },
): Promise<number> {
  const messages = await tx.message.findMany({
    where: { threadId: input.threadId, runId: input.runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  let closed = 0;
  for (const message of messages) {
    const parsed = MessageBlockSchema.array().safeParse(message.blocks);
    if (!parsed.success || !parsed.data.some(waitedOn)) continue;
    if (input.cancelIntendedApprovals) {
      const ids = parsed.data.flatMap((block) =>
        block.kind === "ask" && waitedOn(block) && block.approvalEffectId
          ? [block.approvalEffectId]
          : [],
      );
      if (ids.length)
        await tx.externalEffect.updateMany({
          where: {
            id: { in: ids },
            spaceId: input.spaceId,
            runId: input.runId,
            status: "intended",
          },
          data: { status: "cancelled" },
        });
    }
    const blocks = parsed.data.map((block) =>
      waitedOn(block) && block.kind === "ask"
        ? { ...block, status: "expired" as const }
        : block,
    );
    await tx.message.update({ where: { id: message.id }, data: { blocks } });
    await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "thread.message.updated",
      runId: input.runId,
      allowCancelledRun: true,
      payload: { messageId: message.id, role: "bot", blocks },
    });
    closed += 1;
  }
  return closed;
}

/** An open card its run waits on; a held-open question outlives the run that posted it. */
function waitedOn(block: MessageBlock): boolean {
  return isOpenAskBlock(block) && !(block.kind === "ask" && block.heldOpen);
}

export type QuestionResolution =
  | { messageId: string; cardIds: readonly string[]; superseded?: readonly string[] }
  | { peerRunId: string; cardIds: readonly []; superseded: readonly string[] };

/** Only a recruiter's message can answer a card. A role report can retire its own open questions. */
export async function answerHeldOpenQuestions(
  prisma: Pick<PrismaClient, "$transaction">,
  key: { spaceId: string; threadId: string },
  input: QuestionResolution,
): Promise<number | null> {
  const superseded = new Set<string>(input.superseded);
  for (const id of input.cardIds) superseded.delete(id);
  if (!input.cardIds.length && !superseded.size) return null;
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${key.threadId} FOR NO KEY UPDATE`;
    const peer = "peerRunId" in input;
    const typed = peer ? null : await tx.message.findFirst({
      where: { id: input.messageId, threadId: key.threadId, role: "user" },
      select: { blocks: true },
    });
    const typedBlocks = typed ? MessageBlockSchema.array().safeParse(typed.blocks) : null;
    const text = typedBlocks?.success
      ? typedBlocks.data
          .flatMap((block) => (block.kind === "text" && block.text.trim() ? [block.text.trim()] : []))
          .join("\n\n")
      : "";
    if (!text && !superseded.size) return null;
    // recordSupervisorInput journals the verified sender. The live run uses the native prompt
    // as its ID before delivery writes operationId. Never infer the sender from report text.
    const ids = peer ? (await tx.$queryRaw<{ id: string }[]>`
      SELECT m.id FROM messages m
      JOIN conversation_sessions s ON s."threadId"=m."threadId" AND s."botId"=m."botId"
      JOIN runs r ON r.id=${input.peerRunId} AND r."threadId"=s."threadId" AND r."botId"=s."botId"
        AND r."spaceId"=s."spaceId" AND r."userId"=s."userId" AND r.trigger='bot_message' AND r.status='running'
      JOIN session_inputs posted ON posted."sessionId"=s.id AND posted."operationId"=m."runId"
        AND posted.payload#>>'{nativePeer,prompt}'=m."runId"
      JOIN session_inputs report ON report."sessionId"=s.id AND report.seq>posted.seq
        AND report.payload#>>'{nativePeer,prompt}'=r.id
        AND report.payload#>>'{nativePeer,sender}'=posted.payload#>>'{nativePeer,sender}'
      WHERE s."spaceId"=${key.spaceId} AND s."threadId"=${key.threadId} AND m.id=ANY(${[...superseded]}::text[])
        AND report.kind='followUp' AND posted.kind='followUp'
        AND report.trigger='bot_message' AND posted.trigger='bot_message'
        AND report.payload#>>'{nativePeer,sender}' LIKE 'role-%'`).map(row => row.id)
      : [...input.cardIds, ...superseded];
    const cards = await tx.message.findMany({
      where: {
        id: { in: ids },
        threadId: key.threadId,
        role: "bot",
        blocks: { array_contains: [{ kind: "ask", heldOpen: true, status: "pending" }] },
      },
      select: { id: true, botId: true, runId: true, blocks: true },
    });
    let seq: number | null = null;
    for (const card of cards) {
      const parsed = MessageBlockSchema.array().safeParse(card.blocks);
      if (!parsed.success || !card.botId) continue;
      let changed = false;
      const blocks: MessageBlock[] = parsed.data.map((block) => {
        if (block.kind !== "ask" || !block.heldOpen || !isOpenAskBlock(block)) return block;
        if (peer && (block.approvalEffectId || block.mailReply || block.connection || block.credential ||
          block.input || block.requestedSchema || block.answerTarget || !block.actions?.length)) return block;
        if (superseded.has(card.id)) {
          changed = true;
          return { ...block, status: "expired" as const };
        }
        if (!text) return block;
        const answer = closedAskAnswer(block, text);
        if (!answer) return block;
        changed = true;
        return { ...block, status: "answered" as const, answer: answer.recorded, answeredInChat: true as const };
      });
      if (!changed) continue;
      await tx.message.update({ where: { id: card.id }, data: { blocks } });
      seq = (
        await appendEventInTransaction(tx, {
          spaceId: key.spaceId,
          threadId: key.threadId,
          botId: card.botId,
          type: "thread.message.updated",
          runId: card.runId ?? undefined,
          allowCancelledRun: true,
          payload: { messageId: card.id, role: "bot", blocks },
        })
      ).seq;
    }
    return seq;
  });
}

/**
 * A message typed while the agent's cards wait answers them (session-host.ts
 * `messageAnswersCards`; Claude Code AskUserQuestion takes typed text as the answer): each waiting
 * question whose tool call took those words records them for web, mobile and history.
 * A send card keeps waiting for its press (send-confirmation.ts); a secret or connect card never
 * takes chat text. The card records the words the recruiter typed in that message (its text
 * blocks); the agent's input text also carries UI context written for the model. Returns the last
 * event's seq, or null when no card changed.
 */
export async function recordTypedCardAnswers(
  prisma: Pick<PrismaClient, "$transaction">,
  key: { spaceId: string; threadId: string; botId: string },
  input: { text: string; toolCallIds: readonly string[]; messageId?: string },
): Promise<number | null> {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${key.threadId} FOR NO KEY UPDATE`;
    const typed = input.messageId
      ? await tx.message.findFirst({
          where: { id: input.messageId, threadId: key.threadId, role: "user" },
          select: { blocks: true },
        })
      : null;
    const typedBlocks = typed ? MessageBlockSchema.array().safeParse(typed.blocks) : null;
    const words = typedBlocks?.success
      ? typedBlocks.data
          .flatMap((block) => (block.kind === "text" && block.text.trim() ? [block.text.trim()] : []))
          .join("\n\n")
      : "";
    const text = words || input.text;
    const waiting = await tx.run.findMany({
      where: { threadId: key.threadId, botId: key.botId, status: "waiting_input" },
      select: { id: true },
    });
    if (!waiting.length) return null;
    const cards = await tx.message.findMany({
      where: { threadId: key.threadId, runId: { in: waiting.map((run) => run.id) }, role: "bot" },
      select: { id: true, runId: true, blocks: true },
    });
    let seq: number | null = null;
    for (const card of cards) {
      const parsed = MessageBlockSchema.array().safeParse(card.blocks);
      if (!parsed.success) continue;
      let changed = false;
      const blocks: MessageBlock[] = parsed.data.map((block) => {
        if (
          block.kind !== "ask" ||
          !block.toolCallId ||
          !input.toolCallIds.includes(block.toolCallId) ||
          !isOpenAskBlock(block) ||
          block.approvalEffectId ||
          block.mailReply ||
          block.connection
        )
          return block;
        const answer = closedAskAnswer(block, text);
        if (!answer) return block;
        changed = true;
        return {
          ...block,
          status: "answered" as const,
          answer: answer.recorded,
          answeredInChat: true as const,
        };
      });
      if (!changed) continue;
      await tx.message.update({ where: { id: card.id }, data: { blocks } });
      seq = (
        await appendEventInTransaction(tx, {
          spaceId: key.spaceId,
          threadId: key.threadId,
          botId: key.botId,
          type: "thread.message.updated",
          runId: card.runId ?? undefined,
          payload: { messageId: card.id, role: "bot", blocks },
        })
      ).seq;
    }
    return seq;
  });
}

/**
 * Blocks of the cards in a thread that a run is still waiting on. A card left "pending" by a run
 * that already ended (an older stop or expiry) is not waiting for anyone.
 */
export async function waitingCardBlocks(
  tx: Pick<Prisma.TransactionClient, "run" | "message">,
  threadId: string,
): Promise<Prisma.JsonValue[]> {
  const waiting = await tx.run.findMany({
    where: { threadId, status: "waiting_input" },
    select: { id: true },
  });
  if (!waiting.length) return [];
  const cards = await tx.message.findMany({
    where: {
      threadId,
      runId: { in: waiting.map((run) => run.id) },
      role: "bot",
      blocks: { array_contains: [{ kind: "ask", status: "pending" }] },
    },
    orderBy: { seq: "desc" },
    take: 20,
    select: { blocks: true },
  });
  return cards.map((card) => card.blocks);
}

/** The held-open questions of a thread nobody has answered yet, oldest first. */
export async function heldOpenQuestions(
  prisma: Pick<PrismaClient, "message">,
  threadId: string,
): Promise<{ id: string; text: string; postedAt: Date }[]> {
  const cards = await prisma.message.findMany({
    where: {
      threadId,
      role: "bot",
      blocks: { array_contains: [{ kind: "ask", heldOpen: true, status: "pending" }] },
    },
    orderBy: { seq: "asc" },
    take: 10,
    select: { id: true, blocks: true, createdAt: true },
  });
  return cards.flatMap((card) => {
    const parsed = MessageBlockSchema.array().safeParse(card.blocks);
    if (!parsed.success) return [];
    return parsed.data.flatMap((block) =>
      block.kind === "ask" && block.heldOpen && isOpenAskBlock(block)
        ? [{ id: card.id, text: block.text, postedAt: card.createdAt }]
        : [],
    );
  });
}

export interface ClosedAskInput {
  spaceId: string;
  threadId: string;
  runId: string;
  messageId: string;
  answer: AskAnswer;
}

export type ClosedAskTarget = ClosedAskAnswer & {
  botId: string;
  alreadyApplied?: true;
  /** The card's question, for answers sent together with others. */
  question?: string;
};

/**
 * The words of a press the card's paused call could not take, and the agent they go to. Null
 * only for a card that never takes chat text (a secret).
 */
export async function findClosedAskAnswer(
  prisma: Pick<PrismaClient, "message">,
  input: ClosedAskInput,
): Promise<ClosedAskTarget | null> {
  const card = await prisma.message.findFirst({
    where: { id: input.messageId, threadId: input.threadId, runId: input.runId, role: "bot" },
    select: { botId: true, blocks: true },
  });
  const parsed = MessageBlockSchema.array().safeParse(card?.blocks);
  const ask = parsed.success
    ? (closedCardAsk(parsed.data) ?? parsed.data.find((block) => block.kind === "ask"))
    : undefined;
  if (!card?.botId || ask?.kind !== "ask") return null;
  // Only the authenticated connection transaction may attest an OAuth result.
  if (ask.connection) {
    return ask.status === "answered" && ask.answer === input.answer
      ? { botId: card.botId, text: "", recorded: ask.answer!, alreadyApplied: true }
      : null;
  }
  if (isApprovalAskBlock(ask)) {
    // A delivery decision belongs to its card alone. A repeated press only acknowledges its saved decision.
    if (ask.status !== "answered") return null;
    const edit = MailReplySendAnswerSchema.safeParse(input.answer);
    const same =
      edit.success && ask.mailReply
        ? ask.answer === "allow" &&
          edit.data.body === ask.mailReply.body &&
          JSON.stringify(edit.data.cc) === JSON.stringify(ask.mailReply.cc)
        : typeof input.answer === "string" &&
          input.answer === ask.answer &&
          (!ask.mailReply || input.answer === "deny");
    return same
      ? { botId: card.botId, text: "", recorded: ask.answer!, alreadyApplied: true }
      : null;
  }
  const answer = closedAskAnswer(ask, input.answer);
  if (!answer) return null;
  // A retry of this card's saved decision must not become a second recruiter message.
  const alreadyApplied =
    ask.status === "answered" &&
    (ask.formResponse || answer.formResponse
      ? isDeepStrictEqual(structuredClone(ask.formResponse), structuredClone(answer.formResponse))
      : ask.answer === answer.recorded);
  return {
    ...answer,
    botId: card.botId,
    question: ask.text,
    ...(alreadyApplied ? { alreadyApplied: true } : {}),
  };
}

/** Record the answer on the closed card, as a live answer records it. Returns the event seq. */
export async function recordClosedAskAnswer(
  prisma: Pick<PrismaClient, "$transaction">,
  input: Omit<ClosedAskInput, "answer"> & { answer: ClosedAskAnswer },
): Promise<number | null> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR NO KEY UPDATE`;
    const card = await tx.message.findFirst({
      where: { id: input.messageId, threadId: input.threadId, runId: input.runId, role: "bot" },
      select: { id: true, botId: true, blocks: true },
    });
    const parsed = MessageBlockSchema.array().safeParse(card?.blocks);
    const ask = parsed.success ? closedCardAsk(parsed.data) : null;
    if (!card?.botId || !parsed.success || !ask || ask.connection) return null;
    const blocks: MessageBlock[] = parsed.data.map((block) =>
      block === ask
        ? {
            ...ask,
            status: "answered" as const,
            answer: input.answer.recorded,
            ...(input.answer.formResponse ? { formResponse: input.answer.formResponse } : {}),
          }
        : block,
    );
    await tx.message.update({ where: { id: card.id }, data: { blocks } });
    return appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: card.botId,
      type: "thread.message.updated",
      runId: input.runId,
      allowCancelledRun: true,
      payload: { messageId: card.id, role: "bot", blocks },
    });
  });
  return committed?.seq ?? null;
}

/**
 * The card's unanswered ask, whether its wait expired or the run simply ended, or a connect card
 * not signed in yet.
 */
function closedCardAsk(blocks: readonly MessageBlock[]) {
  const ask = blocks.find(
    (block) => block.kind === "ask" && (block.status !== "answered" || connectCardOpen(block)),
  );
  return ask?.kind === "ask" ? ask : null;
}
