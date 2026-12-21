import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { ToolCatalog, ToolDefinition, ToolScope } from "../../tools/_kit/contract.js";

// The tools one session offers: every family's catalog (workstreams A–C), narrowed to the names
// this agent is assigned. The assignment is the agent's own list (Claude Code subagent `tools`);
// until plan step 9 narrows it, it is the list `assembleRunTools` gives the agent today, so the
// cut-over changes which code runs a tool, never which tools an agent has.

/**
 * The definitions of the assigned names, in assignment order. A name two catalogs both define,
 * or an assigned name no catalog defines, is an error: the session would otherwise offer a tool
 * that runs nothing, or the wrong one.
 */
export async function loadAssignedTools(
  catalogs: readonly ToolCatalog[],
  scope: Omit<ToolScope, "roleId">,
  assigned: readonly string[],
  discovered: readonly ConnectorTool[],
): Promise<ToolDefinition[]> {
  const loaded = await Promise.all(catalogs.map((catalog) => catalog.load(scope, discovered)));
  const byName = new Map<string, ToolDefinition>();
  for (const definitions of loaded)
    for (const definition of definitions) {
      if (byName.has(definition.name))
        throw new Error(`Tool ${definition.name} is defined by two catalogs`);
      byName.set(definition.name, definition);
    }
  const names = [...new Set(assigned)];
  const missing = names.filter((name) => !byName.has(name));
  if (missing.length) throw new Error(`No definition for assigned tools: ${missing.join(", ")}`);
  return names.map((name) => byName.get(name)!);
}
