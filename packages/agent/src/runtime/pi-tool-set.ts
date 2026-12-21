import type { AgentHarnessTool } from "@earendil-works/pi-agent-core";
import { type TSchema, Type } from "@earendil-works/pi-ai";
import type { ToolDefinition, ToolScope } from "../../tools/_kit/contract.js";
import { buildOperations, type ToolFactoryOptions } from "../../tools/_kit/factory.js";

// The legacy Pi runtime's view of the runner's operations: Pi scheduling, replay, invocation
// context and TypeBox schemas. Claude serves the same operations natively (claude-tool-server.ts).

export interface SessionToolSet {
  tools: AgentHarnessTool<ToolScope>[];
  activeTools: string[];
  byName: ReadonlyMap<string, ToolDefinition>;
}

/** Adapt scheduling, replay and context at the Pi boundary. */
export function piToolSet({ tools, byName }: ReturnType<typeof buildOperations>): SessionToolSet {
  return {
    byName,
    activeTools: tools.filter(({ definition }) => !definition.deferred).map(({ name }) => name),
    tools: tools.map(({ definition, execute, parameters, ...schema }): AgentHarnessTool<ToolScope> => ({
      ...schema,
      // A send tool's schema gains confirmed_by; Pi validates it as the TypeBox schema it was.
      parameters: (definition.effect === "send" ? Type.Unsafe(parameters) : parameters) as TSchema,
      label: definition.name,
      ...(definition.executionMode ? { executionMode: definition.executionMode } : {}),
      replay: definition.effect === "read" ? "safe" : "never",
      async execute(toolCallId, params, onUpdate, scope, invocation, context) {
        if (!context.abortSignal) throw new Error("No operation signal");
        return execute((params ?? {}) as Record<string, unknown>, {
          scope,
          toolCallId,
          invocationId: invocation.invocationId,
          operationId: invocation.operationId,
          signal: context.abortSignal,
          progress: (partial, update) => onUpdate(partial, update),
          memo: { getMemo: invocation.getMemo, setMemo: invocation.setMemo },
        });
      },
    })),
  };
}

export function buildToolSet(definitions: readonly ToolDefinition[], options: ToolFactoryOptions) {
  return piToolSet(buildOperations(definitions, options));
}

export function toHarnessTool(definition: ToolDefinition, options: ToolFactoryOptions) {
  return buildToolSet([definition], options).tools[0]!;
}
