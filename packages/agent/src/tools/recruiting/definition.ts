import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { TSchema } from "@earendil-works/pi-ai";
import { Type } from "@earendil-works/pi-ai";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { operationParameterVariants } from "@rakazo/contracts";
import { builtinAgentTools } from "../../../tools/registry.js";

/**
 * Render signatures from the registry entry or its scoped variant.
 */
export function recruitingToolText(source: string | ConnectorTool): { description: string; parameters: TSchema } {
  const tool = typeof source === "string" ? builtinAgentTools.find((candidate) => candidate.name === source) : source;
  if (!tool) throw new Error(`No built-in tool ${source}`);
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
