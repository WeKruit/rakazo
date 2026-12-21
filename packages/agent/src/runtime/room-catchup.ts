import { value } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { MessageBlock } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, closeEndedAsks, isOpenAskBlock } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { loadRunHistoryMessages } from "@rakazo/db";
import { teammateLabel } from "@rakazo/adapters/modules/executor";
import { messageToAgentHistoryText } from "@rakazo/adapters/modules/reply-context";
import {
  formatCompactedSummary,
  LEGACY_HISTORY_WINDOW_SIZE,
  selectCompactedHistory,
} from "./legacy-history.js";

/**
 * The last thread message this session has seen, as Workloop keeps a thread's `SeenCursor`
 * (room_catchup.go, PRD §2.10). Absent on a session that has seen nothing yet.
 */
export const SEEN_SEQ = value<number>("rakazo.catchup", "seenSeq");

/** Workloop's catch-up words (room_catchup.go). */
export const CATCHUP_HEADER =
  "Earlier conversation for reference. The current input follows separately. Preserve prior decisions and permissions at their stated scope. Earlier questions belong to their original tasks; surface one again only when the current request needs that decision and it remains unanswered.";

export interface CatchupKey {
  spaceId: string;
  userId: string;
  threadId: string;
  botId: string;
}

/** One saved thread message, as the run history read returns it. */
export interface CatchupMessage {
  id: string;
  threadId: string;
  seq: number;
  role: string;
  botId: string | null;
  runId: string | null;
  clientNonce?: string | null;
  blocks: unknown;
  createdAt: Date;
  replyToMessageId?: string | null;
  replyQuote?: string | null;
  feedback?: { reasons: string[]; note: string | null } | null;
  replyTo?: {
    id: string;
    threadId: string;
    role: string;
    botId: string | null;
    blocks: unknown;
  } | null;
}

/** The reads a catch-up needs; `prismaCatchupSource` answers them from the thread's rows. */
export interface CatchupSource {
  thread(threadId: string): Promise<{
    nextMessageSeq: number;
    historyCompactionSummary: string | null;
    historyCompactedUpToSeq: number | null;
  }>;
  /** The thread's newest history window, newest first. */
  history(threadId: string): Promise<CatchupMessage[]>;
  messageSeq(messageId: string): Promise<number | null>;
  botNames(key: CatchupKey, botIds: string[]): Promise<ReadonlyMap<string, string>>;
  /** The runs among these that still wait (their cards are still open). */
  waitingRunIds(runIds: string[]): Promise<ReadonlySet<string>>;
}

export function prismaCatchupSource(prisma: PrismaClient): CatchupSource {
  return {
    thread: (threadId) =>
      prisma.thread.findUniqueOrThrow({
        where: { id: threadId },
        select: {
          nextMessageSeq: true,
          historyCompactionSummary: true,
          historyCompactedUpToSeq: true,
        },
      }),
    // The run id only matters for a messaging-channel window, which a session never reads.
    history: (threadId) =>
      loadRunHistoryMessages(prisma, { id: "", threadId }, LEGACY_HISTORY_WINDOW_SIZE),
    messageSeq: async (messageId) =>
      (await prisma.message.findUnique({ where: { id: messageId }, select: { seq: true } }))?.seq ??
      null,
    botNames: async (key, botIds) =>
      new Map(
        botIds.length
          ? (
              await prisma.bot.findMany({
                where: { id: { in: botIds }, userId: key.userId, spaceId: key.spaceId },
                select: { id: true, name: true },
              })
            ).map((row) => [row.id, row.name])
          : [],
      ),
    waitingRunIds: async (runIds) =>
      new Set(
        runIds.length
          ? (
              await prisma.run.findMany({
                where: { id: { in: runIds }, status: { in: [...ACTIVE_RUN_STATUSES] } },
                select: { id: true },
              })
            ).map((row) => row.id)
          : [],
      ),
  };
}

export interface RoomCatchup {
  /** Context-only messages that go before the input, oldest first. */
  messages: UserMessage[];
  /** The seq the session has seen once they are delivered. */
  seenThrough: number;
}

/**
 * The thread messages an input's session has not seen, delivered before the input as context
 * (Workloop room catch-up, PRD §2.10): rows after `seen` and before the input's own message.
 * The session's own replies are already in it, and messages that reach it as inputs (`skip`:
 * the input's and every pending input's message) arrive on their own. A session that has seen
 * nothing (`seen` null) catches up on the thread's history window, with the thread's compaction
 * summary first when the window reaches back to it. One message per row, so Pi's compaction can
 * cut between them.
 */
export async function roomCatchup(
  source: CatchupSource,
  key: CatchupKey,
  input: { messageId?: string | null; seen: number | null; skip: ReadonlySet<string> },
): Promise<RoomCatchup> {
  const [thread, window, inputSeq] = await Promise.all([
    source.thread(key.threadId),
    source.history(key.threadId),
    input.messageId ? source.messageSeq(input.messageId) : Promise.resolve(null),
  ]);
  const upTo = inputSeq ?? thread.nextMessageSeq;
  const seenThrough = Math.max(input.seen ?? -1, upTo - (inputSeq === null ? 1 : 0));
  const fresh = input.seen === null;
  const rows = window.filter(
    (m) =>
      m.seq < upTo &&
      (fresh || m.seq > input.seen!) &&
      m.role !== "system" &&
      !input.skip.has(m.id) &&
      (fresh ||
        !(m.role === "bot" && m.botId === key.botId) ||
        m.clientNonce?.startsWith("approval-question:")),
  );
  const compacted = selectCompactedHistory({
    messages: rows.map((m) => ({ id: m.id, seq: m.seq, role: "user" as const, content: "" })),
    summary: fresh ? thread.historyCompactionSummary : null,
    historyCompactedUpToSeq: thread.historyCompactedUpToSeq,
  });
  const kept = new Set(compacted.history.map((m) => m.id));
  const shown = rows.filter((m) => kept.has(m.id)).sort((a, b) => a.seq - b.seq);
  const summary =
    compacted.usedLocalSummary && compacted.summary
      ? formatCompactedSummary(compacted.summary, thread.historyCompactedUpToSeq!)
      : undefined;
  if (shown.length === 0 && !summary) return { messages: [], seenThrough };

  const teammateIds = [
    ...new Set(
      shown.flatMap((m) => (m.role === "bot" && m.botId && m.botId !== key.botId ? [m.botId] : [])),
    ),
  ];
  const cardRunIds = [
    ...new Set(
      shown.flatMap((m) =>
        m.runId && (m.blocks as MessageBlock[]).some(isOpenAskBlock) ? [m.runId] : [],
      ),
    ),
  ];
  const [teammateNames, waitingCardRuns] = await Promise.all([
    source.botNames(key, teammateIds),
    source.waitingRunIds(cardRunIds),
  ]);
  const author = (m: CatchupMessage) =>
    m.role !== "bot"
      ? ""
      : m.botId === key.botId
        ? "[you] "
        : `[bot ${teammateLabel(m.botId, teammateNames)}] `;
  const texts = [
    [CATCHUP_HEADER, ...(summary ? [summary] : [])].join("\n\n"),
    ...shown.map(
      (m) =>
        `${author(m)}${messageToAgentHistoryText({
          ...m,
          blocks: closeEndedAsks(
            m.blocks as MessageBlock[],
            !m.runId || waitingCardRuns.has(m.runId),
          ),
        })}`,
    ),
  ];
  const now = Date.now();
  return {
    messages: texts.map((text) => ({
      role: "user",
      content: [{ type: "text", text }],
      timestamp: now,
    })),
    seenThrough,
  };
}
