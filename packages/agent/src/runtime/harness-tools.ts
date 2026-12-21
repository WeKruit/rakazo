import type { AgentHarnessTool, AgentTool } from "@earendil-works/pi-agent-core";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import type { ToolScope } from "../../tools/_kit/contract.js";

/** Per-turn tool context handed to every harness tool: who and where it runs for (ids only). */
export type RakazoToolContext = ToolScope;

export type ReplayPolicy = "never" | "safe";

/**
 * Tools whose call may run again after a crash: the read-only builtins. Every other tool is
 * `replay: "never"`, so an effect left pending by a dead worker comes back as Pi's interruption
 * result instead of running twice.
 */
export const SAFE_REPLAY_TOOLS: ReadonlySet<string> = new Set(
  builtinAgentTools.filter((tool) => tool.readOnly).map((tool) => tool.name),
);

export function replayPolicyFor(toolName: string): ReplayPolicy {
  return SAFE_REPLAY_TOOLS.has(toolName) ? "safe" : "never";
}

/**
 * Wraps a runtime tool for the harness. The tool's call id is Pi's invocation id: it is unique
 * in the session and unchanged when a safe call is replayed, so effects keyed by call id stay
 * idempotent across workers.
 */
export function toHarnessTool(
  tool: AgentTool,
  replay: ReplayPolicy = replayPolicyFor(tool.name),
): AgentHarnessTool<RakazoToolContext> {
  const { execute, ...definition } = tool;
  return {
    ...definition,
    replay,
    execute: async (_toolCallId, params, onUpdate, _toolContext, invocation, context) => {
      return execute(invocation.invocationId, params, context.abortSignal, (partial) =>
        onUpdate(partial),
      );
    },
  };
}
