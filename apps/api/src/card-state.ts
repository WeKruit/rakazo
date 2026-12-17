import type { MessageBlock, ProductEvent } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, closeEndedAsks, isRunTerminalEvent } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { threadWorkBlock } from "./thread-presentation.js";

type MessageDb = PrismaClient | Prisma.TransactionClient;
type Card = { id: string; runId?: string | null; blocks: MessageBlock[] };

const LIVE_RUN_STATUSES: ReadonlySet<string> = new Set(ACTIVE_RUN_STATUSES);

const holdsAsk = (blocks: readonly MessageBlock[]) =>
  blocks.some((block) => block.kind === "ask" && block.status !== "answered");

/**
 * Each card's state as the server serves it, so every client renders the field and none derives it
 * from run status (Workloop §10.4: a yielded card's state comes from the log; Agent SDK
 * `canUseTool`: the paused call owns the card, the UI only shows it). A card is open while its run
 * is live and closed once the run ended; a connect card stays open until a sign-in finishes.
 */
export async function serveCardState<T extends Card>(
  prisma: MessageDb,
  messages: readonly T[],
): Promise<T[]> {
  const runIds = [
    ...new Set(
      messages.flatMap((message) =>
        message.runId && holdsAsk(message.blocks) ? [message.runId] : [],
      ),
    ),
  ];
  if (!runIds.length) return [...messages];
  const runs = await prisma.run.findMany({
    where: { id: { in: runIds } },
    select: { id: true, status: true },
  });
  const live = new Set(
    runs.filter((run) => LIVE_RUN_STATUSES.has(run.status)).map((run) => run.id),
  );
  return messages.map((message) =>
    message.runId && runIds.includes(message.runId)
      ? { ...message, blocks: closeEndedAsks(message.blocks, live.has(message.runId)) }
      : message,
  );
}

/**
 * A run's end carries the cards it closed (`closedCards`), so a client already showing them open
 * updates them from the server's state in the same event.
 */
export async function serveRunEndCards(
  prisma: MessageDb,
  event: ProductEvent,
): Promise<ProductEvent> {
  if (!isRunTerminalEvent(event) || !event.runId) return event;
  const rows = await prisma.message.findMany({
    where: {
      threadId: event.threadId,
      runId: event.runId,
      role: "bot",
      blocks: { array_contains: [{ kind: "ask" }] },
    },
    select: { id: true, blocks: true },
  });
  const closedCards = rows.flatMap((row) => {
    const parsed = MessageBlockSchema.array().safeParse(row.blocks);
    if (!parsed.success || !holdsAsk(parsed.data)) return [];
    const blocks = closeEndedAsks(parsed.data, false);
    return JSON.stringify(blocks) === JSON.stringify(parsed.data)
      ? []
      : [{ messageId: row.id, blocks: blocks.map(threadWorkBlock) }];
  });
  return closedCards.length ? { ...event, payload: { ...event.payload, closedCards } } : event;
}
