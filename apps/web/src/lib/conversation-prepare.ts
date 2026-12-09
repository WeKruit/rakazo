import { rpc } from "./rpc";

/** Under the server's 30 s idle window, so a session stays started while the recruiter writes. */
const PREPARE_EVERY_MS = 20_000;
const lastPrepared = new Map<string, number>();

/** The recruiter is writing in this conversation: start its session before the message is sent. */
export function prepareConversation(
  target: string | { groupId: string } | { botId: string },
  now = Date.now(),
): void {
  const input = typeof target === "string" ? { groupId: target } : target;
  const key = JSON.stringify(input);
  if (now - (lastPrepared.get(key) ?? -Infinity) < PREPARE_EVERY_MS) return;
  lastPrepared.set(key, now);
  void rpc.threads.prepare(input).catch(() => undefined);
}
