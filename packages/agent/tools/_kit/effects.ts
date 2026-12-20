import type { JsonValue } from "@earendil-works/pi-agent-core";
import { resolveDuplicateEffectGate } from "@rakazo/adapters/modules/approval-effect";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { toolResultError } from "../../src/runtime/tool-result-error.js";
import type { EffectLedger, ToolScope } from "./contract.js";

// The effect ledger over `external_effects` (plan step 5, workstream C): one row per idempotency
// key, so a call that runs twice never acts twice (Stripe and Nylas `Idempotency-Key`;
// graphile-worker "at least once, make side effects idempotent"). "Outcome unknown" is a status of
// its own (`uncertain`, W1b #1946): a send that may have landed is never sent again. The row
// shapes and statuses are the executor's (`recordEffect`, `completeEffect`, `claimOrReturn`), so
// open cards and stored outcomes read the same on both paths.

type EffectStore = Pick<PrismaClient, "externalEffect">;

/**
 * The idempotency key of a call's effect: Pi's invocation id in the wrapper the session tools
 * already write (`["pi-tool", "main", id]`, session-tools.ts), so a replayed call finds its row.
 */
export function effectKey(invocationId: string): string {
  return JSON.stringify(["pi-tool", "main", invocationId]);
}

const STORED_STATUS = {
  succeeded: "completed",
  failed: "failed",
  unknown: "uncertain",
} as const;

/**
 * Statuses a call's own effect can be completed from. `uncertain` too: a second caller that found
 * the call still running stored "unknown", and the provider's own answer, once it arrives, is the
 * outcome.
 */
const OPEN_STATUSES = ["intended", "approved", "executing", "uncertain"];

export interface Ledger extends EffectLedger {
  /**
   * Marks a confirmed effect as dispatching (`approved` → `executing`), once. False when another
   * call already took it, or it is no longer confirmed: the caller then reads `outcome`.
   */
  begin(effectId: string, from: "approved" | "intended"): Promise<boolean>;
  /** The stored outcome of an effect that will not be dispatched by this call. */
  outcome(effectId: string, kind: string): Promise<{ status: string; result: JsonValue }>;
}

export function createEffectLedger(prisma: EffectStore): Ledger {
  return {
    async claim(input: {
      scope: ToolScope;
      runId: string;
      kind: string;
      idempotencyKey: string;
      request: JsonValue;
    }) {
      const existing = await prisma.externalEffect.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing) return duplicateOf(existing, input);
      try {
        const created = await prisma.externalEffect.create({
          data: {
            spaceId: input.scope.spaceId,
            runId: input.runId,
            kind: input.kind,
            idempotencyKey: input.idempotencyKey,
            status: "intended",
            request: input.request as Prisma.InputJsonValue,
          },
        });
        return { effectId: created.id };
      } catch (error) {
        // Two workers raced on one key: the row that won is this call's effect.
        const raced = await prisma.externalEffect.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (!raced) throw error;
        return duplicateOf(raced, input);
      }
    },

    async complete(effectId, status, result) {
      await prisma.externalEffect.updateMany({
        where: { id: effectId, status: { in: OPEN_STATUSES } },
        data: { status: STORED_STATUS[status], result: result as Prisma.InputJsonValue },
      });
    },

    async begin(effectId, from) {
      const claimed = await prisma.externalEffect.updateMany({
        where: { id: effectId, status: from },
        data: { status: "executing" },
      });
      return claimed.count === 1;
    },

    async outcome(effectId, kind) {
      const effect = await prisma.externalEffect.findUnique({ where: { id: effectId } });
      if (!effect) throw new Error(`No effect ${effectId} for ${kind}.`);
      if (effect.status === "executing") {
        // Started and never finished (a crash or a lost reply): it may have landed.
        const result = unknownOutcome(kind) as Prisma.InputJsonValue;
        const settled = await prisma.externalEffect.updateMany({
          where: { id: effectId, status: "executing" },
          data: { status: "uncertain", result },
        });
        if (settled.count === 1) return { status: "uncertain", result: result as JsonValue };
        return this.outcome(effectId, kind);
      }
      return { status: effect.status, result: (effect.result ?? null) as JsonValue };
    },
  };
}

function duplicateOf(
  existing: { id: string; runId: string; spaceId: string; status: string; result: unknown },
  input: { scope: ToolScope },
) {
  if (existing.spaceId !== input.scope.spaceId)
    throw new Error("Stored tool execution does not belong to this space.");
  return {
    effectId: existing.id,
    duplicate: { status: existing.status, result: (existing.result ?? null) as JsonValue },
  };
}

/**
 * What a call that found its effect already stored returns, from the stored status (the
 * executor's `resolveDuplicateEffectGate`): the stored result, or a thrown fact when it was
 * denied or may have landed; `open` when the effect is still open for this call.
 */
export function storedOutcome(
  duplicate: { status: string; result: JsonValue },
  kind: string,
): { result: JsonValue } | { open: "approved" | "intended" | "executing" } {
  if (duplicate.status === "approved" || duplicate.status === "intended")
    return { open: duplicate.status };
  if (duplicate.status === "executing") return { open: "executing" };
  const gate = resolveDuplicateEffectGate(duplicate, kind);
  if (gate.action !== "return") return { open: "executing" };
  const error = failureText(gate.result);
  if (error !== undefined) throw new Error(error);
  return { result: gate.result as JsonValue };
}

/** The SDK and the effect ledger use the same error carried by an MCP or business tool. */
export function failureText(result: unknown): string | undefined {
  const error = toolResultError(result);
  if (error === undefined) return undefined;
  return typeof error === "string" ? error : JSON.stringify(error);
}

/** A send that started and never reported back: a fact, and it is never sent again (#1946). */
export function unknownOutcome(kind: string) {
  return {
    error: `The ${kind} outcome is unknown; it may have landed, and it is not sent again.`,
    uncertain: true,
  };
}
