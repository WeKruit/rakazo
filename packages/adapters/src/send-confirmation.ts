import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import { isApprovalAskBlock, toolRequiresApproval } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { appendEventInTransaction } from "@rakazo/db";
import { approvedReplayArgs } from "./approval-effect.js";
import { builtinAgentTools } from "./builtin-tools.js";
import { calendarEvidenceHash } from "./calendar-approval.js";

// Send confirmation (plan step R1): one confirmation per send card. The recruiter confirms by
// pressing the card, or, when the card's paused call already returned with their words, the model
// repeats the same call naming the card and the message or press that confirmed it. Code checks
// only structured facts (who wrote the message, when, where, which arguments, used how often,
// by which run); it never reads the words. References: OpenAI Agents SDK `needsApproval`
// (the approved call runs once, as that call), Claude Code permission prompts (a typed reply
// at the prompt is the person's answer).

/** The argument a send tool takes when it repeats a waiting card's call. */
export const CONFIRMED_BY = "confirmed_by";

export interface CardConfirmation {
  /** The card's effect id, from the card call's result. */
  card: string;
  /** The recruiter's message that confirmed it, when they typed instead of pressing. */
  message?: string;
}

const BUILTIN_TOOL_NAMES = new Set(builtinAgentTools.map((tool) => tool.name));

/** Whether a tool can show a send card, so it is offered the confirmed_by argument. */
export function offersCardConfirmation(tool: Pick<ConnectorTool, "name" | "readOnly">): boolean {
  const viaConnector = !BUILTIN_TOOL_NAMES.has(tool.name);
  return toolRequiresApproval(tool.name, viaConnector, tool.readOnly);
}

export const confirmedByParameter = {
  type: "object",
  description:
    "Only when repeating the call of a send card that is still waiting: the card id from that call's result, and the id of the recruiter's message (from the same result) when they confirmed by writing instead of pressing. A press that reached you as a message carries the card id; give only the card then. The send runs once, exactly as the card showed it.",
  properties: {
    card: { type: "string" },
    message: { type: "string" },
  },
  required: ["card"],
  additionalProperties: false,
} as const;

/** The tool's own arguments, and the confirmation it named, if any. */
export function takeCardConfirmation(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  confirmation?: CardConfirmation;
} {
  if (!Object.hasOwn(args, CONFIRMED_BY)) return { args };
  const { [CONFIRMED_BY]: raw, ...rest } = args;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { args: rest };
  const { card, message } = raw as { card?: unknown; message?: unknown };
  if (typeof card !== "string" || !card) return { args: rest };
  return {
    args: rest,
    confirmation: { card, ...(typeof message === "string" && message ? { message } : {}) },
  };
}

/** The hash a send card saves for the exact request it shows (`approvalEvidenceHash`). */
export function sendRequestHash(request: unknown): string {
  return calendarEvidenceHash(request);
}

/**
 * The request hash a card was shown for: a calendar or scheduling card saves the hash of its
 * evidence, which holds the request hash; every other send card saves the request hash itself.
 */
export function cardRequestHash(
  block: { approvalEvidenceHash?: string | undefined },
  effectResult: unknown,
): string | undefined {
  if (!block.approvalEvidenceHash) return undefined;
  const result =
    effectResult && typeof effectResult === "object" && !Array.isArray(effectResult)
      ? (effectResult as Record<string, unknown>)
      : {};
  const evidence = result.schedulingApprovalEvidence;
  if (evidence === undefined) return block.approvalEvidenceHash;
  if (calendarEvidenceHash(evidence) !== block.approvalEvidenceHash) return undefined;
  const requestHash = (evidence as { requestHash?: unknown } | null)?.requestHash;
  return typeof requestHash === "string" ? requestHash : undefined;
}

/** Recorded on a card's effect when its paused call was answered by a message or a press. */
export interface ConfirmationOffer {
  /** The one run that may use it. */
  runId: string;
  /** The recruiter's typed message, for a card still waiting for its press. */
  messageId?: string;
  /** A press that reached the run as words (the effect is already approved). */
  press?: true;
  /** The whole human message is the new candidate email body, awaiting a fresh card. */
  replacementBody?: true;
  used?: true;
  closed?: true;
}

export function confirmationOffer(result: unknown): ConfirmationOffer | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const offer = (result as { cardConfirmation?: unknown }).cardConfirmation;
  if (!offer || typeof offer !== "object" || Array.isArray(offer)) return undefined;
  const runId = (offer as { runId?: unknown }).runId;
  return typeof runId === "string" ? (offer as ConfirmationOffer) : undefined;
}

function objectResult(result: unknown): Record<string, unknown> {
  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
}

type Store = Pick<PrismaClient, "$transaction">;

export interface Lane {
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
}

/**
 * The cards a typed message or a press answered, offered to the run it started or was steered
 * into: only that run can use the confirmation. With no card ids (a message steered into a live
 * run), the run's own waiting send cards are offered.
 */
export async function offerCardConfirmation(
  prisma: Store,
  lane: Lane,
  offer: {
    runId: string;
    effectIds?: readonly string[];
    messageId?: string;
    press?: boolean;
    replacementBody?: boolean;
  },
): Promise<void> {
  if (!offer.press && !offer.messageId) return;
  await prisma.$transaction(async (tx) => {
    const effects = offer.effectIds
      ? await tx.externalEffect.findMany({
          where: {
            id: { in: [...offer.effectIds] },
            spaceId: lane.spaceId,
            status: offer.press ? "approved" : "intended",
            run: { threadId: lane.threadId, botId: lane.botId, userId: lane.userId },
          },
          select: { id: true, result: true },
        })
      : await tx.externalEffect.findMany({
          where: {
            runId: offer.runId,
            spaceId: lane.spaceId,
            status: "intended",
            run: { threadId: lane.threadId, botId: lane.botId, userId: lane.userId },
          },
          select: { id: true, result: true },
        });
    for (const effect of effects) {
      const cardConfirmation: ConfirmationOffer = {
        runId: offer.runId,
        ...(offer.replacementBody && !offer.press ? { replacementBody: true as const } : {}),
        ...(offer.press ? { press: true as const } : { messageId: offer.messageId! }),
      };
      await tx.externalEffect.updateMany({
        where: { id: effect.id, status: offer.press ? "approved" : "intended" },
        data: { result: { ...objectResult(effect.result), cardConfirmation } as never },
      });
    }
  });
}

export type ConfirmedEffect = {
  id: string;
  idempotencyKey: string;
  kind: string;
  status: string;
  request: Prisma.JsonValue;
  result: Prisma.JsonValue;
};

export type ConfirmationRefusal =
  | "no_card"
  | "not_offered"
  | "other_run"
  | "used"
  | "other_tool"
  | "arguments_differ"
  | "not_from_recruiter"
  | "before_card"
  | "message_used";

/**
 * Takes a confirmation the model named for this run's repeat of a card's call. On success the
 * card's effect is approved (typed) or kept approved (press), moved to this run and marked used,
 * so it runs through that card's one confirmation path; otherwise nothing changes and the call
 * shows its own card.
 */
export async function adoptCardConfirmation(
  prisma: Store,
  input: Lane & {
    runId: string;
    confirmation: CardConfirmation;
    toolName: string;
    request: unknown;
  },
): Promise<{ effect: ConfirmedEffect } | { refused: ConfirmationRefusal }> {
  return prisma.$transaction(async (tx) => {
    // Same lock order as answering a card: thread, then effect.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM external_effects WHERE id = ${input.confirmation.card} FOR UPDATE`;
    const effect = await tx.externalEffect.findFirst({
      where: {
        id: input.confirmation.card,
        spaceId: input.spaceId,
        run: { threadId: input.threadId, botId: input.botId, userId: input.userId },
      },
      select: {
        id: true,
        idempotencyKey: true,
        kind: true,
        status: true,
        request: true,
        result: true,
      },
    });
    if (!effect) return { refused: "no_card" as const };
    const offer = confirmationOffer(effect.result);
    if (!offer) return { refused: "not_offered" as const };
    if (offer.runId !== input.runId) return { refused: "other_run" as const };
    if (offer.used || offer.closed) return { refused: "used" as const };
    const typed = input.confirmation.message;
    if (typed ? offer.messageId !== typed : !offer.press)
      return { refused: "not_offered" as const };
    if (effect.status !== (typed ? "intended" : "approved")) return { refused: "used" as const };
    if (effect.kind !== input.toolName) return { refused: "other_tool" as const };

    const card = await tx.message.findFirst({
      where: {
        threadId: input.threadId,
        role: "bot",
        blocks: { array_contains: [{ approvalEffectId: effect.id }] },
      },
      select: { id: true, seq: true, runId: true, blocks: true },
    });
    const blocks = MessageBlockSchema.array().safeParse(card?.blocks);
    const ask = blocks.success
      ? blocks.data.find(
          (block): block is Extract<MessageBlock, { kind: "ask" }> =>
            block.kind === "ask" &&
            block.approvalEffectId === effect.id &&
            isApprovalAskBlock(block),
        )
      : undefined;
    if (!card || !ask) return { refused: "no_card" as const };
    const shown = cardRequestHash(ask, effect.result);
    const stored = sendRequestHash(effect.request);
    if (
      !shown ||
      shown !== stored ||
      sendRequestHash(input.request) !== stored ||
      sendRequestHash(approvedReplayArgs(effect.request, "__rakazoCatalogTool")) !==
        sendRequestHash(approvedReplayArgs(input.request, "__rakazoCatalogTool"))
    )
      return { refused: "arguments_differ" as const };

    if (typed) {
      if (ask.status !== "pending") return { refused: "used" as const };
      await tx.$queryRaw`SELECT id FROM messages WHERE id = ${typed} FOR UPDATE`;
      const message = await tx.message.findFirst({
        where: { id: typed, threadId: input.threadId, role: "user", botId: null },
        select: { seq: true, externalTranscriptFor: { select: { id: true } } },
      });
      if (!message || message.externalTranscriptFor)
        return { refused: "not_from_recruiter" as const };
      if (message.seq <= card.seq) return { refused: "before_card" as const };
      const spent = await tx.externalEffect.findFirst({
        where: {
          id: { not: effect.id },
          AND: [
            { result: { path: ["cardConfirmation", "messageId"], equals: typed } },
            { result: { path: ["cardConfirmation", "used"], equals: true } },
          ],
        },
        select: { id: true },
      });
      if (spent) return { refused: "message_used" as const };
    }

    const result = {
      ...objectResult(effect.result),
      cardConfirmation: { ...offer, used: true as const },
    };
    await tx.externalEffect.update({
      where: { id: effect.id },
      data: { status: "approved", runId: input.runId, result: result as never },
    });
    if (typed) {
      const answered = blocks.data!.map((block) =>
        block === ask
          ? {
              ...block,
              status: "answered" as const,
              answer: "allow",
              answeredInChat: true as const,
            }
          : block,
      );
      await tx.message.update({ where: { id: card.id }, data: { blocks: answered } });
      await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.updated",
        runId: input.runId,
        payload: { messageId: card.id, role: "bot", blocks: answered },
      });
      await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        runId: input.runId,
        type: "effect.approval.answered",
        payload: {
          effectId: effect.id,
          approvalEvidenceHash: ask.approvalEvidenceHash!,
          messageId: card.id,
          askIndex: blocks.data!.indexOf(ask),
          answeredByUserId: input.userId,
          answer: "allow",
          requestHash: stored,
        },
      });
    }
    return {
      effect: { ...effect, status: "approved", result: result as Prisma.JsonValue },
    };
  });
}

/**
 * A confirmation its run did not use closes when that run ends: no later run (a wake, a reply
 * check) can send with it, and its card no longer waits. A new card is needed to send.
 */
export async function closeUnusedCardConfirmations(
  prisma: Store,
  lane: Pick<Lane, "spaceId" | "threadId" | "botId">,
  runId: string,
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${lane.threadId} FOR UPDATE`;
    const offered = await tx.externalEffect.findMany({
      where: {
        spaceId: lane.spaceId,
        status: { in: ["intended", "approved"] },
        result: { path: ["cardConfirmation", "runId"], equals: runId },
        run: { threadId: lane.threadId, botId: lane.botId },
      },
      select: { id: true, result: true },
    });
    let closed = 0;
    for (const effect of offered) {
      const offer = confirmationOffer(effect.result);
      if (!offer || offer.used) continue;
      const updated = await tx.externalEffect.updateMany({
        where: { id: effect.id, status: { in: ["intended", "approved"] } },
        data: {
          status: "failed",
          result: {
            ...objectResult(effect.result),
            cardConfirmation: { ...offer, closed: true },
            dispatched: false,
          } as never,
        },
      });
      if (updated.count !== 1) continue;
      closed += 1;
      const card = await tx.message.findFirst({
        where: {
          threadId: lane.threadId,
          role: "bot",
          blocks: { array_contains: [{ approvalEffectId: effect.id, status: "pending" }] },
        },
        select: { id: true, runId: true, blocks: true },
      });
      const blocks = MessageBlockSchema.array().safeParse(card?.blocks);
      if (!card || !blocks.success) continue;
      const expired = blocks.data.map((block) =>
        block.kind === "ask" && block.approvalEffectId === effect.id && block.status === "pending"
          ? { ...block, status: "expired" as const }
          : block,
      );
      await tx.message.update({ where: { id: card.id }, data: { blocks: expired } });
      await appendEventInTransaction(tx, {
        spaceId: lane.spaceId,
        threadId: lane.threadId,
        botId: lane.botId,
        type: "thread.message.updated",
        runId: card.runId ?? runId,
        allowCancelledRun: true,
        payload: { messageId: card.id, role: "bot", blocks: expired },
      });
    }
    return closed;
  });
}
