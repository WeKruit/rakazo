import type { ConnectorTool } from "@rakazo/adapter-kit";
import { parametersFor } from "@rakazo/adapters/modules/pi-runtime";
import { withoutUndeclaredArguments } from "@rakazo/adapters/modules/pi-runtime-limits";
import { toolResultError } from "../../runtime/run-projection.js";
import type { ActionToolDefinition, ToolCall, ToolFamily, ToolOutput } from "../../../tools/_kit/contract.js";
import { ARGUMENT_REPAIRS } from "./repairs.js";

/**
 * One builtin definition from the tool the model is offered today (`builtinAgentTools` and its
 * siblings), so its name, description and schema keep one source. Its argument repair moves from
 * session-tools.ts with it; otherwise undeclared arguments are dropped, as today. A returned
 * `{ error }` is thrown (`orThrow`).
 */
export function defineBuiltin(
  source: ConnectorTool,
  effect: "read" | "internal",
  run: (args: Record<string, unknown>, call: ToolCall) => Promise<unknown>,
  options: {
    family?: Extract<ToolFamily, "builtin" | "coordination">;
    prepareArguments?: (raw: Record<string, unknown>) => Record<string, unknown>;
  } = {},
): ActionToolDefinition {
  return {
    name: source.name,
    description: source.description,
    parameters: parametersFor(source),
    family: options.family ?? "builtin",
    effect,
    ...(source.deferred ? { deferred: true } : {}),
    prepareArguments: (raw) => {
      const args = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const repair = options.prepareArguments ?? ARGUMENT_REPAIRS[source.name];
      return repair ? repair(args) : withoutUndeclaredArguments(args, source.inputSchema);
    },
    run: async (args, call) => orThrow(await run(args, call)) as ToolOutput,
  };
}

/**
 * A `{ error }` result (the closure's and the domain functions' shape) becomes the thrown failure
 * Pi expects (`AgentTool`: throw on failure). Its other fields are facts too, so they stay in the
 * message.
 */
export function orThrow<T>(result: T): T {
  const failure = toolResultError(result);
  if (failure === undefined) return result;
  const rest =
    result && typeof result === "object" && !Array.isArray(result)
      ? Object.keys(result).filter((key) => key !== "error")
      : [];
  if (typeof failure === "string" && rest.length === 0) throw new Error(failure);
  throw new Error(JSON.stringify(result));
}

/** The source tool of a stored name, from a list the model is offered today. */
export function sourceTool(tools: readonly ConnectorTool[], name: string): ConnectorTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`No offered tool ${name}`);
  return tool;
}

/** The recruiter a call acts for, as the recruiting services take it. */
export function actorOf(run: { spaceId: string; userId: string }) {
  return { spaceId: run.spaceId, userId: run.userId, email: "", isDeploymentOwner: false };
}

/** A Prisma unique-constraint violation (moved from executor.ts with the tools that check it). */
export function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}
