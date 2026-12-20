import { redactSecrets } from "@rakazo/core";
import {
  browserActFromTool,
  browserNavigateFromTool,
  browserSnapshotFromTool,
} from "@rakazo/adapters/modules/browser-tools";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import { unchangedVisualStreakAfterPageBrowser } from "@rakazo/adapters/modules/computer-tools";
import { redactConnectorPayload } from "@rakazo/adapters/modules/connector-safety";
import { retainRecruitingWebMaterial } from "@rakazo/adapters/modules/recruiting/candidates/candidates-tool";
import { resolveLoginFill } from "@rakazo/adapters/modules/secrets/bot-secrets";
import { webFetchFromTool, webSearchFromTool } from "@rakazo/adapters/modules/web/web-tools";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { actorOf, defineBuiltin, orThrow, sourceTool } from "./define.js";
import { assertScreenFree, onScreen } from "./screen.js";
import type { BuiltinServices } from "./services.js";

// Web search, page fetch and the page browser (moved from the executor closure, `applyToolNow`).

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function webTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("web_search"), "read", async (args, call) => {
      const { context } = await services.operation(call);
      return orThrow(await webSearchFromTool(services.web, context, args));
    }),
    defineBuiltin(tool("web_fetch"), "read", async (args, call) => {
      const { deps, web } = services;
      const { run, bot, thread, context, secrets } = await services.operation(call);
      const fetched = await webFetchFromTool(web, context, args);
      if ("error" in fetched || !deps.artifacts)
        return orThrow(redactConnectorPayload(fetched, secrets.values));
      const result = {
        ...fetched,
        url: redactSecrets(fetched.url, secrets.values),
        title: redactSecrets(fetched.title, secrets.values),
        text: redactSecrets(fetched.text, secrets.values),
      };
      const sourceMaterial = await retainRecruitingWebMaterial(
        { prisma: deps.prisma, artifacts: deps.artifacts },
        { actor: actorOf(run), runId: run.id, threadId: thread.id, botId: bot.id },
        result,
        context,
      );
      return { ...result, ...(sourceMaterial ? { sourceMaterial } : {}) };
    }),
    ...(["browser_navigate", "browser_snapshot", "browser_act"] as const).map((name) =>
      defineBuiltin(
        tool(name),
        name === "browser_snapshot" ? "read" : "internal",
        async (args, call) => {
          const { deps, browser } = services;
          const env = await services.operation(call);
          const { run, context, secrets, computer } = env;
          await assertScreenFree(deps, env);
          if (name !== "browser_snapshot") computer.markDirty();
          // Pages can echo a filled login (e.g. a username field), so scrub every page result.
          const redactions = () => [...secrets.values];
          const read =
            name === "browser_navigate"
              ? browserNavigateFromTool
              : name === "browser_snapshot"
                ? browserSnapshotFromTool
                : null;
          return onScreen(async () => {
            const result = read
              ? redactConnectorPayload(
                  await read(browser, await computer.get(), context, args),
                  redactions(),
                )
              : await browserActFromTool(browser, await computer.get(), context, args, {
                  redactions,
                  resolveSecretFill: async (step) => {
                    const resolved = await resolveLoginFill({
                      prisma: deps.prisma,
                      secretStore: deps.secretStore,
                      scope: run,
                      name: step.secret,
                      field: step.field,
                    });
                    if ("error" in resolved) return resolved;
                    secrets.register(resolved.redactions);
                    return { text: resolved.text, origin: resolved.origin };
                  },
                });
            computer.visual.streak = unchangedVisualStreakAfterPageBrowser(
              computer.visual.streak,
              name,
              result,
            );
            return orThrow(result);
          });
        },
      ),
    ),
  ];
}
