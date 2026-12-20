import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { TSchema } from "@earendil-works/pi-ai";
import { Type } from "@earendil-works/pi-ai";
import { operationParameterVariants } from "@rakazo/adapters/modules/lazy-tool-catalog";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";

/**
 * A recruiting tool's description and schema, from the one place they are written today
 * (builtin-tools.ts `builtinAgentTools`), so the model reads the same text either way.
 */
export function recruitingToolText(name: string): { description: string; parameters: TSchema } {
  const tool = builtinAgentTools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`No built-in tool ${name}`);
  const signatures = operationParameterVariants(tool.inputSchema).map(item => item.signature);
  return {
    description: signatures.length
      ? tool.description + "\nUse only the fields listed for the selected operation (? means optional). " + signatures.join(" | ")
      : tool.description,
    parameters: Type.Unsafe(tool.inputSchema as Record<string, unknown>) as unknown as TSchema,
  };
}

/** Arguments as the effect row stores them. */
export function asRequest(args: Record<string, unknown>): JsonValue {
  return JSON.parse(JSON.stringify(args)) as JsonValue;
}
