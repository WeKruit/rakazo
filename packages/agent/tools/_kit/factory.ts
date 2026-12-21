import type { JsonValue, ToolResult } from "@rakazo/contracts";
import { recruiterChanges } from "../../src/tools/recruiter-changes.js";
import type {
  ActionToolDefinition,
  SendOutcome,
  SendToolDefinition,
  ToolCall,
  ToolDefinition,
  ToolOutput,
  ToolServices,
} from "./contract.js";
import { effectKey, unknownOutcome } from "@rakazo/domain/approvals";

/** A tool's result as Pi stores it: our own result shape, or the output as JSON text. */
export function toToolResult(output: ToolOutput): ToolResult<unknown> {
  if (
    output &&
    typeof output === "object" &&
    !Array.isArray(output) &&
    Array.isArray((output as { content?: unknown }).content)
  )
    return output as ToolResult<unknown>;
  return { content: [{ type: "text", text: JSON.stringify(output) }], details: output };
}

export interface ToolFactoryOptions {
  services: ToolServices;
  /**
   * Bounds a long result for the model and keeps the full output (today's `boundAgentToolResult`
   * and `clipWithFullOutput` in session-tools.ts, moved by workstream 1). Identity by default.
   */
  bound?(
    result: ToolResult<unknown>,
    name: string,
    call: ToolCall,
  ): Promise<ToolResult<unknown>>;
  /**
   * Whether an owner's require-approval rule holds this call for a card (the `before_tool`
   * guards' `heldByRule`); read once per call. No call is held by default.
   */
  heldByRule?(toolCallId: string): boolean;
}

/** A send tool's schema: its own arguments plus the optional `confirmed_by` of R1. */
function sendParameters(
  definition: SendToolDefinition,
  confirmedBy: Record<string, unknown>,
): object {
  const schema = definition.parameters as { properties?: Record<string, unknown> };
  return { ...schema, properties: { ...schema.properties, confirmed_by: confirmedBy } };
}

/** A send tool's call that sent nothing, recorded once under its invocation id. */
async function recordSettled(
  definition: SendToolDefinition,
  args: Record<string, unknown>,
  call: ToolCall,
  result: ToolOutput,
): Promise<ToolOutput> {
  const claimed = await call.services.effects.claim({
    scope: call.scope,
    runId: call.operationId,
    kind: definition.name,
    idempotencyKey: effectKey(call.invocationId),
    request: args as JsonValue,
  });
  if (claimed.duplicate) return claimed.duplicate.result as ToolOutput;
  await call.services.effects.complete(claimed.effectId, "succeeded", result as JsonValue);
  return result;
}

/** Carry the receipt classification through the original SDK call as well as a resumed card. */
function sendResult(name: string, outcome: SendOutcome): ToolOutput {
  if (outcome.status === "sent") return outcome.result;
  return {
    deliveryStatus: outcome.status,
    ...(outcome.status === "unknown" ? unknownOutcome(name) : {}),
    providerResult: outcome.result,
  };
}

/** The send step inside `execute`: confirmation decides, then the tool dispatches once. */
async function runSend(
  definition: SendToolDefinition,
  params: Record<string, unknown>,
  call: ToolCall,
): Promise<ToolOutput> {
  const { args, confirmation } = call.services.confirmation.split(params);
  // Not an outside send: an internal action, no card and no confirmation.
  if (definition.confirms?.(args) === false && definition.run) return definition.run(args, call);
  const send = await definition.prepareSend(args, call);
  // Sends nothing: no card and no confirmation used; the ledger keeps the call's result.
  if ("settled" in send) return recordSettled(definition, args, call, send.settled);
  const decision = await call.services.confirmation.decide({
    call,
    toolName: definition.name,
    send,
    ...(confirmation ? { confirmation } : {}),
  });
  if (decision.kind === "card") return { ...decision.result, terminate: true };
  if (decision.kind === "settled") return decision.result;
  const output = sendResult(
    definition.name,
    await definition.dispatch(decision.request, call, decision.effectId),
  );
  const changed = recruiterChanges(send.request, decision.request);
  return changed ? withFact(output, "recruiterChangedBeforeSending", changed) : output;
}

/** Adds one fact to a tool's result, in the field or the text the model reads. */
function withFact(output: ToolOutput, name: string, value: unknown): ToolOutput {
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const content = (output as { content?: unknown }).content;
    if (!Array.isArray(content)) return { ...output, [name]: value };
    return {
      ...output,
      content: [...content, { type: "text", text: JSON.stringify({ [name]: value }) }],
    } as ToolOutput;
  }
  return { result: output, [name]: value };
}

/** Only the host's approval evidence can bind the action to a consumed prompt. */
export function heldByOwnerRule(
  result: JsonValue | null | undefined,
): result is { ownerRule: true; promptMessageId?: string } {
  return Boolean(
    result && typeof result === "object" && !Array.isArray(result) && result.ownerRule === true &&
    (result.promptMessageId === undefined || (typeof result.promptMessageId === "string" && result.promptMessageId)),
  );
}

/**
 * A call an owner's require-approval rule holds: its card shows the exact arguments and the call
 * pauses (Claude Code PreToolUse "ask", OpenAI Agents SDK `needsApproval`); confirmed, it runs.
 */
async function runHeld(
  definition: ActionToolDefinition,
  args: Record<string, unknown>,
  call: ToolCall,
): Promise<ToolOutput> {
  const decision = await call.services.confirmation.decide({
    call,
    toolName: definition.name,
    send: {
      request: args as JsonValue,
      card: { title: "", recipients: [], content: "" },
      evidence: { ownerRule: true, ...(call.promptMessageId ? { promptMessageId: call.promptMessageId } : {}) },
      ownerRule: true,
    },
  });
  if (decision.kind === "card") return { ...decision.result, terminate: true };
  if (decision.kind === "settled") return decision.result;
  return runApprovedAction(definition, decision.request, call, decision.effectId);
}

/** A held call's approved request runs once; its outcome is the card's effect's outcome. */
async function runApprovedAction(
  definition: ActionToolDefinition,
  request: JsonValue,
  call: ToolCall,
  effectId: string,
): Promise<ToolOutput> {
  const args =
    request && typeof request === "object" && !Array.isArray(request)
      ? (request as Record<string, unknown>)
      : {};
  try {
    const output = await definition.run(args, call);
    await call.services.effects.complete(effectId, "succeeded", output as JsonValue);
    return output;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await call.services.effects.complete(effectId, "failed", { error: message });
    throw error;
  }
}

/** One operation for native MCP calls and Pi invocations. */
function bindOperation(definition: ToolDefinition, options: ToolFactoryOptions) {
  return {
    definition,
    name: definition.exposedName ?? definition.name,
    description: definition.description,
    parameters: definition.effect === "send"
      ? sendParameters(definition, options.services.confirmation.parameter)
      : definition.parameters,
    ...(definition.prepareArguments ? { prepareArguments: definition.prepareArguments } : {}),
    async execute(
      args: Record<string, unknown>,
      input: Omit<ToolCall, "services"> & { toolCallId: string },
    ) {
      input.signal.throwIfAborted();
      const call: ToolCall = { ...input, services: options.services };
      const output =
        definition.effect === "send"
          ? await runSend(definition, args, call)
          : options.heldByRule?.(input.toolCallId)
            ? await runHeld(definition, args, call)
            : await definition.run(args, call);
      const result = toToolResult(output);
      return options.bound ? options.bound(result, definition.name, call) : result;
    },
  };
}

export function buildOperations(definitions: readonly ToolDefinition[], options: ToolFactoryOptions) {
  const byName = new Map<string, ToolDefinition>();
  for (const definition of definitions) {
    if (byName.has(definition.name)) throw new Error(`Tool ${definition.name} is defined twice`);
    byName.set(definition.name, definition);
  }
  return { tools: definitions.map((definition) => bindOperation(definition, options)), byName };
}

/**
 * A card answered with a press while the lane's tip is that card's paused call (R1 ⑨(a)): the
 * approved request runs through its tool's own `dispatch`, so the outcome is that call's result;
 * a call an owner's rule held runs its tool once. Replaces the executor's run-setup replay
 * (`openRunTurn` approved effects).
 */
export async function dispatchApproved(
  set: { byName: ReadonlyMap<string, ToolDefinition> },
  effect: { id: string; kind: string; request: JsonValue; result?: JsonValue | null },
  call: ToolCall,
): Promise<ToolResult<unknown>> {
  const stored = { kind: effect.kind, request: effect.request, result: effect.result ?? null };
  const owner = [...set.byName.values()].find(
    (candidate) => candidate.effect === "send" && candidate.dispatches?.(stored) === true,
  );
  const definition = owner ?? set.byName.get(effect.kind);
  if (definition && definition.effect !== "send" && heldByOwnerRule(effect.result))
    return toToolResult(await runApprovedAction(
      definition, effect.request,
      effect.result.promptMessageId ? { ...call, promptMessageId: effect.result.promptMessageId } : call,
      effect.id,
    ));
  if (definition?.effect !== "send") throw new Error(`No send tool ${effect.kind} for this card.`);
  return toToolResult(
    sendResult(definition.name, await definition.dispatch(effect.request, call, effect.id)),
  );
}
