import { AskUserInputSchema } from "@rakazo/contracts";
import { recruiterConnectBlock, redactSecrets, shortQuestion } from "@rakazo/core";
import { inputPausedToolResult } from "@rakazo/adapters/modules/approval-effect";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import { prepareRequestSecretArguments } from "@rakazo/adapters/modules/pi-runtime";
import { requestConnection } from "@rakazo/adapters/modules/request-connection";
import {
  botSecretToolView,
  findBotSecret,
  findCommandVariableConflict,
  resolveRequestSecretDestination,
  sameSecretDestination,
} from "@rakazo/adapters/modules/secrets/bot-secrets";
import {
  commitConsumedRunSecret,
  normalizeSecretAskPurpose,
  reconcileManagedConnection,
  runSecretKind,
  secretPausedToolResult,
  tryCompleteConnectionWithCode,
} from "@rakazo/adapters/modules/secrets/run-secret";
import { notifyRun, publishMessage } from "../../runtime/run-projection.js";
import {
  ASK_PLACEHOLDER,
  askActions,
  shortAskOptions,
  postHeldOpenQuestion,
  showAskCard,
  TAKEOVER_PLACEHOLDER,
} from "../ask-card.js";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { defineBuiltin, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

// Cards: a call that shows the person a card pauses with `terminate: true`, and the card's answer
// replaces its placeholder result (session-host.ts `cardAnswerPrompt`; Claude Code
// AskUserQuestion). Moved from session-tools.ts (`toAgentTool`) and the executor closure.

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function cardTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(
      tool("ask_user"),
      "internal",
      async (args, call) => {
        const parsed = AskUserInputSchema.safeParse(args);
        if (!parsed.success)
          throw new Error(
            "ask_user needs two to four unique, non-empty options or a valid requestedSchema.",
          );
        const { question } = parsed.data;
        const options = "options" in parsed.data ? parsed.data.options : undefined;
        const requestedSchema =
          "requestedSchema" in parsed.data ? parsed.data.requestedSchema : undefined;
        const prediction =
          "suggestedReply" in parsed.data && parsed.data.suggestedReply && !parsed.data.multiple
            ? { suggestedReply: parsed.data.suggestedReply }
            : {};
        const env = await services.operation(call);
        if ("keepWorking" in parsed.data && parsed.data.keepWorking && options) {
          const posted = await postHeldOpenQuestion(services, env, {
            toolCallId: call.toolCallId,
            text: question,
            actions: askActions(options),
            ...prediction,
            ...(parsed.data.multiple ? { multiple: true } : {}),
          });
          if (!posted) throw new Error("The card was not shown: this run is no longer live.");
          return {
            content: [
              {
                type: "text",
                text: "The card is posted and stays open until the user answers. Their answer arrives as their message.",
              },
            ],
            details: { ...args, heldOpen: true },
          };
        }
        const shown = await showAskCard(services, env, {
          toolCallId: call.toolCallId,
          text: question,
          ...(requestedSchema
            ? { requestedSchema }
            : {
                actions: askActions(options ?? []),
                ...prediction,
                ...("multiple" in parsed.data && parsed.data.multiple ? { multiple: true } : {}),
              }),
        });
        if (!shown) throw new Error("The card was not shown: this run is no longer live.");
        return {
          content: [{ type: "text", text: ASK_PLACEHOLDER }],
          details: args,
          terminate: true,
        };
      },
      {
        prepareArguments: (raw) => {
          const options = shortAskOptions(raw.options);
          const draft = typeof raw.suggestedReply === "string" ? raw.suggestedReply.trim() : "";
          return {
            // An over-long question loses its leading sentences instead of failing the card.
            question: shortQuestion(String(raw.question ?? "What should I use?")),
            // A missing or invalid options value stays as it is, so the schema can reject it.
            ...(options === undefined ? {} : { options }),
            // An invalid optional draft can be omitted. Never truncate away a condition.
            ...(draft && draft.length <= 200 && !raw.multiple && !raw.requestedSchema
              ? { suggestedReply: draft }
              : {}),
            ...(raw.multiple === undefined ? {} : { multiple: raw.multiple }),
            ...(raw.keepWorking === undefined ? {} : { keepWorking: raw.keepWorking }),
            ...(raw.requestedSchema === undefined ? {} : { requestedSchema: raw.requestedSchema }),
          };
        },
      },
    ),
    // The person takes the screen: the run waits on control like a card, and the hand-back
    // (done, skipped or expired) replaces this call's placeholder result (session-host.ts
    // `cardAnswerPrompt`; computer-control.ts `enqueueTakeoverContinuation`).
    defineBuiltin(
      tool("request_takeover"),
      "internal",
      async (args, call) => {
        const { deps } = services;
        const env = await services.operation(call);
        const { run, bot, thread, secrets, computer } = env;
        const reason = redactSecrets(String(args.reason ?? ""), secrets.values);
        // The run holds the computer's execution lease, so the person's takeover binds to it.
        await computer.get();
        await publishMessage(deps, run, "bot", [
          { kind: "computer", state: "Needs you", text: reason },
        ]);
        await computer.flush();
        const paused = await deps.events.pauseRunForTakeover({
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          runId: run.id,
          reason,
          computerId: computer.storedId,
        });
        if (!paused)
          throw new Error("The run could not wait for the takeover: it is no longer live.");
        await notifyRun(deps, run, {
          kind: "takeover",
          title: `${bot.name} needs you on the screen`,
          body: reason,
          botId: bot.id,
          threadId: thread.id,
        });
        return {
          content: [{ type: "text", text: TAKEOVER_PLACEHOLDER }],
          details: args,
          terminate: true,
        };
      },
      {
        prepareArguments: (raw) => ({ reason: String(raw.reason ?? "I need you on the screen.") }),
      },
    ),
    // Like request_secret: an unconnected MCP server pauses on a native connect card.
    defineBuiltin(tool("request_connection"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { run, bot, thread, computer } = env;
      const hideVendors = call.scope.hideVendors;
      const result = await requestConnection(
        deps.prisma,
        {
          spaceId: run.spaceId,
          userId: run.userId,
          botId: bot.id,
          threadId: thread.id,
          roleId: call.scope.roleId ?? undefined,
        },
        args,
        async (requested) => {
          const block = hideVendors ? recruiterConnectBlock(requested) : requested;
          // A reply written before the card stays above it: the card only names the service.
          await computer.flush();
          const paused = await deps.events.pauseRunForInput({
            spaceId: run.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            runId: run.id,
            blocks: [{ ...block, toolCallId: call.toolCallId }],
          });
          if (!paused) return false;
          await notifyRun(deps, run, {
            kind: "help",
            title: hideVendors ? block.text : `${bot.name} needs ${block.connection.name}`,
            body: block.connection.reason,
            botId: bot.id,
            threadId: thread.id,
          });
        },
      );
      if (result) return result;
      return inputPausedToolResult();
    }),
    // Protected input: a saved credential's value, or a one-time code for this run. The value is
    // stored by the card's answer and never reaches the model; the next call takes it.
    defineBuiltin(
      tool("request_secret"),
      "internal",
      async (args, call) => {
        const { deps } = services;
        const env = await services.operation(call);
        const { run, bot, thread, context, secrets, computer } = env;
        const resolvedSecret = resolveRequestSecretDestination(args);
        if (resolvedSecret.error) throw new Error(resolvedSecret.error);
        const destination = resolvedSecret.destination;
        const connectionId = resolvedSecret.connectionId;
        if (destination) {
          const existing = await findBotSecret(deps.prisma, run, destination.name);
          if (existing && !sameSecretDestination(existing, destination))
            throw new Error("Remove the existing credential before changing its destination.");
          const conflict = await findCommandVariableConflict(deps.prisma, run, destination);
          if (conflict)
            throw new Error(
              `Invalid credential destination — name: ${conflict} is already exported as the same variable.`,
            );
          if (existing && args.replace !== true)
            return { saved: true, ...botSecretToolView(existing) };
        }
        const storedSecret = await deps.prisma.secret.findFirst({
          where: { spaceId: run.spaceId, userId: run.userId, kind: runSecretKind(run.id) },
        });
        if (storedSecret) {
          const plaintext = await deps.secretStore.load(storedSecret.ciphertext, storedSecret.id);
          secrets.register([plaintext]);
          const purpose = String(args.purpose ?? "otp");
          // The stored value is deleted before the connection uses it, so a retry never resubmits
          // a single-use code.
          return commitConsumedRunSecret({
            deleteSecret: async () => {
              await deps.prisma.secret.delete({ where: { id: storedSecret.id } });
            },
            afterSecretTaken: async () => {
              const connectionResult = connectionId
                ? await tryCompleteConnectionWithCode(
                    deps.prisma,
                    deps.connectors,
                    run,
                    context,
                    connectionId,
                    plaintext,
                  )
                : undefined;
              return purpose === "password" && !connectionId
                ? {
                    ok: true,
                    submitted: true,
                    note: "The secret was not typed onto the computer.",
                  }
                : {
                    ok: true,
                    submitted: true,
                    ...(connectionResult
                      ? {
                          connected: connectionResult.connected,
                          ...(connectionResult.error
                            ? { connectionError: connectionResult.error }
                            : {}),
                        }
                      : {}),
                  };
            },
            persist: async () => true,
            onPersistFailed: undefined,
          });
        }
        if (connectionId) {
          const status = await reconcileManagedConnection(
            deps.prisma,
            deps.connectors,
            run,
            context,
            connectionId,
          );
          if (status === "connected") return { ok: true, submitted: true, connected: true };
        }
        await computer.flush();
        const paused = await deps.events.pauseRunForInput({
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          runId: run.id,
          blocks: [
            {
              kind: "ask",
              toolCallId: call.toolCallId,
              text: String(args.label ?? "Code"),
              input: "secret",
              ...(destination ? { credential: destination } : {}),
              purpose: normalizeSecretAskPurpose(args.purpose ? String(args.purpose) : undefined),
              status: "pending",
            },
          ],
        });
        if (!paused) throw new Error("Could not pause this run for protected input.");
        await notifyRun(deps, run, {
          kind: "help",
          title: `${bot.name} needs a code`,
          body: String(args.label ?? "Code"),
          botId: bot.id,
          threadId: thread.id,
        });
        return secretPausedToolResult();
      },
      { prepareArguments: prepareRequestSecretArguments },
    ),
  ];
}
