import type { JsonValue } from "@rakazo/contracts";
import { resolveDuplicateEffectGate } from "@rakazo/adapters/modules/approval-effect";
import { toolResultError } from "../../src/runtime/tool-result-error.js";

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
