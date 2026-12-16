import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { containsSecret } from "@rakazo/core";
import type { ConversationSessionKey } from "@rakazo/db";
import { findModelCredential } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { recruitingDraftModel } from "../ai-consent.js";
import { deploymentProviderKey } from "../deployment-model.js";
import { normalizePiUsage, PI_PRICING_VERSION } from "../pi-usage.js";
import {
  DRAFT_WINDOW,
  draftFeedbackId,
  draftInstructions,
  predictDraft,
} from "./claude-prompt-suggestion.js";
import { createAccountModels } from "./harness-models.js";
import { recordRunUsage } from "./run-projection.js";
import type { SessionDriverDeps } from "./session-driver.js";
import { resolveConnectedModelFor } from "./session-models.js";

// Conservative spend check for 16 KiB of serialized context, instructions and 80 output tokens.
export const DRAFT_RESERVE_USD = 0.003;
// gpt-6-luna with reasoning off answered the draft request in 0.8–2.3 s from stage (12-16);
// 1.5 s aborted every stage attempt. A new turn still aborts a pending draft at once.
const MODEL_TIMEOUT_MS = 5_000;
// Bound the entire task, including the credential, spend and consent reads on either side.
export const DRAFT_DEADLINE_MS = 10_000;

export async function suggestRecruiterReply(
  deps: SessionDriverDeps,
  key: ConversationSessionKey & { sessionId: string },
  target: { runId: string; messageId: string; entryId: string },
  secrets: string[],
  signal: AbortSignal,
) {
  const start = Date.now();
  let modelMs: number | undefined;
  let suggestionId: string | undefined;
  let usage: Promise<void> | undefined;
  let outcome = "error";
  let stage = "eligibility";
  try {
    outcome = await attempt();
  } finally {
    const cancelled = signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
    getLogger().info("recruiting.draft.result", {
      outcome: signal.aborted && outcome !== "published" ? cancelled : outcome,
      stage,
      elapsedMs: Date.now() - start,
      modelMs,
      suggestionId,
    });
    // Usage is independent of the user-visible event. Always join it, even on abort or skip.
    await usage;
  }

  async function attempt() {
    const draft = recruitingDraftModel();
    const { readAccountSpend } = deps.load;
    if (!draft || !readAccountSpend) return "disabled";
    if (signal.aborted) return "cancelled";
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
    if (consent?.version !== AI_DISCLOSURE_VERSION) return "no_grant";
    if (signal.aborted) return "cancelled";
    if (spend && spend.spentUsd + DRAFT_RESERVE_USD > spend.capUsd) return "budget";
    stage = "context";
    const privateValues = [...secrets];
    let blocked: string | undefined;
    const result = await predictDraft(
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
          stage = "credential";
          const hostedKey = deploymentProviderKey(selected.provider);
          const own =
            !hostedKey ||
            (await findModelCredential(
              prisma,
              { userId, spaceId },
              selected.provider,
              selected.id,
            ));
          const model = own
            ? await resolveConnectedModelFor(
                { ...deps.load, prisma },
                { userId, spaceId },
                selected.provider,
                selected.id,
                (values) => privateValues.push(...values),
              )
            : { provider: selected.provider, id: selected.id, apiKey: hostedKey };
          if (!model.apiKey || signal.aborted) {
            blocked = "no_key";
            return null;
          }
          // The draft grant discloses OpenAI. Never forward to an override or a proxy.
          if (model.baseUrl && new URL(model.baseUrl).origin !== "https://api.openai.com") {
            blocked = "endpoint";
            return null;
          }
          privateValues.push(model.apiKey);
          if (containsSecret(prompt, privateValues)) {
            blocked = "sensitive_context";
            return null;
          }
          if (!(await grantIsCurrent())) {
            blocked = "grant_changed";
            return null;
          }
          const account = createAccountModels({ model, tools: [] });
          if (
            !account ||
            account.model.provider !== selected.provider ||
            account.model.id !== selected.id
          ) {
            blocked = "model_unavailable";
            return null;
          }
          stage = "inference";
          const modelStart = Date.now();
          const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]);
          const reply = await account.models.completeSimple(
            account.model,
            {
              systemPrompt: draftInstructions,
              messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
            },
            {
              signal: requestSignal,
              maxRetries: 0,
              maxTokens: 80,
              cacheRetention: "none",
              samplingParams: {
                store: false,
                text: { format: { type: "json_object" } },
              },
            },
          );
          modelMs = Date.now() - modelStart;
          usage = recordRunUsage(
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
          if (requestSignal.aborted) {
            blocked = "timeout";
            return null;
          }
          if (reply.stopReason === "error" || reply.stopReason === "aborted") {
            blocked = "provider_error";
            return null;
          }
          if (reply.stopReason !== "stop") {
            blocked = "incomplete";
            return null;
          }
          stage = "revalidate";
          return reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        },
        async append(payload) {
          // A revocation (including a new grant after it) invalidates an in-flight prediction.
          if (!(await grantIsCurrent())) return false;
          stage = "publish";
          suggestionId = draftFeedbackId(key, payload.messageId);
          await events.append({
            spaceId,
            threadId,
            botId,
            runId,
            type: "thread.suggestion",
            payload,
          });
          return true;
        },
      },
    );
    return blocked ?? result;
  }
}
