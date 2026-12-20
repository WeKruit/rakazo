import type { AgentLane, AgentTool } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-agent-core";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  catalogEntries,
  fitsNameIndexBudget,
  formatNameIndexText,
  searchCatalog,
  TOOL_SEARCH,
  TOOL_SEARCH_LIMIT,
} from "@rakazo/adapters/modules/lazy-tool-catalog";

/**
 * The one search over every connector's deferred tools (Claude Code's MCP tool search). A found
 * tool joins the lane's active tools, which Pi reads at each step, so the model calls it by its
 * own name from the next step on.
 */
export function createToolSearch(deferred: readonly ConnectorTool[]): {
  tool: AgentTool;
  /** The lane whose active tools a search adds to. */
  bind(lane: AgentLane): void;
} {
  const entries = catalogEntries([...deferred]);
  const listing = searchCatalog(entries, {});
  const index = "index" in listing && fitsNameIndexBudget(listing.index) ? listing.index : [];
  let lane: AgentLane | undefined;
  const tool: AgentTool = {
    name: TOOL_SEARCH,
    label: TOOL_SEARCH,
    description: [
      "Search the connected tools not listed yet. A tool it finds is added to your tools and called by its name from your next step. Empty query lists names by source; group narrows to one source.",
      ...(index.length ? [formatNameIndexText(index)] : []),
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          maxLength: 200,
          description: "Words or tool names to find. Omit to list names by source.",
        },
        group: { type: "string", maxLength: 200, description: "Source to list or search within" },
        limit: { type: "integer", minimum: 1, maximum: TOOL_SEARCH_LIMIT },
      },
    } as never,
    async execute(_toolCallId, params) {
      const args = (params ?? {}) as Record<string, unknown>;
      const result = searchCatalog(entries, args);
      if ("tools" in result && result.tools.length && lane) {
        const active = await lane.getActiveTools(BACKGROUND_CONTEXT);
        const added = result.tools.map((hit) => hit.name).filter((name) => !active.includes(name));
        if (added.length) await lane.setActiveTools([...active, ...added], BACKGROUND_CONTEXT);
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
    },
  };
  return {
    tool,
    bind(next) {
      lane = next;
    },
  };
}
