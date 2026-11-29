import type { PrismaClient } from "@rakazo/db";

export type SentRunHarness = { prisma: Pick<PrismaClient, "message" | "run"> };

/**
 * threads/send returns the sent message's seq and no run id: the message joins the bot's session,
 * and the session's lane starts the run that answers it (runs.sourceMessageId).
 */
export type ThreadSent = { seq: number };

/**
 * The runs started for a sent message, waiting until `count` exist (one per bot that took it).
 * `scope` names the conversation: its thread, or the bot whose chat it is.
 */
export async function runsOfSend(
  harness: SentRunHarness,
  sent: ThreadSent,
  scope: { threadId: string } | { botId: string },
  { count = 1, timeoutMs = 15_000 }: { count?: number; timeoutMs?: number } = {},
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let messageId: string | undefined;
  while (Date.now() < deadline) {
    if (!messageId) {
      const message = await harness.prisma.message.findFirst({
        where: {
          ...("threadId" in scope
            ? { threadId: scope.threadId }
            : { thread: { botId: scope.botId } }),
          seq: sent.seq,
          role: "user",
        },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      messageId = message?.id;
    }
    if (messageId) {
      const runs = await harness.prisma.run.findMany({
        where: { sourceMessageId: messageId },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      if (runs.length >= count) return runs.map((run) => run.id);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    messageId ? `No run started for message ${messageId}` : `No message at seq ${sent.seq}`,
  );
}

/** The one run started for a message sent to a bot's chat. */
export async function runOfSend(
  harness: SentRunHarness,
  sent: ThreadSent,
  scope: { threadId: string } | { botId: string },
  options?: { timeoutMs?: number },
): Promise<string> {
  return (await runsOfSend(harness, sent, scope, options))[0]!;
}
