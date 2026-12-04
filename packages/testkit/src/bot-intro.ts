import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

export type BotIntroHarness = {
  prisma: Pick<PrismaClient, "sessionInput" | "run">;
};

const QUIET_MS = 50;
const POLL_MS = 20;

/**
 * Creation gives a new bot one turn of its own: an input of its session (router
 * `enqueueBotIntroRun`). A fixture waits until that bot's session has taken every input and no
 * run of it is live, so the scenario's first turn starts after the intro instead of racing it.
 * The model emulator answers the intro with `introReply`.
 */
export async function waitForBotIntro(
  harness: BotIntroHarness,
  botId: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let quietSince = 0;
  while (Date.now() < deadline) {
    const [pending, live] = await Promise.all([
      harness.prisma.sessionInput.count({ where: { session: { botId }, deliveredAt: null } }),
      harness.prisma.run.count({ where: { botId, status: { in: [...ACTIVE_RUN_STATUSES] } } }),
    ]);
    if (pending === 0 && live === 0) {
      quietSince ||= Date.now();
      if (Date.now() - quietSince >= QUIET_MS) return;
    } else {
      quietSince = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error("Bot creation intro did not finish");
}

/** After `bots/create` through a fixture's RPC helper: waits for the new bot's intro. */
export async function waitForBotIntroFromCreate<T>(
  harness: BotIntroHarness | undefined,
  procedure: string,
  result: T,
): Promise<T> {
  if (procedure !== "bots/create" || !harness || !result || typeof result !== "object")
    return result;
  const botId = (result as { id?: unknown }).id;
  if (typeof botId !== "string") return result;
  await waitForBotIntro(harness, botId);
  return result;
}
