import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { ExternalEffectStore } from "@rakazo/adapters/modules/approval-effect";
import { claimIntendedEffect } from "@rakazo/adapters/modules/approval-effect";
import type { ToolCall, ToolOutput } from "../../../tools/_kit/contract.js";
import { effectKey } from "../../../tools/_kit/effects.js";

// One effect row per recruiting write, as the executor recorded it (`recordEffect` before the
// call, `completeEffect` after it), now through the contract's ledger keyed by Pi's invocation
// id (Stripe `Idempotency-Key`). A write whose domain service completes the row in its own
// transaction (role save, candidate decision, shortlist, CRM binding, research saves) passes
// `atomic`, the store its row is in: the row is taken (`intended` → `executing`, as the executor's
// `claimIntendedEffect`), then its service locks the row, checks the stored request and writes the
// receipt with the records, so running it again over a row left `executing` by a crash can never
// act twice.

export interface EffectWork {
  effectId: string;
  /** The exact request the row stores; the domain services compare it with their input. */
  request: JsonValue;
}

/** The facts a duplicate whose outcome is not known says; it is never run again. */
export function unknownOutcome(kind: string): Error {
  return new Error(
    `An earlier ${kind} call with this id has an unknown outcome, so it was not run again.`,
  );
}

export async function withEffect(
  call: ToolCall,
  kind: string,
  request: JsonValue,
  work: (effect: EffectWork) => Promise<ToolOutput>,
  options: {
    atomic?: ExternalEffectStore;
    idempotencyKey?: string;
    /** A key stored as given, for rows other code finds by their key (the search autosave). */
    storedKey?: string;
  } = {},
): Promise<ToolOutput> {
  const claimed = await call.services.effects.claim({
    scope: call.scope,
    runId: call.operationId,
    kind,
    idempotencyKey: options.storedKey ?? effectKey(options.idempotencyKey ?? call.invocationId),
    request,
  });
  const effect = { effectId: claimed.effectId, request };
  if (claimed.duplicate) {
    if (claimed.duplicate.status === "completed" || claimed.duplicate.status === "succeeded")
      return claimed.duplicate.result as ToolOutput;
    if (!(options.atomic && claimed.duplicate.status === "executing")) throw unknownOutcome(kind);
  }
  // A fresh row is taken before its service runs; one left `executing` by a crash is the
  // service's to settle against its own receipt.
  if (options.atomic && !claimed.duplicate)
    await claimIntendedEffect(options.atomic, effect.effectId);
  let result: ToolOutput;
  try {
    result = await work(effect);
  } catch (error) {
    // A refused atomic write rolled back with its receipt; the row says it failed. The ledger's
    // `complete` only moves a row still `executing`, so a receipt already written stays.
    await call.services.effects.complete(effect.effectId, "failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  // An atomic write's service wrote its receipt with its records; one whose service settles no
  // receipt (a client save, a search save) is completed here too, since `complete` only moves a
  // row still open (prod 12-19/20: 25 such rows stayed "executing" after their runs ended).
  await call.services.effects.complete(effect.effectId, "succeeded", result as JsonValue);
  return result;
}
