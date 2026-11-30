import type { AgentToolExecutionResult } from "@rakazo/adapter-kit";
import { MailReplySchema } from "@rakazo/contracts";
import type { BoundApprovalRoute } from "@rakazo/core";
import { boundDirectApprovalDetails } from "@rakazo/core";

export type ApprovalPausedToolResult = AgentToolExecutionResult & { terminate: true };

export interface ApprovedEffectReplay {
  kind: string;
  request: unknown;
}

export interface ApprovedEffectReplayQueue {
  nextToolName(): string | undefined;
  nextRequest(): unknown;
  /** A confirmation the model named runs next (send-confirmation.ts). */
  unshift(effect: ApprovedEffectReplay): void;
  take(toolName: string): unknown;
  assertDrained(): void;
}

export function approvedReplayArgs(
  approvedRequest: unknown,
  marker: string,
): Record<string, unknown> {
  const bound = boundDirectApprovalDetails(approvedRequest, marker);
  if (bound) return bound.args;
  if (!approvedRequest || typeof approvedRequest !== "object" || Array.isArray(approvedRequest)) {
    throw new TypeError("Approved tool request is not a JSON object");
  }
  return approvedRequest as Record<string, unknown>;
}

export function approvalRoutesMatch(
  left: BoundApprovalRoute | undefined,
  right: BoundApprovalRoute | undefined,
): boolean {
  // Match resourceRevision so OAuth reauthorization (which bumps mcpServer.revision)
  // cannot replay an approval against a newly authenticated account. Quiet token
  // refresh persists credentials without incrementing revision, so those stay valid.
  return Boolean(
    left &&
      right &&
      left.connectorId === right.connectorId &&
      left.resourceId === right.resourceId &&
      left.toolName === right.toolName &&
      left.resourceRevision === right.resourceRevision,
  );
}

export function catalogApprovalConnectorId(wrapperToolName: string): string {
  const prefix = wrapperToolName.endsWith("_execute_tool")
    ? wrapperToolName.slice(0, -"_execute_tool".length)
    : wrapperToolName;
  return prefix === "connectors" ? "mcp" : prefix;
}

/**
 * From when another run's cancelled cards are news to this run: since the recruiter's previous
 * message, and once this run has been resumed after a card, only those cancelled after it began
 * (it was told about older ones when it started).
 */
export function deniedCardsSince(
  previousHuman: Date | undefined,
  runStarted: Date | undefined,
  resumed: boolean,
): Date {
  const since = previousHuman ?? new Date(0);
  return resumed && runStarted && runStarted > since ? runStarted : since;
}

/** Recover the original action from a persisted paused tool result. Earlier sessions stored it in card. */
export function pausedApprovalEffectId(details: unknown): string | undefined {
  if (
    !details ||
    typeof details !== "object" ||
    !("approval" in details) ||
    details.approval !== "paused"
  )
    return undefined;
  const current = "effectId" in details ? details.effectId : undefined;
  const previous = "card" in details ? details.card : undefined;
  if (current !== undefined && previous !== undefined && current !== previous) return undefined;
  const id = current ?? previous;
  return typeof id === "string" ? id : undefined;
}

/** A send card's paused call; its result names the card, so a confirmation can name it too. */
export function approvalPausedToolResult(effectId?: string): ApprovalPausedToolResult {
  return {
    kind: "agent_tool_result",
    content: [
      {
        type: "text",
        text: effectId
          ? JSON.stringify({ waiting: "approval", card: effectId })
          : "Waiting for approval.",
      },
    ],
    details: { approval: "paused", ...(effectId ? { effectId } : {}) },
    terminate: true,
  };
}

export function inputPausedToolResult(): ApprovalPausedToolResult {
  return {
    kind: "agent_tool_result",
    content: [{ type: "text", text: "Waiting for your answer on the original question." }],
    details: { input: "paused" },
    terminate: true,
  };
}

export function isToolPauseResult(result: unknown): result is ApprovalPausedToolResult {
  if (!result || typeof result !== "object") return false;
  const record = result as ApprovalPausedToolResult;
  if (record.kind !== "agent_tool_result") return false;
  const details = record.details;
  if (!details || typeof details !== "object") return false;
  const pause = details as { approval?: unknown; secret?: unknown; input?: unknown };
  return pause.approval === "paused" || pause.secret === "paused" || pause.input === "paused";
}

export function isApprovalPausedResult(result: unknown): result is ApprovalPausedToolResult {
  return isToolPauseResult(result);
}

export type DuplicateEffectGate =
  | { action: "execute" }
  | { action: "return"; result: unknown }
  | { action: "paused" }
  | { action: "uncertain"; toolName: string };

export type ExternalEffectStore = {
  externalEffect: {
    updateMany: (args: {
      where: { id: string; status: string };
      data: { status: string };
    }) => Promise<{ count: number }>;
  };
};

const DENIED_ACTION = "The user denied this action on its card; nothing was done.";

/** The send card's own subject beside the reading of a new title, when the card was a send. */
function sendCard(result: unknown, toolName: string) {
  const shown =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as { instantlyActivationShown?: unknown }).instantlyActivationShown
      : undefined;
  if (!shown && !toolName.endsWith("activate_campaign")) return "";
  const card = (shown ?? {}) as {
    firstEmail?: { subject?: unknown } | null;
    recipients?: { firstEmail?: { subject?: unknown } }[];
  };
  const subject = card.firstEmail?.subject ?? card.recipients?.[0]?.firstEmail?.subject;
  return typeof subject === "string"
    ? `The cancelled card's subject was "${subject.slice(0, 200)}".`
    : "";
}

export function resolveDuplicateEffectGate(
  effect: { status: string; result?: unknown },
  toolName: string,
): DuplicateEffectGate {
  if (effect.status === "completed") {
    return { action: "return", result: effect.result ?? { duplicate: true } };
  }
  if (effect.status === "denied") {
    const retained =
      effect.result && typeof effect.result === "object" && !Array.isArray(effect.result)
        ? (effect.result as { mailReplyApproval?: unknown }).mailReplyApproval
        : undefined;
    if (MailReplySchema.safeParse(retained).success)
      return {
        action: "return",
        result: {
          status: "discarded",
          dispatched: false,
          message:
            "The reply card was already created and the user discarded it. Nothing was sent.",
        },
      };
    return {
      action: "return",
      result: {
        error: [DENIED_ACTION, sendCard(effect.result, toolName)].filter(Boolean).join(" "),
      },
    };
  }
  if (effect.status === "executing") {
    return { action: "uncertain", toolName };
  }
  if (effect.status === "uncertain") {
    return { action: "return", result: effect.result ?? uncertainEffectResult(toolName) };
  }
  if (effect.status === "approved") {
    return { action: "execute" };
  }
  if (effect.status === "intended") {
    return { action: "paused" };
  }
  return { action: "uncertain", toolName };
}

export type UncertainEffectResult = { error: string; uncertain: true; providerResult?: unknown };

function uncertainEffectResult(toolName: string): UncertainEffectResult {
  return {
    error: `The ${toolName} outcome could not be verified. It was not replayed to avoid a duplicate side effect. Verify the destination before proposing another action.`,
    uncertain: true,
  };
}

export async function claimIntendedEffect(
  store: ExternalEffectStore,
  effectId: string,
): Promise<boolean> {
  const claimed = await store.externalEffect.updateMany({
    where: { id: effectId, status: "intended" },
    data: { status: "executing" },
  });
  return claimed.count === 1;
}

export async function completeExternalEffect(
  store: {
    externalEffect: {
      updateMany: (args: {
        where: { id: string; status: string };
        data: { status: string; result: never };
      }) => Promise<{ count: number }>;
    };
  },
  effectId: string,
  expectedStatus: "intended" | "executing",
  result: unknown,
): Promise<boolean> {
  const completed = await store.externalEffect.updateMany({
    where: { id: effectId, status: expectedStatus },
    data: { status: "completed", result: result as never },
  });
  return completed.count === 1;
}
