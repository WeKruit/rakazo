import { createHash } from "node:crypto";
import { containsSecret } from "@rakazo/core";

export const RECRUITING_CLAUDE_MODEL = "claude-sonnet-5-5";

/** Join generation, impression and acceptance without logging the transcript or actor. */
export function draftFeedbackId(actor: { spaceId: string; userId: string }, messageId: string) {
  return createHash("sha256")
    .update(JSON.stringify([actor.spaceId, actor.userId, messageId]))
    .digest("hex");
}

export function nativeDraftText(value: string, secrets: string[]) {
  const text = value.trim();
  if (
    !text ||
    text.length > 200 ||
    /[\r\n\u2028\u2029]/.test(text) ||
    containsSecret(text, secrets)
  )
    return null;
  return text;
}
