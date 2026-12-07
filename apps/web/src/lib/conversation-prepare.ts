import { rpc } from "./rpc";

/** Under the server's 30 s idle window, so a session stays started while the recruiter writes. */
const PREPARE_EVERY_MS = 20_000;
const lastPrepared = new Map<string, number>();

/** The recruiter is writing in this conversation: start its session before the message is sent. */
export function prepareConversation(groupId: string, now = Date.now()): void {
  if (now - (lastPrepared.get(groupId) ?? -Infinity) < PREPARE_EVERY_MS) return;
  lastPrepared.set(groupId, now);
  void rpc.threads.prepare({ groupId }).catch(() => undefined);
}
