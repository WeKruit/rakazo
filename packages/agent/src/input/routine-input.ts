import type { Prisma } from "@rakazo/db"
import type { SessionInputPayload } from "@rakazo/domain/conversations";
import { submitConversationInput, submitConversationWakeOnce } from "@rakazo/domain/conversations";

/**
 * A routine that fires is one input into the session of its agent in its conversation, in the
 * claim's transaction: the lane runs it now when idle and steers it into the live run otherwise.
 */
export async function submitRoutineInput(
  tx: Prisma.TransactionClient,
  fired: {
    routineId: string;
    spaceId: string;
    userId: string;
    threadId: string;
    botId: string;
    /** Store references as written. The destination session resolves its current skill grants at execution. */
    prompt: string;
    model: { modelProvider: string | null; modelId: string | null; thinkingLevel: string | null };
    /** A retried request with the same key submits nothing. */
    wakeKey?: string;
    runNow?: true;
    /** A scheduled wake's occurrence; the run it starts records the firing (`routine.fired`). */
    scheduledFor?: string;
  },
): Promise<{ sessionId: string } | null> {
  const payload: SessionInputPayload = {
    text: fired.prompt,
    routineId: fired.routineId,
    ...(fired.runNow ? { runNow: true } : {}),
    ...(fired.scheduledFor ? { scheduledFor: fired.scheduledFor } : {}),
  };
  if (fired.model.modelProvider && fired.model.modelId)
    payload.modelPin = {
      modelProvider: fired.model.modelProvider,
      modelId: fired.model.modelId,
      thinkingLevel: fired.model.thinkingLevel,
    };
  const key = {
    spaceId: fired.spaceId,
    userId: fired.userId,
    threadId: fired.threadId,
    botId: fired.botId,
  };
  if (fired.wakeKey)
    return submitConversationWakeOnce(tx, key, {
      kind: "message",
      trigger: "routine",
      payload: { ...payload, wakeKey: fired.wakeKey },
    });
  const { sessionId } = await submitConversationInput(tx, key, {
    kind: "message",
    trigger: "routine",
    payload,
  });
  return { sessionId };
}
