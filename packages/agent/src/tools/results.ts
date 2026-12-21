import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { readsSkillFile } from "@rakazo/adapters/modules/agent-skills";
import { shortenToolResultText } from "@rakazo/adapters/modules/context-selection";
import { boundAgentToolResult } from "@rakazo/adapters/modules/pi-runtime";
import type { StoredToolOutput, ToolOutputStore } from "@rakazo/adapters/modules/pi-runtime-limits";
import { clipWithFullOutput, spillRequiredResult } from "@rakazo/adapters/modules/pi-runtime-limits";
import { VERBATIM_TOOL_RESULTS } from "@rakazo/adapters/modules/runtime-context";
import type { ToolCall } from "../../tools/_kit/contract.js";
import type { ToolFactoryOptions } from "../../tools/_kit/factory.js";

// Result bounding and the full output store, as session-tools.ts `toAgentTool` does it today:
// a long text result is shortened for the model and its full text kept as an artifact the model
// can read on demand (Claude Code and Pi keep an oversized result as a file). Results the model
// must read whole (VERBATIM_TOOL_RESULTS, a skill file) are kept whole and spilled to the store
// only past the context window. Workstream D passes `boundToolResult` as the factory's `bound`.

const TEXT_LIMIT = 12_000;

/** Tools that already read durable stored data; re-saving their pages would only duplicate it. */
const STORED_DATA_READ_TOOLS: ReadonlySet<string> = new Set([
  "artifact_read",
  "read_history",
  "search_history",
]);

export interface ToolResultBounds {
  /** Keeps a clipped result's full text; absent when the deployment has no artifact store. */
  store?(
    output: { name: string; invocationId: string; text: string },
    call: ToolCall,
  ): Promise<StoredToolOutput | undefined>;
  /** The context window of the model this operation runs on. */
  contextWindow(call: ToolCall): number;
}

export function boundToolResult(
  bounds: ToolResultBounds,
): NonNullable<ToolFactoryOptions["bound"]> {
  return async (result, name, call) => {
    const store: ToolOutputStore | undefined =
      bounds.store && !STORED_DATA_READ_TOOLS.has(name)
        ? (text) => bounds.store!({ name, invocationId: call.invocationId, text }, call)
        : undefined;
    // A read_file result names the file it read, so a skill file is known from it.
    if (VERBATIM_TOOL_RESULTS.has(name) || readsSkillFile(name, result.details))
      return spillRequiredResult(result, store, bounds.contextWindow(call));
    const content = await Promise.all(
      result.content.map(async (part) =>
        part.type === "text"
          ? {
              ...part,
              text: await clipWithFullOutput(
                part.text,
                (full) => shortenToolResultText(full, TEXT_LIMIT, { name }),
                store,
                TEXT_LIMIT,
              ),
            }
          : part,
      ),
    );
    return boundAgentToolResult({ ...result, content } as AgentToolResult<unknown>, store);
  };
}
