import { BotSecretName } from "@rakazo/contracts";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import {
  forgetBotSecret,
  listBotSecrets,
  requestWithBotSecret,
} from "@rakazo/adapters/modules/secrets/bot-secrets";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { defineBuiltin, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

// The bot's saved credentials: list, forget, and an authenticated request that uses one (moved
// from the executor closure, `applyToolNow`). Asking for a new one is a card (cards.ts).

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function secretTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("list_secrets"), "read", async (_args, call) => {
      const { run } = await services.operation(call);
      return listBotSecrets(services.deps.prisma, run);
    }),
    defineBuiltin(tool("forget_secret"), "internal", async (args, call) => {
      const { deps } = services;
      const { run } = await services.operation(call);
      const parsed = BotSecretName.safeParse(args.name);
      if (!parsed.success) return { error: "A valid credential name is required." };
      return await forgetBotSecret(deps.prisma, run, parsed.data);
    }),
    defineBuiltin(tool("secret_request"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, context, secrets } = await services.operation(call);
      try {
        const result = await requestWithBotSecret({
          prisma: deps.prisma,
          secretStore: deps.secretStore,
          scope: run,
          request: args,
          signal: context.signal,
          remote: deps.secretHttp,
          registerRedactions: secrets.register,
        });
        return result;
      } catch {
        return { error: "Invalid authenticated request." };
      }
    }),
  ];
}
