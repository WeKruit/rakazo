import type { AgentHarness, AgentLane, JsonValue } from "@earendil-works/pi-agent-core";
import type { RakazoToolContext } from "./harness-tools.js";
import { toolResultError } from "./run-projection.js";

export interface ToolCallFacts {
  runId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, JsonValue>;
}

/** A refused call. `reason` becomes the tool result the model reads, so it states facts only. */
export interface ToolBlock {
  reason: string;
}

export interface GuardrailDeps {
  /** Send confirmation and approvals, the account's spend cap and the unattended memory guard. */
  checkTool?(call: ToolCallFacts): ToolBlock | undefined | Promise<ToolBlock | undefined>;
  /** Ask and approval cards: a successful call ends the run; the answer arrives as a new input. */
  cardTools?: ReadonlySet<string>;
}

/**
 * Registers the product guardrails as Pi hooks on one lane. Event listeners never await a lane
 * command: Pi delivers events in order and a command waits for its own delivery.
 */
export function installGuardrails(
  harness: AgentHarness<RakazoToolContext>,
  _lane: AgentLane,
  deps: GuardrailDeps,
): () => void {
  const disposers = [
    // A run's own spend or length never stops its tools (user 12-19: no blocks on the recruiter's
    // request); the account's monthly cap is one of the calls' own checks (tool-checks.ts).
    harness.hooks.on("before_tool", async (event) => {
      const block = await deps.checkTool?.({
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
      return block ? { block: { reason: block.reason } } : undefined;
    }),
    // A tool that returns `{error}` or an MCP `isError: true` result failed: Pi marks only thrown
    // errors, so the flag is set here for every tool (Pi `after_tool` may patch `isError`).
    harness.hooks.on("after_tool", (event) => {
      if (!event.isError && toolResultError({ details: event.details }) !== undefined)
        return { isError: true };
      return !event.isError && deps.cardTools?.has(event.toolName)
        ? { terminate: true }
        : undefined;
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
