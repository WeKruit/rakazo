import { randomUUID } from "node:crypto";
import { COMPUTER_COMMAND_OUTPUT_MAX_CHARS } from "@rakazo/contracts";
import { redactSecrets, sandboxCommandTimeoutMs } from "@rakazo/core";
import { redactShellStreams } from "@rakazo/adapters/modules/agent-environment";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import { executeCloudAgentTool } from "@rakazo/adapters/modules/cloud-agent-service";
import { CLOUD_AGENT_TOOL_NAMES } from "@rakazo/adapters/modules/cloud-agent-tools-select";
import { BACKGROUND_WORK_LAUNCH } from "@rakazo/adapters/modules/computer-idle";
import { EGRESS_ALL_SITES, EGRESS_RULE_KIND, egressHost } from "@rakazo/adapters/modules/computer-network";
import { resolveBotWorkspaceCwd, resolveBotWorkspacePath } from "@rakazo/adapters/modules/computer-support";
import {
  computerVisualActionKey,
  parseComputerActions,
  unchangedVisualActionBlocked,
  unchangedVisualLoopToolResult,
} from "@rakazo/adapters/modules/computer-tools";
import { shellCommandEnvironment } from "@rakazo/adapters/modules/secrets/bot-secrets";
import { observeShellCommand, SHELL_STILL_RUNNING_NOTICE } from "@rakazo/adapters/modules/shell-command-stream";
import { DESKTOP_HELD_FOR_TAKEOVER_MESSAGE } from "@rakazo/adapters/modules/takeover-resume";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { defineBuiltin, sourceTool } from "./define.js";
import { assertScreenFree, formatObservation, onScreen } from "./screen.js";
import type { BuiltinServices } from "./services.js";
import { addMcpServer, appendComputerCommand, recordComputerAction } from "./workspace.js";

// Developer tools, moved as they are for the bots that have them today: the computer, the shell,
// apps, allowed sites, MCP servers and cloud coding agents (from the executor closure,
// `applyToolNow`). Plan step 12a takes them from recruiting agents; this move does not.

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function developerTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("computer_observe"), "read", async (_args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { context, computer } = env;
      await assertScreenFree(deps, env);
      return onScreen(async () =>
        formatObservation(env, await deps.sandbox.observe(await computer.get(), context)),
      );
    }),
    defineBuiltin(tool("computer_act"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { context, computer } = env;
      await assertScreenFree(deps, env);
      const actions = parseComputerActions(args.actions);
      const visualActionKey = computerVisualActionKey(actions);
      if (unchangedVisualActionBlocked(computer.visual.streak, actions)) {
        return unchangedVisualLoopToolResult(computer.visual.streak);
      }
      computer.markDirty();
      return onScreen(async () => {
        const result = await deps.sandbox.act(
          await computer.get(),
          {
            actions,
            observe: args.observe !== false,
            settleMs: Number(args.settle_ms ?? 350),
          },
          context,
        );
        return result.observation
          ? formatObservation(
              env,
              result.observation,
              `completed ${result.completed} computer action${result.completed === 1 ? "" : "s"}`,
              visualActionKey,
            )
          : { ok: true, completed: result.completed };
      });
    }),
    defineBuiltin(tool("shell"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { run, bot, context, secrets, computer, agentEnvironment } = env;
      const command = String(args.command ?? args.cmd ?? "");
      const cwd = resolveBotWorkspaceCwd(
        computer.mode,
        bot.id,
        args.cwd ? String(args.cwd) : undefined,
      );
      // Loaded per command so a command variable added, replaced, or removed mid-run
      // applies to the next command. Registered for redaction before anything runs.
      // A locked computer never holds a secret: its credentials are added at the edge.
      const commandEnvironment = computer.networkLocked()
        ? { env: {}, unsetEnv: [] }
        : await shellCommandEnvironment({
            prisma: deps.prisma,
            secretStore: deps.secretStore,
            scope: run,
            spaceEnvironment: agentEnvironment,
            registerRedactions: secrets.register,
            command,
          });
      computer.markDirty();
      const commandEvent = {
        executionId: call.invocationId,
        kind: "shell" as const,
        command: redactSecrets(command, secrets.values),
        cwd: redactSecrets(cwd ?? ".", secrets.values),
      };
      await appendComputerCommand(services, env, {
        ...commandEvent,
        status: "running",
        exitCode: null,
        output: "",
      });
      try {
        let latestOutput = "";
        let lastPublishedAt = 0;
        let publishTimer: ReturnType<typeof setTimeout> | undefined;
        const clearPublishTimer = () => {
          if (publishTimer) clearTimeout(publishTimer);
          publishTimer = undefined;
        };
        const publishRunning = (output: string, immediate = false) => {
          latestOutput = output.slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS);
          const send = () => {
            clearPublishTimer();
            lastPublishedAt = Date.now();
            void appendComputerCommand(services, env, {
              ...commandEvent,
              status: "running",
              exitCode: null,
              output: latestOutput,
            });
          };
          if (immediate || Date.now() - lastPublishedAt >= 400) {
            send();
            return;
          }
          if (!publishTimer) publishTimer = setTimeout(send, 400);
        };
        const commandOutput = (
          snapshot: { stdout: string; stderr: string },
          withholdPartial: boolean,
        ) => {
          const safe = redactShellStreams(snapshot, secrets.values, {
            withholdPartial,
          });
          return `${safe.stdout}${safe.stderr}`;
        };
        const observed = await observeShellCommand(
          deps.sandbox.execute(
            await computer.get(),
            {
              argv: [
                "bash",
                "-c",
                BACKGROUND_WORK_LAUNCH,
                "rakazo-background-launch",
                // Marker id must match sleepComputerIfIdle's probe (DB id), not ComputerRef.id
                // (providerRef via toComputerRef). Scope launches to this run for cancel teardown.
                computer.storedId,
                run.id,
                randomUUID(),
                command,
              ],
              cwd,
              env:
                Object.keys(commandEnvironment.env).length > 0 ? commandEnvironment.env : undefined,
              unsetEnv: commandEnvironment.unsetEnv,
              timeoutMs: sandboxCommandTimeoutMs(),
            },
            context,
          ),
          {
            secrets: secrets.values,
            onOutput: (snapshot) => {
              const output = commandOutput(snapshot, true);
              if (output) publishRunning(output);
            },
          },
        );
        if (observed.completion) {
          const completion = observed.completion.then(async (final) => {
            clearPublishTimer();
            await appendComputerCommand(services, env, {
              ...commandEvent,
              status: "done",
              exitCode: final.code,
              output: commandOutput(final, false).slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS),
            });
            return final;
          });
          void completion.catch(() => undefined);
          publishRunning(commandOutput(observed.result, true), true);
          return {
            stdout: observed.result.stdout,
            stderr: observed.result.stderr,
            code: null,
            running: true,
            notice: SHELL_STILL_RUNNING_NOTICE,
          };
        }
        clearPublishTimer();
        const redacted = observed.result;
        await appendComputerCommand(services, env, {
          ...commandEvent,
          status: "done",
          exitCode: redacted.code,
          output: commandOutput(redacted, false).slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS),
        });
        return redacted;
      } catch (error) {
        await appendComputerCommand(services, env, {
          ...commandEvent,
          status: "done",
          exitCode: 1,
          output: redactSecrets(
            error instanceof Error ? error.message : "command failed",
            secrets.values,
          ).slice(-COMPUTER_COMMAND_OUTPUT_MAX_CHARS),
        });
        throw error;
      }
    }),
    defineBuiltin(tool("open_path"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { bot, context, computer } = env;
      if (computer.heldForTakeover) throw new Error(DESKTOP_HELD_FOR_TAKEOVER_MESSAGE);
      const requestedPath = String(args.path ?? "");
      computer.markDirty();
      return onScreen(async () => {
        try {
          const result = await deps.sandbox.act(
            await computer.get(),
            {
              actions: [
                {
                  kind: "open",
                  path: /^https?:\/\//i.test(requestedPath)
                    ? requestedPath
                    : resolveBotWorkspacePath(computer.mode, bot.id, requestedPath),
                },
              ],
              observe: true,
              settleMs: 600,
            },
            context,
          );
          await recordComputerAction(services, call, env, "open_path", requestedPath);
          return result.observation
            ? formatObservation(env, result.observation, `opened ${requestedPath}`)
            : { ok: true };
        } catch (error) {
          await recordComputerAction(services, call, env, "open_path", requestedPath, {
            error: error instanceof Error ? error.message : "could not open path",
          });
          throw error;
        }
      });
    }),
    defineBuiltin(tool("launch_app"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { context, computer } = env;
      if (computer.heldForTakeover) throw new Error(DESKTOP_HELD_FOR_TAKEOVER_MESSAGE);
      const application = String(args.application ?? "");
      computer.markDirty();
      return onScreen(async () => {
        try {
          const result = await deps.sandbox.act(
            await computer.get(),
            {
              actions: [
                {
                  kind: "focus",
                  application,
                  uri: args.uri ? String(args.uri) : undefined,
                },
              ],
              observe: true,
              settleMs: 600,
            },
            context,
          );
          await recordComputerAction(services, call, env, "launch_app", application);
          return result.observation
            ? formatObservation(env, result.observation, `launched ${application}`)
            : { ok: true };
        } catch (error) {
          await recordComputerAction(services, call, env, "launch_app", application, {
            error: error instanceof Error ? error.message : "could not launch app",
          });
          throw error;
        }
      });
    }),
    defineBuiltin(tool("allow_computer_site"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, computer } = await services.operation(call);
      const site = egressHost(String(args.site ?? ""));
      if (!site || site === EGRESS_ALL_SITES)
        return { error: "Name one site, for example pypi.org." };
      await deps.prisma.actionApprovalRule.upsert({
        where: {
          spaceId_createdByUserId_effect_matchKind_matchValue: {
            spaceId: run.spaceId,
            createdByUserId: run.userId,
            effect: "always_allow",
            matchKind: EGRESS_RULE_KIND,
            matchValue: site,
          },
        },
        create: {
          spaceId: run.spaceId,
          createdByUserId: run.userId,
          effect: "always_allow",
          matchKind: EGRESS_RULE_KIND,
          matchValue: site,
        },
        update: {},
      });
      const ready = computer.ready;
      if (ready) await computer.applyNetwork(ready);
      return { ok: `Your computer can now reach ${site}.` };
    }),
    defineBuiltin(tool("add_mcp_server"), "internal", (args, call) =>
      addMcpServer(services, call, args),
    ),
    ...[...CLOUD_AGENT_TOOL_NAMES].map((name) =>
      defineBuiltin(
        tool(name),
        name === "cloud_agent_status" ? "read" : "internal",
        async (args, call) => {
          const { deps, cloudAgent } = services;
          const { run, bot, context } = await services.operation(call);
          return executeCloudAgentTool(
            { ...deps, cloudAgent },
            { ...context, operationId: call.invocationId, botId: bot.id },
            run,
            name,
            args,
          );
        },
      ),
    ),
  ];
}
