import { redactSecrets } from "@rakazo/core";
import { waitForBackgroundWork } from "../../../background-wait.js";
import { builtinAgentTools } from "../../../builtin-tools.js";
import { delegateWork } from "../../../delegate-work.js";
import { newestRecruiterMessage } from "../../../global-role-writes.js";
import { stopConversationWork } from "../../../stop-work.js";
import {
  clampUserProgressMessage,
  isProgressMessageTruncated,
  isUserProgressClientNonce,
  userProgressClientNonce,
} from "../../../user-progress.js";
import { waitWithCountdown } from "../../../work-estimate.js";
import { publishMessage } from "../../run-projection.js";
import { defineBuiltin, sourceTool } from "../builtin/define.js";
import type { BuiltinServices } from "../builtin/services.js";
import type { ToolDefinition } from "../contract.js";

// Coordination: giving work out, waiting for it, stopping it, and a progress note to the person
// (moved from the executor closure, `applyToolNow`; Workloop
// agent / wait / job_cancel, Claude Code Agent). The hand-off code itself stays in its modules
// (delegate-work.ts, child-jobs.ts, background-wait.ts, stop-work.ts).

const tool = (name: string) => sourceTool(builtinAgentTools, name);
const coordination = { family: "coordination" } as const;

export function coordinationTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(
      tool("delegate_work"),
      "internal",
      async (args, call) => {
        const { deps } = services;
        const env = await services.operation(call);
        const { run, bot, thread, secrets, recruiterMessage, steeredMessage } = env;
        // Only the recruiter's own words are handed over: their turn's, or the message they wrote
        // into a running turn. A turn woken by a returned result hands over the recruiter's newest
        // message, once per conversation it goes to.
        const woken =
          run.trigger === "bot_message" && !steeredMessage
            ? await newestRecruiterMessage(deps.prisma, thread.id)
            : undefined;
        const words =
          run.trigger === "user"
            ? (recruiterMessage?.text ?? "")
            : (steeredMessage?.text ?? woken?.text ?? "");
        // One delivery per recruiter message and role conversation, whichever turn gives it.
        const messageId =
          steeredMessage?.id ??
          (run.trigger === "user" ? (run.sourceMessageId ?? undefined) : woken?.messageId);
        const given = await delegateWork(
          {
            deps,
            run,
            bot: { id: bot.id, name: bot.name },
            groupId: thread.groupId,
            words,
            deliveryKey: messageId ? `recruiter-words:${messageId}` : call.invocationId,
            redact: (text) => redactSecrets(text, secrets.values),
            showRoleCard: (role) =>
              publishMessage(deps, run, "bot", [{ kind: "role_link", ...role }]),
          },
          args,
        );
        if ("error" in given) return given;
        // The work and its result are the agent's; this turn ends here, the way a hand-off passes
        // control (OpenAI Agents SDK handoffs; Pi's terminate). A request already given ends
        // nothing, so the role's answer that woke the turn is passed on.
        return {
          content: [{ type: "text", text: JSON.stringify(given) }],
          details: given,
          terminate: !("alreadyGiven" in given),
        };
      },
      coordination,
    ),
    defineBuiltin(
      tool("wait_for_work"),
      "read",
      async (args, call) => {
        const { deps } = services;
        const { run } = await services.operation(call);
        const waitStartedAt = new Date();
        return waitWithCountdown(
          deps.prisma,
          { spaceId: run.spaceId, threadId: run.threadId },
          typeof args.timeout_seconds === "number" ? args.timeout_seconds : undefined,
          (timeoutSeconds) =>
            waitForBackgroundWork(deps.prisma, {
              threadId: run.threadId,
              selfRunId: run.id,
              ids: Array.isArray(args.ids) ? args.ids.map(String) : undefined,
              mode: args.mode === "any" ? "any" : "all",
              timeoutSeconds,
              signal: call.signal,
              // A message steered into this operation since the wait began ends the wait, so the
              // model reads it at its next step.
              userMessageWaiting: async () =>
                Boolean(
                  await deps.prisma.sessionInput.findFirst({
                    where: {
                      operationId: run.id,
                      kind: { in: ["message", "cardAnswer"] },
                      deliveredAt: { gt: waitStartedAt },
                    },
                    select: { id: true },
                  }),
                ),
            }),
        );
      },
      coordination,
    ),
    defineBuiltin(
      tool("stop_work"),
      "internal",
      async (_args, call) => {
        const { run } = await services.operation(call);
        const stopped = await stopConversationWork(services.deps, run);
        return {
          ok: true,
          ...stopped,
          note: "Stopped. Searches already sent finish at the provider, but nothing more is collected or shown from them.",
        };
      },
      coordination,
    ),
    defineBuiltin(
      tool("message_user"),
      "internal",
      async (args, call) => {
        const { deps } = services;
        const { run, secrets } = await services.operation(call);
        const rawMessage = redactSecrets(String(args.message ?? ""), secrets.values);
        if (!rawMessage.trim()) throw new Error("message is required");
        const text = clampUserProgressMessage(rawMessage);
        const truncated = isProgressMessageTruncated(rawMessage);
        // Each progress note of a run is its own message, numbered from the notes already posted.
        const posted = await deps.prisma.message.findMany({
          where: { runId: run.id, role: "bot" },
          select: { clientNonce: true },
        });
        const index = posted.filter((row) => isUserProgressClientNonce(row.clientNonce)).length;
        await publishMessage(
          deps,
          run,
          "bot",
          [{ kind: "text", text }],
          true,
          userProgressClientNonce(run.id, index),
        );
        return truncated
          ? {
              ok: true,
              truncated: true,
              note: "This progress update was cut off at 500 characters and the user only saw the truncated version above.",
            }
          : { ok: true };
      },
      coordination,
    ),
  ];
}
