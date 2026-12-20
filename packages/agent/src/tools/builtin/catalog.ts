import type { ToolCall, ToolCatalog, ToolDefinition, ToolScope } from "../../../tools/_kit/contract.js";
import { coordinationTools } from "../coordination/index.js";
import { botAdminTools } from "./bot-admin.js";
import { cardTools } from "./cards.js";
import { developerTools } from "./developer.js";
import { fileTools } from "./files.js";
import { memoryTools } from "./memory.js";
import { scheduleTools } from "./schedules.js";
import { secretTools } from "./secrets.js";
import type { BuiltinOperation, BuiltinServices } from "./services.js";
import { standingChoiceTools } from "./standing-choices.js";
import { viewTools } from "./views.js";
import { webTools } from "./web.js";

// The builtin and coordination catalogs (runner workstream A). Which tools a bot is offered stays
// decided where it is today (session-tools.ts `assembleRunTools`: the bot's own list, as Claude
// Code subagent `tools`, plus the run's facts); the catalog maps those names to definitions.

/**
 * The operation a call runs in, checked against the call's scope (P20: a run row resolved from
 * another space, user, bot or thread is refused), with the call's own signal so a stop cancels it.
 */
async function scopedOperation(
  services: BuiltinServices,
  call: ToolCall,
): Promise<BuiltinOperation> {
  const operation = await services.operation(call);
  const { run, bot, thread } = operation;
  const { scope } = call;
  if (
    run.spaceId !== scope.spaceId ||
    run.userId !== scope.userId ||
    run.botId !== scope.botId ||
    bot.id !== scope.botId ||
    thread.id !== scope.threadId
  )
    throw new Error(`Operation ${call.operationId} does not belong to this conversation.`);
  return { ...operation, context: { ...operation.context, signal: call.signal } };
}

/** Every builtin and coordination definition, by stored name. */
export function builtinDefinitions(base: BuiltinServices): ToolDefinition[] {
  const services: BuiltinServices = { ...base, operation: (call) => scopedOperation(base, call) };
  return [
    ...memoryTools(services),
    ...fileTools(services),
    ...webTools(services),
    ...cardTools(services),
    ...scheduleTools(services),
    ...standingChoiceTools(services),
    ...viewTools(services),
    ...secretTools(services),
    ...botAdminTools(services),
    ...developerTools(services),
    ...coordinationTools(services),
  ];
}

/**
 * The two catalogs a session composes (workstream D, `tools/catalog.ts`). `offered` is the names
 * the bot is offered for this scope, as `assembleRunTools` lists them.
 */
export function builtinCatalogs(
  services: BuiltinServices,
  offered: (scope: Omit<ToolScope, "roleId">) => Promise<readonly string[]>,
): ToolCatalog[] {
  const definitions = builtinDefinitions(services);
  return (["builtin", "coordination"] as const).map((family) => ({
    family,
    async load(scope) {
      const names = new Set(await offered(scope));
      return definitions.filter(
        (definition) => definition.family === family && names.has(definition.name),
      );
    },
  }));
}
