import type { JsonValue } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";

type EffectStore = Pick<PrismaClient, "externalEffect">;

/** A card can be edited before approval. Dispatch exactly the request saved with the decision. */
export async function approvedEffectRequest(
  prisma: EffectStore,
  { spaceId, userId, threadId }: { spaceId: string; userId: string; threadId: string },
  id: string,
): Promise<JsonValue | undefined> {
  const effect = await prisma.externalEffect.findUniqueOrThrow({
    where: { id, spaceId, run: { userId, threadId } },
    select: { status: true, request: true },
  });
  return effect.status === "approved" ? effect.request as JsonValue : undefined;
}

export type ExternalEffectStore = {
  externalEffect: {
    updateMany: (args: {
      where: { id: string; status: string };
      data: { status: string };
    }) => Promise<{ count: number }>;
  };
};

export async function beginExternalEffect(
  store: ExternalEffectStore,
  effectId: string,
  from: "intended" | "approved",
): Promise<boolean> {
  const claimed = await store.externalEffect.updateMany({
    where: { id: effectId, status: from },
    data: { status: "executing" },
  });
  return claimed.count === 1;
}

/** A persisted key shared by both runtimes and the operations that recover their receipts. */
export function effectKey(invocationId: string): string {
  return JSON.stringify(["pi-tool", "main", invocationId]);
}

export interface EffectLedger {
  claim(input: {
    scope: { spaceId: string };
    runId: string;
    kind: string;
    idempotencyKey: string;
    request: JsonValue;
  }): Promise<{ effectId: string; duplicate?: { status: string; result: JsonValue } }>;
  complete(
    effectId: string,
    status: "succeeded" | "failed" | "unknown",
    result: JsonValue,
  ): Promise<void>;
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
    async claim(input) {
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

    begin: (effectId, from) => beginExternalEffect(prisma, effectId, from),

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
  input: { scope: { spaceId: string } },
) {
  if (existing.spaceId !== input.scope.spaceId)
    throw new Error("Stored tool execution does not belong to this space.");
  return {
    effectId: existing.id,
    duplicate: { status: existing.status, result: (existing.result ?? null) as JsonValue },
  };
}

/** A send that started and never reported back: a fact, and it is never sent again (#1946). */
export function unknownOutcome(kind: string) {
  return {
    error: `The ${kind} outcome is unknown; it may have landed, and it is not sent again.`,
    uncertain: true,
  };
}
