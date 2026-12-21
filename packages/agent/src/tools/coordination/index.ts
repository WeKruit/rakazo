import type { MessageBlock } from "@rakazo/contracts";
import { agentRequestProgress } from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import { roleRequestProgress } from "@rakazo/domain/search";
import { waitForBackgroundWork } from "@rakazo/adapters/modules/background-wait";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import { delegateWork } from "@rakazo/adapters/modules/delegate-work";
import { listThreadBackgroundTasks, stopBackgroundTask } from "@rakazo/adapters/modules/thread-stop";
import { stopConversationWork } from "@rakazo/adapters/modules/stop-work";
import {
  clampUserProgressMessage,
  isProgressMessageTruncated,
  isUserProgressClientNonce,
  userProgressClientNonce,
} from "@rakazo/adapters/modules/user-progress";
import { waitWithCountdown } from "@rakazo/adapters/modules/work-estimate";
import { publishMessage } from "../../runtime/run-projection.js";
import { defineBuiltin, sourceTool } from "../builtin/define.js";
import type { BuiltinOperation, BuiltinServices } from "../builtin/services.js";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";

// Coordination: giving work out, waiting for it, stopping it, and a progress note to the person
// (moved from the executor closure, `applyToolNow`; Workloop
// agent / wait / job_cancel, Claude Code Agent). The hand-off code itself stays in its modules
// (delegate-work.ts, child-jobs.ts, background-wait.ts, stop-work.ts).

const tool = (name: string) => sourceTool(builtinAgentTools, name);
const coordination = { family: "coordination" } as const;

type Db = BuiltinServices["deps"]["prisma"];
type RecruiterRequest = {
  messageId: string;
  words: string;
  originalRequestId?: string | null;
  handedRequest?: string;
};

/** The operation's first input, or the steer that Pi actually consumed at a message boundary. */
async function consumedRequest(
  db: Db,
  sessionId: string,
  { run, steeredMessage }: BuiltinOperation,
): Promise<RecruiterRequest | undefined> {
  const select = { kind: true, messageId: true, trigger: true, payload: true } as const;
  let delivered = await db.sessionInput.findFirst({
    where: {
      sessionId,
      operationId: run.id,
      deliveredAt: { not: null },
      ...(steeredMessage ? { messageId: steeredMessage.id } : {}),
    },
    orderBy: { seq: "asc" },
    select,
  });
  let messageId = steeredMessage?.id ?? delivered?.messageId ?? run.sourceMessageId;
  if (!messageId) return;
  const input = delivered?.payload as { internal?: boolean; wakeKey?: string } | null;
  // A completed job's wake belongs to the request actually sent to that child. The server
  // recorded its delivery key on the child's request. A later user message cannot retarget it.
  if (input?.internal && input.wakeKey?.startsWith("child-job:")) {
    const job = await db.childJob.findFirst({
      where: {
        id: input.wakeKey.slice("child-job:".length),
        spaceId: run.spaceId,
        userId: run.userId,
        parentThreadId: run.threadId,
        parentBotId: run.botId,
      },
      select: { childThreadId: true, childBotId: true, messageIds: true },
    });
    if (!job) return;
    const prefix = "job-request:recruiter-words:";
    const suffix = `:${job.childBotId}`;
    const sent = await db.message.findFirst({
      where: {
        threadId: job.childThreadId,
        id: { in: job.messageIds },
        clientNonce: { startsWith: prefix, endsWith: suffix },
      },
      orderBy: { seq: "desc" },
      select: { clientNonce: true },
    });
    const sourceId = sent?.clientNonce?.slice(prefix.length, -suffix.length);
    if (!sourceId) return;
    messageId = sourceId;
    delivered = await db.sessionInput.findFirst({
      where: { sessionId, messageId, deliveredAt: { not: null } },
      orderBy: { seq: "asc" },
      select,
    });
    if (!delivered) return;
  }
  if (delivered?.kind === "cardAnswer") {
    const card = delivered.payload as { runId?: string; text?: string } | null;
    const original = card?.runId
      ? await db.run.findFirst({
          where: {
            id: card.runId,
            spaceId: run.spaceId,
            userId: run.userId,
            threadId: run.threadId,
            botId: run.botId,
          },
          select: { sourceMessageId: true },
        })
      : run;
    return { messageId, words: card?.text ?? "", originalRequestId: original?.sourceMessageId };
  }
  if (steeredMessage || (delivered?.trigger ?? run.trigger) === "user")
    return { messageId, words: steeredMessage?.text ?? "" };

  // A request arriving from another agent already contains the source words, files and selection.
  // Only a job recorded for this recipient may pass that request on.
  if (!(delivered?.payload as { internal?: boolean } | null)?.internal) return;
  const job = await db.childJob.findFirst({
    where: {
      spaceId: run.spaceId,
      userId: run.userId,
      childThreadId: run.threadId,
      childBotId: run.botId,
      messageIds: { has: messageId },
    },
    select: { id: true },
  });
  if (!job) return;
  const received = await db.message.findFirst({
    where: { threadId: run.threadId, id: messageId },
    select: { blocks: true },
  });
  const blocks = (Array.isArray(received?.blocks) ? received.blocks : []) as MessageBlock[];
  for (const block of blocks) {
    if (block.kind === "bot_message_received" && block.intent === "request")
      return { messageId, words: block.recruiterWords ?? "", handedRequest: block.text };
    if (block.kind === "handoff" && block.reportBack && block.toBotId === run.botId)
      return { messageId, words: "", handedRequest: block.text };
  }
}

export function coordinationTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(
      tool("delegate_work"),
      "internal",
      async (args, call) => {
        const { deps } = services;
        const env = await services.operation(call);
        const { run, bot, thread, secrets } = env;
        const request = await consumedRequest(deps.prisma, call.scope.sessionId, env);
        if (!request)
          return { error: "Not given: this turn has no recruiter request to hand over." };
        const given = await delegateWork(
          {
            deps,
            run,
            bot: { id: bot.id, name: bot.name },
            groupId: thread.groupId,
            ...request,
            deliveryKey: `recruiter-words:${request.messageId}`,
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
      async (args, call) => {
        const { run, thread: role } = await services.operation(call);
        if (Object.keys(args).some((key) => !["operation", "kind", "id"].includes(key)))
          throw new Error(
            "Use a listed task kind and id for stop. Only stop_all addresses all tasks.",
          );
        if (args.operation === "stop") {
          const { kind, id } = args;
          if (
            (kind !== "run" && kind !== "cloud_agent" && kind !== "agent_run") ||
            typeof id !== "string" ||
            !id.trim()
          )
            throw new Error("Choose the exact task kind and id returned by list.");
          if (kind === "run" && id === run.id)
            throw new Error("Choose a background task other than this conversation turn.");
          return stopBackgroundTask(services.deps, run, { kind, id });
        }
        if (args.id !== undefined || args.kind !== undefined)
          throw new Error("A task kind and id can only be used with stop.");
        // The role's current request is work too: an open find-N request keeps collecting and
        // reporting after its search ends, and only stop_all closes it (stage 12-06 nurse role).
        const requestProgress = async () =>
          role?.activeRecruitingRoleId
            ? {
                progress: agentRequestProgress(
                  await roleRequestProgress(services.deps.prisma, {
                    ...run,
                    roleId: role.activeRecruitingRoleId,
                  }),
                ),
              }
            : {};
        if (args.operation === "list")
          return {
            tasks: (await listThreadBackgroundTasks(services.deps.prisma, run)).filter(
              (task) => task.kind !== "run" || task.id !== run.id,
            ),
            ...(await requestProgress()),
          };
        if (args.operation !== "stop_all")
          throw new Error(
            "Choose list, stop for one listed task, or stop_all for all conversation work.",
          );
        const stopped = await stopConversationWork(services.deps, run);
        return {
          ok: true,
          ...stopped,
          ...(await requestProgress()),
          note: "Conversation work stopped. Saved results remain available. Each cancellation request's outcome is in its provider observation.",
        };
      },
      { ...coordination, prepareArguments: (raw) => raw },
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
