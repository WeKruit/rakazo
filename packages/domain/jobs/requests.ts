import type { BackgroundJob } from "../ports/index.js";

/** List a new bot's tools before its first run, so that run does not wait on them. */
export function discoveryWarmJob(botId: string): BackgroundJob {
  return {
    name: "discovery.warm",
    payload: { botId },
    replaceKey: `discovery.warm:${botId}`,
    keepExisting: true,
  };
}

/**
 * Every request only makes sure a drive exists, so a queued or failed one keeps its retry state;
 * the session lease, not the queue, keeps one owner.
 */
export function sessionDriveJob(sessionId: string): BackgroundJob {
  const key = `session:${sessionId}`;
  return { name: "session.drive", payload: { sessionId }, replaceKey: key, keepExisting: true };
}

/** One judge reading per message a person wrote; a repeat enqueue for the same message is kept once. */
export function userMessageFlagJob(messageId: string): BackgroundJob {
  return {
    name: "user_message.flag",
    payload: { messageId },
    replaceKey: `user_message.flag:${messageId}`,
    keepExisting: true,
  };
}
