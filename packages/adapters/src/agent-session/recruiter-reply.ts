import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { containsSecret } from "@rakazo/core";
import type { ConversationSessionKey } from "@rakazo/db";
import { recruitingDraftModel } from "../ai-consent.js";
import { normalizePiUsage, PI_PRICING_VERSION } from "../pi-usage.js";
import { draftInstructions, predictDraft } from "./claude-prompt-suggestion.js";
import { createAccountModels } from "./harness-models.js";
import { recordRunUsage } from "./run-projection.js";
import type { SessionDriverDeps } from "./session-driver.js";
import { resolveConnectedModelFor } from "./session-models.js";

// Upper bound for one short exchange with either catalog model, including output.
export const DRAFT_RESERVE_USD = 0.001;

export async function suggestRecruiterReply(
  deps: SessionDriverDeps,
  key: ConversationSessionKey,
  target: { runId: string; question: string; entryId: string },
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
  const privateValues = [...secrets];
  const cloud = selected.provider === "cloudflare-workers-ai";
  const accountId = cloud ? process.env.CLOUDFLARE_ACCOUNT_ID : undefined;
  const token = cloud ? process.env.CLOUDFLARE_API_KEY : undefined;
  if (cloud && (!accountId || !token)) return;

  await predictDraft(
    { ...target, botId },
    {
      signal,
      secrets: privateValues,
      latest: () =>
        prisma.message.findFirst({
          where: { threadId, thread: { spaceId, userId }, role: { in: ["bot", "user"] } },
          orderBy: { seq: "desc" },
          select: { id: true, role: true, botId: true, runId: true, piEntryId: true, blocks: true },
        }),
      async complete(prompt) {
        const [consent, spend] = await Promise.all([
          prisma.aiDataConsent.findUnique({
            where: {
              userId_spaceId_recipientKey: { userId, spaceId, recipientKey: recipient.key },
            },
            select: { version: true },
          }),
          readAccountSpend(userId),
        ]);
        if (
          consent?.version !== AI_DISCLOSURE_VERSION ||
          signal.aborted ||
          (spend && spend.spentUsd + DRAFT_RESERVE_USD > spend.capUsd)
        )
          return null;
        const model = cloud
          ? { ...selected, apiKey: token }
          : await resolveConnectedModelFor(
              { ...deps.load, prisma },
              { userId, spaceId },
              selected.provider,
              selected.id,
              (values) => privateValues.push(...values),
            );
        if (!model.apiKey || signal.aborted) return null;
        privateValues.push(model.apiKey);
        if (containsSecret(prompt, privateValues)) return null;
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
            ...(accountId
              ? { env: { CLOUDFLARE_ACCOUNT_ID: accountId } }
              : {
                  samplingParams: { store: false, text: { format: { type: "json_object" } } },
                }),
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
      append: (payload) =>
        events.append({ spaceId, threadId, botId, runId, type: "thread.suggestion", payload }),
    },
  );
}
