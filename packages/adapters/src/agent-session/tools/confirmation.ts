import type { JsonValue } from "@earendil-works/pi-agent-core";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import { boundDirectApprovalDetails, isApprovalAskBlock } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { appendEventInTransaction, createThreadMessageInTransaction } from "@rakazo/db";
import { buildApprovalAskBlock } from "../../approval-ask.js";
import { approvalPausedToolResult } from "../../approval-effect.js";
import { calendarEvidenceHash } from "../../calendar-approval.js";
import {
  adoptCardConfirmation,
  confirmedByParameter,
  sendRequestHash,
  takeCardConfirmation,
} from "../../send-confirmation.js";
import { showSenderNames } from "./card-sender-names.js";
import type { ConfirmationDecision, SendConfirmation, ToolCall } from "./contract.js";
import type { Ledger } from "./effects.js";
import { effectKey, storedOutcome } from "./effects.js";
import { standingSendRule } from "./standing-send-approval.js";

// Send confirmation for the runner (plan step 5, workstream C), over R1's send-confirmation.ts.
// A send tool's `execute` calls `decide` (factory.ts); the confirmation is never in Pi's
// `before_tool`, which can only block. References: OpenAI Agents SDK `needsApproval` (an approved
// interruption runs on resume, as that call), Claude Code permission prompts, Pi `before_tool`
// (harness/hooks.js). One card per send request, confirmed once (P17); "Send now" is one card.

type Store = Pick<
  PrismaClient,
  "$transaction" | "externalEffect" | "message" | "actionApprovalRule" | "recruitingSendingMailbox"
>;

export interface SendConfirmationDeps {
  prisma: Store;
  effects: Ledger;
  /** Secret values a card must never show (the run's own, as the executor redacts them). */
  secrets?: readonly string[];
}

const QUEUED = "queued_for_individual_approval";

/** The card's "don't ask again" choice for this role and kind of email (AskCard translates it). */
export const STANDING_SEND_LABEL = "Send, and don't ask again for this role";
/** The title of a send made under that choice, kept in the role chat (AskCard translates it). */
export const STANDING_SENT_TITLE = "Sent without asking, as you chose for this role";

const isObject = (value: unknown): value is Record<string, JsonValue> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The placeholder a paused send call returns; session-host.ts replaces it with the answer. */
function queuedDecision(effectId: string): ConfirmationDecision {
  return { kind: "settled", result: { status: QUEUED, effectId, sent: false } };
}

/** The effect a send call left queued behind another card of its run, from the call's details. */
export function queuedApprovalEffectId(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return;
  const { status, effectId } = details as { status?: unknown; effectId?: unknown };
  return status === QUEUED && typeof effectId === "string" ? effectId : undefined;
}

function cardResult(effectId: string) {
  const { content, details } = approvalPausedToolResult(effectId);
  return { content, details };
}

export function createSendConfirmation(deps: SendConfirmationDeps): SendConfirmation {
  const secrets = [...(deps.secrets ?? [])];
  return {
    parameter: confirmedByParameter,
    split: takeCardConfirmation,

    async decide({ call, toolName: name, send, confirmation }): Promise<ConfirmationDecision> {
      // The effect and its card are stored under the send's own kind (a recruiting send keeps
      // the connector tool's name, as open cards do), the tool's name otherwise.
      const toolName = send.kind ?? name;
      const { scope } = call;
      const lane = {
        spaceId: scope.spaceId,
        threadId: scope.threadId,
        botId: scope.botId,
        userId: scope.userId,
      };
      const runId = call.operationId;
      if (confirmation) {
        // A confirmation the model names counts only when it is this run's, for this exact
        // request; any refusal shows this call's own card instead.
        const adopted = await adoptCardConfirmation(deps.prisma, {
          ...lane,
          runId,
          confirmation,
          toolName,
          request: send.request,
        });
        if ("effect" in adopted)
          return {
            kind: "confirmed",
            effectId: adopted.effect.id,
            request: adopted.effect.request as JsonValue,
          };
      }

      const claimed = await deps.effects.claim({
        scope,
        runId,
        kind: toolName,
        idempotencyKey: effectKey(call.invocationId),
        request: send.request,
      });
      if (claimed.duplicate) {
        const stored = storedOutcome(claimed.duplicate, toolName);
        if ("result" in stored) return { kind: "settled", result: stored.result };
        if (stored.open === "approved")
          return {
            kind: "confirmed",
            effectId: claimed.effectId,
            request: (
              await deps.prisma.externalEffect.findUniqueOrThrow({
                where: { id: claimed.effectId },
                select: { request: true },
              })
            ).request as JsonValue,
          };
        if (
          stored.open === "intended" &&
          claimed.duplicate.result &&
          typeof claimed.duplicate.result === "object" &&
          "queuedApproval" in claimed.duplicate.result
        )
          return queuedDecision(claimed.effectId);
        if (stored.open === "intended")
          return { kind: "card", effectId: claimed.effectId, result: cardResult(claimed.effectId) };
        const unknown = await deps.effects.outcome(claimed.effectId, toolName);
        const settled = storedOutcome(unknown, toolName);
        if ("result" in settled) return { kind: "settled", result: settled.result };
        throw new Error(`The ${toolName} outcome could not be verified.`);
      }

      // The recruiter chose, on an earlier card, to let this role send this kind without one.
      const standing = send.standing
        ? await standingSendRule(deps.prisma, scope, send.standing)
        : null;
      if (standing) {
        // Kept in the role chat as an answered card: what went out, under the recruiter's choice.
        await showCard(deps.prisma, call, toolName, claimed.effectId, send, secrets, {
          ruleId: standing.id,
          chosenAt: standing.createdAt.toISOString(),
        });
        const approved = await deps.prisma.externalEffect.findUniqueOrThrow({
          where: { id: claimed.effectId },
          select: { request: true },
        });
        return {
          kind: "confirmed",
          effectId: claimed.effectId,
          request: approved.request as JsonValue,
        };
      }

      if (!(await showCard(deps.prisma, call, toolName, claimed.effectId, send, secrets)))
        return queuedDecision(claimed.effectId);
      return { kind: "card", effectId: claimed.effectId, result: cardResult(claimed.effectId) };
    },
  };
}

/**
 * Writes the send card: the executor's `requestApproval` card step, moved here. The card saves
 * the request's own hash (`approvalEvidenceHash`, R1), so only this exact request can be
 * confirmed with it. One card waits per run: a second send asked in the same step records
 * its exact independent card in the effect ledger for publication when the first is answered.
 */
async function showCard(
  prisma: Store,
  call: ToolCall,
  toolName: string,
  effectId: string,
  send: Parameters<SendConfirmation["decide"]>[0]["send"],
  secrets: string[],
  standing?: { ruleId: string; chosenAt: string },
) {
  const { scope } = call;
  const runId = call.operationId;
  const args =
    boundDirectApprovalDetails(send.request, "__rakazoCatalogTool")?.args ??
    (send.request && typeof send.request === "object" && !Array.isArray(send.request)
      ? (send.request as Record<string, unknown>)
      : {});
  const block = buildApprovalAskBlock(
    effectId,
    toolName,
    { ...args, ...send.display?.calendar },
    secrets,
    send.ownerRule ? {} : { oneTimeOnly: true, emailSend: true, ...send.display },
  );
  if (send.card.reviewedEmails) block.reviewedEmails = send.card.reviewedEmails;
  if (call.toolCallId) block.toolCallId = call.toolCallId;
  block.text = send.card.title || block.text;
  // A reply's card shows the original email and the reply, editable before Send.
  if (send.card.mailReply) {
    block.mailReply = send.card.mailReply;
    block.actions = [
      { id: "allow", label: "Send" },
      { id: "deny", label: "Discard" },
    ];
  }
  // A single reply's card answers with its edited text; its choice comes with the batch card.
  if (send.standing && !send.card.mailReply && block.actions?.some((a) => a.id === "allow")) {
    block.standingSend = send.standing;
    const deny = block.actions.findIndex((action) => action.id === "deny");
    block.actions.splice(deny < 0 ? block.actions.length : deny, 0, {
      id: "always",
      label: STANDING_SEND_LABEL,
    });
  }
  // When the saved sending hours hold this send until later, the card offers both times and the
  // recruiter's press picks one (maintainer 2026-12-20: "Card offers both times").
  const later = send.display?.instantlyActivation?.laterWindow;
  const allow = block.actions?.findIndex((action) => action.id === "allow") ?? -1;
  if (later && !send.card.mailReply && allow >= 0) {
    const zh = send.display?.language === "zh";
    block.actions!.splice(allow, 1, {
      ...block.actions![allow]!,
      label: zh ? `${later} 发送` : `Send ${later}`,
    }, {
      id: "allow_now",
      label: zh ? "现在发送" : "Send now",
      ...(block.actions![allow]!.outcome ? { outcome: block.actions![allow]!.outcome } : {}),
    });
  }
  const toLabel = send.display?.language === "zh" ? "收件人：" : "To: ";
  const lines = [
    send.card.recipients.length ? toLabel + send.card.recipients.join(", ") : "",
    send.card.content,
  ].filter(Boolean);
  if (lines.length) block.detail = lines.join("\n\n");
  await showSenderNames(prisma, scope, block);
  // A card with scheduling evidence saves that evidence's hash, which holds the request hash;
  // every other card saves the request hash itself (R1 `cardRequestHash`).
  const evidence =
    send.evidence && typeof send.evidence === "object" && !Array.isArray(send.evidence)
      ? send.evidence.schedulingApprovalEvidence
      : undefined;
  block.approvalEvidenceHash =
    evidence === undefined ? sendRequestHash(send.request) : calendarEvidenceHash(evidence);

  if (standing) {
    block.text = STANDING_SENT_TITLE;
    block.status = "answered";
    block.answer = "always";
  }
  const blocks = [block, ...(send.card.files ?? [])];
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${scope.threadId} FOR NO KEY UPDATE`;
    if (standing)
      await tx.externalEffect.update({
        where: { id: effectId, runId, status: "intended" },
        data: {
          status: "approved",
          result: { ...(isObject(send.evidence) ? send.evidence : {}), standingApproval: standing },
        },
      });
    const waiting = standing
      ? []
      : await tx.message.findMany({
          where: { threadId: scope.threadId, runId, botId: scope.botId, role: "bot" },
          select: { blocks: true },
        });
    const another = waiting.some((message) => {
      const blocks = MessageBlockSchema.array().safeParse(message.blocks);
      return (
        blocks.success &&
        blocks.data.some(
          (other) =>
            other.kind === "ask" &&
            other.status === "pending" &&
            other.approvalEffectId !== effectId &&
            isApprovalAskBlock(other),
        )
      );
    });
    if (another) {
      await tx.externalEffect.update({
        where: { id: effectId, runId, status: "intended" },
        data: { result: { queuedApproval: { blocks, evidence: send.evidence ?? null } } },
      });
      return false;
    }
    if (send.evidence !== undefined && !standing)
      await tx.externalEffect.updateMany({
        where: { id: effectId, status: "intended" },
        data: { result: send.evidence as never },
      });
    const message = await createThreadMessageInTransaction(tx, {
      threadId: scope.threadId,
      role: "bot",
      blocks,
      botId: scope.botId,
      runId,
    });
    await appendEventInTransaction(tx, {
      spaceId: scope.spaceId,
      threadId: scope.threadId,
      botId: scope.botId,
      type: "thread.message.created",
      runId,
      payload: { messageId: message.id, role: "bot", blocks },
    });
    return true;
  });
}
