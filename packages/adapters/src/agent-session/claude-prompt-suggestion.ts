import { containsSecret } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";

export type SuggestionTarget = {
  runId: string;
  entryId: string;
  sessionId: string;
};

/** The SDK predicts after the result. Only a reply actually shown in this thread can own it. */
export async function publishPromptSuggestion(
  db: Pick<PrismaClient, "message">,
  events: Pick<ThreadEvents, "append">,
  key: { spaceId: string; threadId: string; botId: string },
  target: SuggestionTarget,
  frame: { session_id: string; suggestion: string },
  secrets: string[],
) {
  if (target.sessionId !== frame.session_id) return;
  const text = frame.suggestion.trim();
  if (!text || text.length > 200 || containsSecret(text, secrets)) return;
  const { spaceId, threadId, botId } = key;
  const reply = await db.message.findUnique({
    where: { threadId_piEntryId: { threadId, piEntryId: target.entryId } },
    select: { id: true, role: true, botId: true, runId: true },
  });
  if (reply?.role !== "bot" || reply.botId !== botId || reply.runId !== target.runId) return;
  await events.append({
    spaceId,
    threadId,
    botId,
    runId: target.runId,
    type: "thread.suggestion",
    payload: { text, messageId: reply.id },
  });
}
