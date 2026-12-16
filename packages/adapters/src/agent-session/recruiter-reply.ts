import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { containsSecret } from "@rakazo/core";
import type { ConversationSessionKey } from "@rakazo/db";
import { findModelCredential } from "@rakazo/db";
import { recruitingDraftModel } from "../ai-consent.js";
import { deploymentProviderKey } from "../deployment-model.js";
import { normalizePiUsage, PI_PRICING_VERSION } from "../pi-usage.js";
import { DRAFT_WINDOW, draftInstructions, predictDraft } from "./claude-prompt-suggestion.js";
import { createAccountModels } from "./harness-models.js";
import { recordRunUsage } from "./run-projection.js";
import type { SessionDriverDeps } from "./session-driver.js";
import { resolveConnectedModelFor } from "./session-models.js";

// Conservative spend check for 16 KiB of serialized context, instructions and 80 output tokens.
export const DRAFT_RESERVE_USD = 0.003;
// gpt-6-luna with reasoning off answered the draft request in 0.8–2.3 s from stage (12-16);
// 1.5 s aborted every stage attempt. A new turn still aborts a pending draft at once.
export const DRAFT_DEADLINE_MS = 5_000;

export async function suggestRecruiterReply(
  deps: SessionDriverDeps,
  key: ConversationSessionKey & { sessionId: string },
  target: { runId: string; messageId: string; entryId: string },
  secrets: string[],
  signal: AbortSignal,
) {
  const draft = recruitingDraftModel();
  const { readAccountSpend } = deps.load;
  if (!draft || !readAccountSpend || signal.aborted) return;
  const { model: selected, recipient } = draft;
  const { userId, spaceId, botId, threadId } = key;
  const { runId } = target;
  const {
    prisma,
    projection: { events },
  } = deps;
  const readGrant = () =>
    prisma.aiDataConsent.findUnique({
      where: {
        userId_spaceId_recipientKey: {
          userId,
          spaceId,
          recipientKey: recipient.key,
        },
      },
      select: { version: true, grantedAt: true },
    });
  const [consent, spend] = await Promise.all([readGrant(), readAccountSpend(userId)]);
  const grantIsCurrent = async () => {
    const current = await readGrant();
    return (
      current?.version === AI_DISCLOSURE_VERSION &&
      current.grantedAt?.getTime() === consent?.grantedAt?.getTime() &&
      !signal.aborted
    );
  };
  if (
    consent?.version !== AI_DISCLOSURE_VERSION ||
    signal.aborted ||
    (spend && spend.spentUsd + DRAFT_RESERVE_USD > spend.capUsd)
  )
    return;
  const privateValues = [...secrets];
  await predictDraft(
    { ...target, botId },
    {
      signal,
      secrets: privateValues,
      latest: () =>
        prisma.message.findMany({
          take: DRAFT_WINDOW,
          where: { threadId, thread: { spaceId, userId } },
          orderBy: { seq: "desc" },
          select: {
            id: true,
            role: true,
            botId: true,
            runId: true,
            piEntryId: true,
            blocks: true,
          },
        }),
      direct: () =>
        prisma.sessionInput.findMany({
          where: {
            sessionId: key.sessionId,
            kind: "message",
            trigger: "user",
            deliveredAt: { not: null },
          },
          orderBy: { seq: "desc" },
          take: DRAFT_WINDOW,
          select: { messageId: true, operationId: true, payload: true },
        }),
      async complete(prompt) {
        // The account's own connection wins; otherwise the deployment's key for this vendor.
        const hostedKey = deploymentProviderKey(selected.provider);
        const own =
          !hostedKey ||
          (await findModelCredential(prisma, { userId, spaceId }, selected.provider, selected.id));
        const model = own
          ? await resolveConnectedModelFor(
              { ...deps.load, prisma },
              { userId, spaceId },
              selected.provider,
              selected.id,
              (values) => privateValues.push(...values),
            )
          : { provider: selected.provider, id: selected.id, apiKey: hostedKey };
        if (!model.apiKey || signal.aborted) return null;
        // The draft grant discloses OpenAI. Never forward to an override or a proxy.
        if (model.baseUrl && new URL(model.baseUrl).origin !== "https://api.openai.com")
          return null;
        privateValues.push(model.apiKey);
        if (containsSecret(prompt, privateValues) || !(await grantIsCurrent())) return null;
        const account = createAccountModels({ model, tools: [] });
        if (
          !account ||
          account.model.provider !== selected.provider ||
          account.model.id !== selected.id
        )
          return null;
        const reply = await account.models.completeSimple(
          account.model,
          {
            systemPrompt: draftInstructions,
            messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
          },
          {
            signal,
            maxRetries: 0,
            maxTokens: 80,
            cacheRetention: "none",
            samplingParams: {
              store: false,
              text: { format: { type: "json_object" } },
            },
          },
        );
        await recordRunUsage(
          { prisma, events },
          { ...key, runId },
          {
            type: "usage",
            provider: selected.provider,
            model: selected.id,
            callId: `draft:${target.entryId}`,
            ...normalizePiUsage(reply.usage, account.model),
            ...(Number.isFinite(reply.usage.cost.total) && reply.usage.cost.total > 0
              ? {
                  costUsd: reply.usage.cost.total,
                  costSource: "pi-ledger" as const,
                  pricingVersion: PI_PRICING_VERSION,
                }
              : {}),
          },
        );
        if (reply.stopReason === "error" || reply.stopReason === "aborted")
          throw new Error("Draft unavailable");
        return reply.stopReason === "stop"
          ? reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")
          : null;
      },
      async append(payload) {
        // A revocation (including a new grant after it) invalidates an in-flight prediction.
        if (!(await grantIsCurrent())) return;
        return events.append({
          spaceId,
          threadId,
          botId,
          runId,
          type: "thread.suggestion",
          payload,
        });
      },
    },
  );
}
