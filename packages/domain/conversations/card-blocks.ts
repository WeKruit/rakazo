import type { MessageBlock } from "@rakazo/contracts";
import { CALL_CLIENT_NONCE_PREFIX, isBackgroundRunTrigger } from "@rakazo/core";
import {
  createThreadMessageInTransaction,
  type Prisma,
  type PrismaClient,
  withTransactionRetry,
} from "@rakazo/db";
import { appendEventInTransaction, appendEventsInTransaction } from "./events.js";

/** A bot message holding a live card (poll, canvas) that later actions rewrite in place. */
export type CardMessage = {
  id: string;
  threadId: string;
  botId: string | null;
  blocks: MessageBlock[];
  thread: { spaceId: string; userId: string; botId: string | null; groupId: string | null };
};

/**
 * Finds the message whose blocks contain `match` and locks its thread row, which serializes
 * every change to that conversation's cards.
 */
export async function lockedCardMessage(
  tx: Prisma.TransactionClient,
  where: { messageId?: string; threadId?: string; match: Record<string, string> },
): Promise<CardMessage | null> {
  const found = await tx.message.findFirst({
    where: {
      ...(where.messageId ? { id: where.messageId } : {}),
      ...(where.threadId ? { threadId: where.threadId } : {}),
      blocks: { array_contains: [where.match] },
    },
    select: { id: true, threadId: true },
  });
  if (!found) return null;
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${found.threadId} FOR NO KEY UPDATE`;
  const message = await tx.message.findUnique({
    where: { id: found.id },
    select: {
      id: true,
      threadId: true,
      botId: true,
      blocks: true,
      thread: { select: { spaceId: true, userId: true, botId: true, groupId: true } },
    },
  });
  return message ? { ...message, blocks: message.blocks as MessageBlock[] } : null;
}

/** Saves the message's new blocks and tells every open client; returns the event seq. */
export async function rewriteCardMessage(
  tx: Prisma.TransactionClient,
  message: CardMessage,
  blocks: MessageBlock[],
): Promise<number> {
  const botId = message.botId ?? message.thread.botId;
  if (!botId) throw new Error("A live card always belongs to a bot message.");
  await tx.message.update({ where: { id: message.id }, data: { blocks } });
  const event = await appendEventInTransaction(tx, {
    spaceId: message.thread.spaceId,
    threadId: message.threadId,
    botId,
    type: "thread.message.updated",
    payload: { messageId: message.id, role: "bot", blocks },
  });
  return event.seq;
}

/** A client hang-up may already have closed the card. Title it once under the same thread lock. */
export function endVoiceCall(
  prisma: PrismaClient,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    trigger: string;
  },
  { callId, title, farewell }: { callId: string | undefined; title: string; farewell: string },
) {
  const { spaceId, threadId, botId, id: runId } = run;
  const scope = { spaceId, threadId, botId, runId };
  const clientNonce = callId ? `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker` : undefined;
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
      const marker = clientNonce
        ? await tx.message.findUnique({
            where: { threadId_clientNonce: { threadId, clientNonce } },
            select: { id: true, blocks: true },
          })
        : null;
      let messageId = "";
      let blocks: MessageBlock[] = [{ kind: "voice_call", callId, title, farewell }];
      if (marker) {
        const before = Array.isArray(marker.blocks) ? (marker.blocks as MessageBlock[]) : [];
        blocks = before.map((block) =>
          block.kind === "voice_call" && block.callId === callId
            ? { ...block, title, ...(farewell ? { farewell } : {}) }
            : block,
        );
        if (JSON.stringify(blocks) === JSON.stringify(before)) return [];
        await tx.message.update({ where: { id: marker.id }, data: { blocks } });
        messageId = marker.id;
      } else if (!isBackgroundRunTrigger(run.trigger)) {
        const message = await createThreadMessageInTransaction(tx, {
          threadId,
          botId,
          runId,
          role: "bot",
          blocks,
          clientNonce,
          markUnread: true,
        });
        messageId = message.id;
      }
      const ended = {
        ...scope,
        type: "thread.call.ended" as const,
        payload: { botId, threadId, runId, callId, title, farewell, messageId },
      };
      if (!messageId) return [(await appendEventInTransaction(tx, ended)).seq];
      const events = await appendEventsInTransaction(tx, [
        {
          ...scope,
          type: marker ? "thread.message.updated" : "thread.message.created",
          payload: { messageId, role: "bot", blocks, callId },
        },
        ended,
      ]);
      return events.map((event) => event.seq);
    }),
  );
}
