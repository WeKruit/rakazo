import type { PrismaClient } from "@rakazo/db";

export type SentRunHarness = { prisma: Pick<PrismaClient, "message" | "run"> };

/**
 * threads/send returns the sent message's seq and no run id: the message joins the bot's session,
 * and the session's lane starts the run that answers it (runs.sourceMessageId).
 */
export type ThreadSent = { seq: number };

/** The run started for a message sent to a bot's chat, once its session has started it. */
export async function runOfSend(
  harness: SentRunHarness,
  sent: ThreadSent,
  scope: { botId: string },
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let messageId: string | undefined;
  while (Date.now() < deadline) {
    messageId ??= (
      await harness.prisma.message.findFirst({
        where: { thread: { botId: scope.botId }, seq: sent.seq, role: "user" },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      })
    )?.id;
    if (messageId) {
      const run = await harness.prisma.run.findFirst({
        where: { sourceMessageId: messageId, botId: scope.botId },
        select: { id: true },
      });
      if (run) return run.id;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    messageId ? `No run started for message ${messageId}` : `No message at seq ${sent.seq}`,
  );
}
