import type { ToolCatalog, ToolDefinition, ToolScope } from "../contract.js";
import { coordinationTools } from "../coordination/index.js";
import { botAdminTools } from "./bot-admin.js";
import { cardTools } from "./cards.js";
import { developerTools } from "./developer.js";
import { fileTools } from "./files.js";
import { memoryTools } from "./memory.js";
import { scheduleTools } from "./schedules.js";
import { secretTools } from "./secrets.js";
import type { BuiltinServices } from "./services.js";
import { viewTools } from "./views.js";
import { webTools } from "./web.js";

// The builtin and coordination catalogs (runner workstream A). Which tools a bot is offered stays
// decided where it is today (session-tools.ts `assembleRunTools`: the bot's own list, as Claude
// Code subagent `tools`, plus the run's facts); the catalog maps those names to definitions.

/** Every builtin and coordination definition, by stored name. */
export function builtinDefinitions(services: BuiltinServices): ToolDefinition[] {
  return [
    ...memoryTools(services),
    ...fileTools(services),
    ...webTools(services),
    ...cardTools(services),
    ...scheduleTools(services),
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
