import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { latestDraftExchange } from "@rakazo/core";
import type { ConversationSessionKey } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { recruitingDraftModel } from "@rakazo/adapters/modules/ai-consent";
import { draftFeedbackId, nativeDraftText } from "../runtime/claude-prompt-suggestion.js";
import type { SessionDriverDeps } from "../runtime/session-driver.js";

export type DraftTarget = {
  runId: string;
  entryId: string;
  grant: number;
  resultAt: number;
};

/** The SDK binds promptSuggestions when the query opens. Never fail a chat for a draft. */
export async function nativeDraftGrant(deps: SessionDriverDeps, key: ConversationSessionKey) {
  if (!deps.load.replySuggestions || !deps.load.readAccountSpend) return null;
  try {
    const draft = recruitingDraftModel();
    if (!draft) return null;
    const { userId, spaceId } = key;
    const consent = await deps.prisma.aiDataConsent.findUnique({
      where: {
        userId_spaceId_recipientKey: { userId, spaceId, recipientKey: draft.recipient.key },
      },
      select: { version: true, grantedAt: true },
    });
    if (consent?.version !== AI_DISCLOSURE_VERSION) return null;
    const spend = await deps.load.readAccountSpend(userId);
    if (spend && spend.spentUsd >= spend.capUsd) return null;
    return consent.grantedAt.getTime();
  } catch {
    getLogger().warn("recruiting.draft.unavailable", { step: "grant" });
    return null;
  }
}

const ordinaryReply = z.array(
  z.union([
    z.object({ kind: z.literal("text"), text: z.string() }),
    z.object({ kind: z.literal("steps") }),
  ]),
);

/** The SDK event carries a session id but no parent turn id. Match the published answer. */
export async function publishNativeDraft(
  deps: SessionDriverDeps,
  key: ConversationSessionKey,
  target: DraftTarget,
  suggestion: string,
  secrets: string[],
  signal: AbortSignal,
) {
  const text = nativeDraftText(suggestion, secrets);
  if (!text || signal.aborted) return;
  const { userId, spaceId, botId, threadId } = key;
  const { runId, entryId, resultAt } = target;
  const receivedAt = Date.now();
  const rows = await deps.prisma.message.findMany({
    take: 12,
    where: { threadId, thread: { userId, spaceId } },
    orderBy: { seq: "desc" },
    select: { id: true, role: true, botId: true, runId: true, piEntryId: true, blocks: true },
  });
  const reply = latestDraftExchange(rows.reverse());
  if (
    reply?.role !== "bot" ||
    reply.botId !== botId ||
    reply.runId !== runId ||
    reply.piEntryId !== entryId ||
    signal.aborted
  )
    return;
  const blocks = ordinaryReply.safeParse(reply.blocks);
  if (!blocks.success || !blocks.data.some((b) => b.kind === "text" && b.text.trim())) return;
  if ((await nativeDraftGrant(deps, key)) !== target.grant || signal.aborted) return;
  await deps.projection.events.append({
    spaceId,
    threadId,
    botId,
    runId,
    type: "thread.suggestion",
    payload: { messageId: reply.id, text },
  });
  getLogger().info("recruiting.draft.result", {
    runId,
    provider: "anthropic",
    suggestionId: draftFeedbackId(key, reply.id),
    resultToSuggestionMs: receivedAt - resultAt,
    resultToPublishMs: Date.now() - resultAt,
  });
}
