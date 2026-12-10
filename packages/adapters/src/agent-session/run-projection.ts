import type { AgentMessage, HarnessEvent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type {
  AgentRuntimeEvent,
  AgentToolCompletion,
  JobPublisher,
  NotificationMessage,
  NotificationProvider,
} from "@rakazo/adapter-kit";
import { notificationRetryJob } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { UsageRecordedPayloadSchema } from "@rakazo/contracts";
import {
  appendTextSegment,
  appendToolCallSegment,
  callIdFromClientNonce,
  completeToolStep,
  createStreamingRedactor,
  hideModelNames,
  isBackgroundRunTrigger,
  isRecruitingSpawnKey,
  redactSecrets,
  truncatedPlainText,
  workActivityForTool,
  workStepDetail,
} from "@rakazo/core";
import type { AppendEventInput, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  appendEventsInTransaction,
  cancelRunsInTransaction,
  completedRunSummary,
  createThreadMessageInTransaction,
  recordUsage,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { isToolPauseResult } from "../approval-effect.js";
import { sanitizeConnectorError } from "../connector-safety.js";
import { estimateCatalogTokenCostUsd } from "../pi-models.js";
import { normalizePiUsage, PI_PRICING_VERSION } from "../pi-usage.js";
import { isFailedToolResult, toolResultError } from "./tool-result-error.js";

export { toolResultError } from "./tool-result-error.js";

import { TAKEOVER_RESUME_CHECKPOINTS } from "../takeover-resume.js";
import { userProgressClientNonce } from "../user-progress.js";

/**
 * Agent output projected into the rows the web app reads: `tasks`, `runs`, `messages`, `events`
 * and `usage_records`.
 */

export interface RunProjectionDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "append" | "notify" | "publishTransient">;
  jobs: Pick<JobPublisher, "enqueue">;
  notifications?: NotificationProvider;
  /** Secret values that never reach a projected row. */
  secrets?: string[];
  /** A tool's stored name from the name the model called it by (events, steps, screens). */
  storedToolName?(name: string): string;
}

/** The (thread, agent) whose lane this projection writes for. */
export interface RunProjectionKey {
  spaceId: string;
  userId: string;
  threadId: string;
  botId: string;
  /** The Pi session the lane writes, so each reply names its entry and can be replayed. */
  sessionId?: string;
}

/** The input that started a run: its trigger and the message it answers. */
export interface RunInput {
  model?: { provider: string; id: string };
  trigger: string;
  sourceMessageId?: string | null;
  prompt?: string;
  /** The answer to the card the agent's waiting run showed: this run continues that one. */
  cardAnswer?: boolean;
  /** The routine whose prompt starts this run. */
  routineId?: string;
  /** A routine's scheduled occurrence this run fired for. */
  scheduledFor?: string;
}

/** `input` is required on `run_start`; other events need nothing. */
export interface RunProjectionContext {
  input?: RunInput;
}

/** A user message handed to Pi, carrying the ids of the rows it came from. */
export type RakazoUserMessage = UserMessage & { rakazoInputId?: string; rakazoMessageId?: string };

interface RunTarget {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
}

/** A tool step as the reply's steps block and the `agent.tool.called` row record it. */
export interface ToolStepStart {
  name: string;
  executionId: string;
  args: Record<string, unknown>;
  startedAt: string;
  activity: string;
  detail?: string;
}

/** The topic a step may show beside its label, as a payload field. */
function stepDetail(name: string, args: unknown): { detail?: string } {
  const detail = workStepDetail(name, args);
  return detail ? { detail } : {};
}

function isAuditableToolResult(value: unknown): value is {
  kind: "agent_tool_result";
  content: unknown[];
  details: unknown;
} {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "agent_tool_result" &&
    Array.isArray((value as { content?: unknown }).content)
  );
}

export function toolCompletionFromResult(
  base: Pick<AgentToolCompletion, "name" | "executionId" | "durationMs">,
  result: unknown,
): AgentToolCompletion {
  const paused = isToolPauseResult(result);
  if (isFailedToolResult(result)) return { ...base, error: result.error, paused };
  return { ...base, result, paused };
}

/** A contact lookup's counts only (no people), so its cost is auditable. */
function contactLookupCounts(result: unknown) {
  const object = (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const summary = [result, object(result)?.details, object(result)?.result]
    .map((value) => object(object(value)?.structuredContent))
    .find((value) => value?.source === "local_contact_lookup")?.summary;
  const counts = Object.entries(object(summary) ?? {}).filter(
    ([, value]) => typeof value === "number",
  );
  return counts.length ? Object.fromEntries(counts) : undefined;
}

export function toolCompletionAuditPayload(
  completion: AgentToolCompletion,
  secrets: string[] = [],
): Record<string, unknown> {
  const durationMs = Number.isFinite(completion.durationMs)
    ? Math.max(0, Math.round(completion.durationMs))
    : 0;
  const error =
    completion.error === undefined ? toolResultError(completion.result) : completion.error;
  const payload: Record<string, unknown> = {
    name: redactSecrets(completion.name, secrets),
    executionId: redactSecrets(completion.executionId, secrets),
    durationMs,
    outcome: completion.paused ? "paused" : error === undefined ? "succeeded" : "error",
  };
  const delivery = (completion.result as { details?: { deliveryStatus?: unknown } } | null)?.details
    ?.deliveryStatus;
  if (delivery === "unknown" || delivery === "queued") payload.deliveryStatus = delivery;
  if (error !== undefined) {
    payload.error = sanitizeConnectorError(error, secrets);
  }
  const lookup = contactLookupCounts(completion.result);
  if (lookup) payload.lookup = lookup;
  if (!isAuditableToolResult(completion.result)) return payload;

  payload.contentTypes = completion.result.content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const type = (part as { type?: unknown }).type;
    return type === "text" || type === "image" ? [type] : [];
  });
  const details = completion.result.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return payload;
  }
  const record = details as Record<string, unknown>;
  if (typeof record.frameId === "string") {
    payload.frameId = redactSecrets(record.frameId, secrets);
  }
  if (typeof record.capturedAt === "string") {
    payload.capturedAt = record.capturedAt;
  }
  if (typeof record.width === "number" && Number.isFinite(record.width)) {
    payload.width = record.width;
  }
  if (typeof record.height === "number" && Number.isFinite(record.height)) {
    payload.height = record.height;
  }
  return payload;
}

/** Timing shares the existing audit log; a missing diagnostic must never fail paid work. */
async function appendUsageTimingAudit(
  deps: { events: Pick<ThreadEvents, "append"> },
  target: { spaceId: string; threadId: string; botId: string; runId: string },
  event: Extract<AgentRuntimeEvent, { type: "usage" }>,
): Promise<void> {
  const payload = UsageRecordedPayloadSchema.safeParse({
    callId: event.callId,
    ...event.timing,
  });
  if (!payload.success) return;
  try {
    await deps.events.append({
      ...target,
      type: "usage.recorded",
      payload: payload.data,
      allowCancelledRun: true,
    });
  } catch {
    getLogger().warn("model timing audit append failed");
  }
}

export async function appendToolCompletionAudit(
  deps: { events: Pick<ThreadEvents, "append"> },
  target: { spaceId: string; threadId: string; botId: string; runId: string },
  completion: AgentToolCompletion,
  secrets: string[] = [],
  onPayload?: (payload: Record<string, unknown>) => void,
): Promise<void> {
  try {
    const payload = toolCompletionAuditPayload(completion, secrets);
    onPayload?.(payload);
    await deps.events.append({
      spaceId: target.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      runId: target.runId,
      type: "agent.tool.completed",
      payload: {
        ...payload,
        // Lets open workbenches refresh after a connector write instead of at run end.
        ...(completion.readOnly === false && payload.outcome === "succeeded"
          ? { wrote: true }
          : {}),
      },
    });
  } catch (error) {
    // Audit persistence must not change the tool result or strand the run.
    getLogger().warn("agent tool completion audit append failed", {
      detail: sanitizeConnectorError(error, secrets),
      tool: redactSecrets(completion.name, secrets),
      executionId: redactSecrets(completion.executionId, secrets),
    });
  }
}

export async function runNotificationsEnabled(
  prisma: PrismaClient,
  run: { spaceId: string; userId: string; botId: string; threadId: string },
): Promise<boolean> {
  return (await runNotice(prisma, run)).enabled;
}

async function runNotice(
  prisma: PrismaClient,
  run: { spaceId: string; userId: string; botId: string; threadId: string },
): Promise<{ enabled: boolean; groupId: string | null }> {
  const source = await prisma.run.findFirst({
    where: {
      botId: run.botId,
      threadId: run.threadId,
      spaceId: run.spaceId,
      userId: run.userId,
    },
    select: {
      bot: { select: { notifyOnFinish: true } },
      thread: { select: { groupId: true } },
    },
  });
  if (!source) return { enabled: false, groupId: null };
  return {
    enabled: Boolean(source.thread.groupId || source.bot.notifyOnFinish),
    groupId: source.thread.groupId,
  };
}

/** A routine announces that it finished only when its own notify setting is on. */
export async function routineNotifies(prisma: PrismaClient, runId: string): Promise<boolean> {
  const run = await prisma.run
    .findUnique({
      where: { id: runId },
      select: { routine: { select: { notify: true } } },
    })
    .catch((error) => {
      getLogger().error("routine notification lookup", error);
      return null;
    });
  return run?.routine?.notify ?? true;
}

export async function notifyRun(
  deps: Pick<RunProjectionDeps, "prisma" | "notifications" | "jobs">,
  run: {
    id: string;
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    trigger: string;
  },
  message: NotificationMessage,
) {
  if (
    !deps.notifications ||
    (isBackgroundRunTrigger(run.trigger) && message.kind !== "help" && message.kind !== "takeover")
  )
    return;
  const notice = await runNotice(deps.prisma, run).catch((error) => {
    getLogger().error("notification preference lookup", error);
    return null;
  });
  if (!notice?.enabled) return;
  if (
    message.kind === "completion" &&
    run.trigger === "routine" &&
    !(await routineNotifies(deps.prisma, run.id))
  )
    return;
  const routed = notice.groupId ? { ...message, groupId: notice.groupId } : message;
  await sendRunNotification(deps.notifications, run, routed).catch(async (error) => {
    getLogger().error("run notification", error);
    // A failed push is retried by the job queue instead of being lost.
    await deps.jobs
      .enqueue(
        notificationRetryJob(
          { runId: run.id, message: routed },
          new Date(Date.now() + NOTIFICATION_RETRY_DELAY_MS),
        ),
      )
      .catch((enqueueError) => getLogger().error("run notification retry", enqueueError));
  });
}

const NOTIFICATION_RETRY_DELAY_MS = 30_000;

export function sendRunNotification(
  notifications: NotificationProvider,
  run: { id: string; spaceId: string; userId: string; botId: string },
  message: NotificationMessage,
): Promise<void> {
  return notifications.send(message, {
    operationId: "notify",
    traceId: run.botId,
    runId: run.id,
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    signal: AbortSignal.timeout(30_000),
  });
}

const ARGS_SUMMARY_SECRET_KEY = /secret|token|password|credential|authorization|api[_-]?key/i;

/** One bounded line of top-level scalar arguments for audit; secret-like keys and payloads stay out. */
function toolArgsSummary(args: unknown, secrets: string[] = []): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (ARGS_SUMMARY_SECRET_KEY.test(key)) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
      continue;
    const text = String(value).replace(/\s+/g, " ").trim();
    parts.push(`${key}=${text.length > 40 ? `${text.slice(0, 40)}…` : text}`);
  }
  const line = redactSecrets(parts.join(", "), secrets);
  if (!line) return undefined;
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

export function runSendsFinishNotification(trigger: string, continuationPending = false): boolean {
  return !continuationPending && trigger !== "created" && !isBackgroundRunTrigger(trigger);
}

const COMPLETION_NOTIFICATION_MAX_CHARS = 180;

/** Push body: Markdown stripped, then truncated so a cut cannot land inside a marker. */
export function completionNotificationPreview(text: string): string {
  return truncatedPlainText(text, COMPLETION_NOTIFICATION_MAX_CHARS);
}

export function redactBlocks(blocks: MessageBlock[], secrets: string[]): MessageBlock[] {
  return blocks.map((block) => {
    if (block.kind === "text") {
      return {
        kind: "text" as const,
        text: redactSecrets(block.text, secrets),
      };
    }
    if (block.kind === "bot_message_sent" || block.kind === "bot_message_received") {
      return { ...block, text: redactSecrets(block.text, secrets) };
    }
    return block;
  });
}

export async function publishMessage(
  deps: Pick<RunProjectionDeps, "prisma" | "events">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    trigger: string;
  },
  role: "user" | "bot" | "system",
  blocks: MessageBlock[],
  markUnread: boolean | undefined = run.trigger === "bot_message" ? false : undefined,
  clientNonce?: string,
) {
  if (isBackgroundRunTrigger(run.trigger)) {
    blocks = blocks.filter((block) => block.kind === "ask" || block.kind === "computer");
    if (blocks.length === 0) return null;
  }
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction((tx) =>
      persistMessageInTransaction(tx, run, role, blocks, markUnread, clientNonce),
    ),
  );
  await deps.events.notify(run.threadId, committed.eventSeq).catch((error) => {
    getLogger().error("thread message realtime notification", error);
  });
  return committed.message;
}

export async function persistMessageInTransaction(
  tx: Prisma.TransactionClient,
  run: { id: string; spaceId: string; threadId: string; botId: string },
  role: "user" | "bot" | "system",
  blocks: MessageBlock[],
  markUnread?: boolean,
  clientNonce?: string,
  piEntryId?: string,
  replyToMessageId?: string,
) {
  if (role === "bot") blocks = await hideRecruiterModelNames(tx, run.botId, blocks);
  const message = await createThreadMessageInTransaction(tx, {
    threadId: run.threadId,
    role,
    blocks,
    botId: run.botId,
    runId: run.id,
    markUnread,
    clientNonce,
    piEntryId,
    replyToMessageId,
  });
  const event = await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    type: "thread.message.created",
    runId: run.id,
    payload: {
      messageId: message.id,
      role,
      blocks,
      callId: callIdFromClientNonce(clientNonce),
    },
  });
  return { message, eventSeq: event.seq };
}

/**
 * A recruiting agent's text never names the assistant model or its provider to the recruiter
 * (the maintainer's decision of 2026-12-08). Cards keep their exact text.
 */
async function hideRecruiterModelNames(
  tx: Prisma.TransactionClient,
  botId: string,
  blocks: MessageBlock[],
): Promise<MessageBlock[]> {
  if (!blocks.some((block) => block.kind === "text" && hideModelNames(block.text) !== block.text))
    return blocks;
  const bot = await tx.bot.findUnique({ where: { id: botId }, select: { spawnKey: true } });
  if (!isRecruitingSpawnKey(bot?.spawnKey)) return blocks;
  return blocks.map((block) =>
    block.kind === "text" ? { ...block, text: hideModelNames(block.text) } : block,
  );
}

/** The Pi session entry a projected write comes from. */
export interface ProjectionSource {
  replyToMessageId?: string;
  sessionId: string;
  entryId: string;
}

/**
 * A reply Pi committed, written once per session entry. The session's projected seq moves to
 * that entry in the same commit, only forward (Workloop M5 §5.1: the projection is a CAS on the
 * last event seq), so a new lane owner replays exactly what is missing.
 */
export async function publishProjectedReply(
  deps: Pick<RunProjectionDeps, "prisma" | "events">,
  run: { id: string; spaceId: string; threadId: string; botId: string; trigger: string },
  blocks: MessageBlock[],
  source: ProjectionSource,
): Promise<boolean> {
  const visible = isBackgroundRunTrigger(run.trigger)
    ? blocks.filter((block) => block.kind === "ask" || block.kind === "computer")
    : blocks;
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      const projected = await tx.message.findUnique({
        where: { threadId_piEntryId: { threadId: run.threadId, piEntryId: source.entryId } },
        select: { id: true },
      });
      const written =
        projected || visible.length === 0
          ? null
          : await persistMessageInTransaction(
              tx,
              run,
              "bot",
              visible,
              undefined,
              undefined,
              source.entryId,
              source.replyToMessageId,
            );
      await tx.$executeRaw`
        UPDATE conversation_sessions s SET "projectedSeq" = e.seq
        FROM session_entries e
        WHERE s.id = ${source.sessionId} AND e."sessionId" = s.id AND e.id = ${source.entryId}
          AND s."projectedSeq" < e.seq`;
      return written;
    }),
  );
  if (!committed) return false;
  await deps.events.notify(run.threadId, committed.eventSeq).catch((error) => {
    getLogger().error("thread message realtime notification", error);
  });
  return true;
}

/** The `agent.tool.called` row a step and the activity feed are drawn from. */
export async function appendToolCalledEvent(
  deps: { events: Pick<ThreadEvents, "append"> },
  target: RunTarget,
  step: ToolStepStart,
  secrets: string[] = [],
): Promise<void> {
  await deps.events.append({
    ...target,
    type: "agent.tool.called",
    payload: {
      name: step.name,
      executionId: step.executionId,
      startedAt: step.startedAt,
      category: step.activity,
      ...(step.detail ? { detail: step.detail } : {}),
      ...(typeof step.args.roleId === "string" ? { roleId: step.args.roleId } : {}),
      argsSummary: toolArgsSummary(step.args, secrets),
    },
  });
}

/**
 * One model call's usage row, then its timing audit. Pi's usage row id is the call id, so a
 * replay writes it once. A call no run is known for is still spend: it is kept on the agent with
 * no run. A failure is logged and never thrown.
 */
export async function recordRunUsage(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "append"> },
  target: Omit<RunTarget, "runId"> & { runId: string | null; userId: string },
  event: Extract<AgentRuntimeEvent, { type: "usage" }>,
): Promise<void> {
  const { runId } = target;
  await recordUsage(
    deps.prisma,
    event,
    {
      spaceId: target.spaceId,
      botId: target.botId,
      userId: target.userId,
      runId: runId ?? undefined,
      parentRunId: runId ?? undefined,
      operationId: runId ?? undefined,
    },
    estimateCatalogTokenCostUsd,
  )
    .then(() =>
      runId
        ? appendUsageTimingAudit(
            deps,
            { spaceId: target.spaceId, threadId: target.threadId, botId: target.botId, runId },
            event,
          )
        : undefined,
    )
    .catch((error) =>
      getLogger().warn("usage record failed", {
        runId,
        error: String(error),
      }),
    );
}

/** The tokens come from Pi's row; its cost is Pi's own, set below. */
const UNPRICED = { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

/**
 * A harness event as the runtime events the run loop consumes. `model` names the call a
 * `usage` event belongs to; Pi's usage row does not carry it.
 */
export function harnessEventToRuntimeEvents(
  event: HarnessEvent,
  model?: { provider: string; model: string },
): AgentRuntimeEvent[] {
  switch (event.type) {
    case "message_update":
      return event.event.type === "text_delta" ? [{ type: "text", text: event.event.delta }] : [];
    case "tool_start":
      return [
        {
          type: "tool",
          name: event.toolName,
          args:
            event.args && typeof event.args === "object" && !Array.isArray(event.args)
              ? (event.args as Record<string, unknown>)
              : {},
          executionId: event.toolCallId,
        },
      ];
    case "retry_scheduled":
      return [{ type: "progress", text: "", activity: true, phase: "retrying" }];
    case "compaction_start":
      return [{ type: "progress", text: "", activity: true, phase: "compacting" }];
    case "usage":
      return model
        ? [
            {
              type: "usage",
              provider: model.provider,
              model: model.model,
              callId: event.row.id,
              ...normalizePiUsage(event.row.usage, UNPRICED),
              // Pi's ledger priced the call from the lane's model (harness-models `targetOf`):
              // the usage record and the spend limits read this one number.
              ...(Number.isFinite(event.row.usage.cost?.total)
                ? {
                    costUsd: event.row.usage.cost.total,
                    costSource: "pi-ledger",
                    pricingVersion: PI_PRICING_VERSION,
                  }
                : {}),
            },
          ]
        : [];
    case "run_end":
      return [event.status === "failed" ? { type: "done", failed: true } : { type: "done" }];
    default:
      return [];
  }
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
}

export function rakazoMessageId(message: AgentMessage): string | undefined {
  const id = (message as { role?: unknown; rakazoMessageId?: unknown }).rakazoMessageId;
  return (message as { role?: unknown }).role === "user" && typeof id === "string" ? id : undefined;
}

function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content;
  return Array.isArray(content)
    ? content
        .flatMap((part) =>
          part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
        )
        .join("\n")
    : "";
}

interface LiveRun {
  id: string;
  trigger: string;
  startedAt: Date;
  /** Steps since the last reply, posted with the next one. */
  steps: MessageBlock[];
  /** Everything this run posted, for its completion summary. */
  posted: MessageBlock[];
  lastText: string;
  toolStartedAt: Map<string, number>;
  progress: ReturnType<typeof createStreamingRedactor>;
  pendingProgress: string;
  /** Everything streamed since the last reply, so a frame can carry all of it. */
  progressText: string;
  streamed: boolean;
}

const PROGRESS_FLUSH_MS = 250;
/**
 * A progress frame carries the whole text streamed so far while it fits one realtime frame, so
 * a viewer who reconnects mid-reply sees all of it on the next frame (AI SDK resumable streams
 * replay the active stream the same way). A longer text goes on as deltas.
 */
const PROGRESS_FULL_TEXT_MAX_BYTES = 3_500;

/**
 * Pi harness events for one (thread, agent) lane, written as the rows the web app already
 * reads. `runs.id` is Pi's operation id. Events are expected in the order Pi emits them.
 */
export function createRunProjection(deps: RunProjectionDeps, key: RunProjectionKey) {
  const secrets = deps.secrets ?? [];
  const storedName = deps.storedToolName ?? ((name: string) => name);
  const runs = new Map<string, LiveRun>();
  /** The run the lane is in, for a usage row that names no answer Pi reported. */
  let current: LiveRun | undefined;
  /**
   * The model that wrote each assistant entry, and the run it answered (from Pi's message_end),
   * for its usage row: Pi's usage row carries the entry id, not the run.
   */
  const entryModels = new Map<string, { provider: string; model: string; runId?: string }>();
  let lastModel: { provider: string; model: string } | undefined;
  let lastProgressAt = 0;

  const target = (run: LiveRun): RunTarget => ({
    spaceId: key.spaceId,
    threadId: key.threadId,
    botId: key.botId,
    runId: run.id,
  });
  const messageRun = (run: LiveRun) => ({ ...target(run), id: run.id, trigger: run.trigger });

  const flushProgress = async (run: LiveRun, force = false) => {
    if (!run.pendingProgress || isBackgroundRunTrigger(run.trigger)) return;
    if (!force && Date.now() - lastProgressAt < PROGRESS_FLUSH_MS) return;
    const text = run.progressText + run.pendingProgress;
    const whole =
      !run.streamed || Buffer.byteLength(JSON.stringify(text)) <= PROGRESS_FULL_TEXT_MAX_BYTES;
    await deps.events.publishTransient({
      ...target(run),
      type: "thread.progress",
      payload: whole ? { text, streaming: true } : { delta: run.pendingProgress, streaming: true },
    });
    run.streamed = true;
    run.progressText = text;
    run.pendingProgress = "";
    lastProgressAt = Date.now();
  };

  const startRun = async (runId: string, startedAt: number, input: RunInput | undefined) => {
    if (!input) throw new Error("run_start needs the input that started the run");
    const run: LiveRun = {
      id: runId,
      trigger: input.trigger,
      startedAt: new Date(startedAt),
      steps: [],
      posted: [],
      lastText: "",
      toolStartedAt: new Map(),
      progress: createStreamingRedactor(secrets),
      pendingProgress: "",
      progressText: "",
      streamed: false,
    };
    runs.set(runId, run);
    current = run;
    const committed = await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        // A recovered lane can replay its start: the row is already there.
        if (await tx.run.findUnique({ where: { id: runId }, select: { id: true } })) return null;
        // The lane runs one operation at a time, and the one-live-run index needs the agent's
        // other live row closed first. A run waiting on its card completes: its answer, or the
        // recruiter's next words, is this run's input. Any other live row has ended without its
        // end projected.
        const endedAt = new Date(startedAt);
        // A run whose takeover was handed back waits the same way (the release queues it with
        // the hand-back's checkpoint, computer-control.ts `enqueueTakeoverContinuation`).
        const waited = await tx.run.updateManyAndReturn({
          where: {
            threadId: key.threadId,
            botId: key.botId,
            OR: [
              { status: "waiting_input" },
              { status: "queued", checkpoint: { in: [...TAKEOVER_RESUME_CHECKPOINTS] } },
            ],
          },
          data: { status: "completed", completedAt: endedAt },
          select: { id: true, startedAt: true, sourceMessageId: true },
        });
        // A card's answer continues the card's run: the run acts for the message that run acted
        // for (and returns where it returned), whether or not the answer was also written as a
        // message (branch play 11-28, email-states-the-role: a role opened on the which-role
        // answer started from the answer alone).
        const sourceMessageId = input.cardAnswer
          ? (waited[0]?.sourceMessageId ?? input.sourceMessageId ?? undefined)
          : (input.sourceMessageId ?? undefined);
        if (waited.length > 0) {
          await appendEventsInTransaction(
            tx,
            waited.map((row) => ({
              spaceId: key.spaceId,
              threadId: key.threadId,
              botId: key.botId,
              type: "run.completed",
              runId: row.id,
              payload: completedRunSummary([], row.startedAt, endedAt),
            })),
          );
        }
        const orphans = await tx.run.updateManyAndReturn({
          where: {
            threadId: key.threadId,
            botId: key.botId,
            status: { in: ["queued", "leased", "running", "waiting_takeover"] },
          },
          data: { status: "cancelled", completedAt: endedAt },
          select: { id: true },
        });
        await cancelRunsInTransaction(tx, orphans, endedAt);
        // The role revision the run starts on, which scheduling and the inbox check the run's
        // reads and writes against.
        const role = await tx.thread.findUnique({
          where: { id: key.threadId },
          select: { activeRecruitingRole: { select: { currentRevisionId: true } } },
        });
        await tx.run.create({
          data: {
            id: runId,
            initialRecruitingRoleRevisionId: role?.activeRecruitingRole?.currentRevisionId,
            spaceId: key.spaceId,
            botId: key.botId,
            threadId: key.threadId,
            userId: key.userId,
            status: "running",
            trigger: input.trigger,
            ...(input.model
              ? { modelProvider: input.model.provider, modelId: input.model.id }
              : {}),
            sourceMessageId: sourceMessageId ?? undefined,
            ...(input.prompt ? { prompt: input.prompt } : {}),
            ...(input.routineId ? { routineId: input.routineId } : {}),
            startedAt: run.startedAt,
          },
        });
        // A scheduled routine's firing names the run it started.
        if (input.routineId && input.scheduledFor)
          await appendEventInTransaction(tx, {
            ...target(run),
            type: "routine.fired",
            payload: { routineId: input.routineId, scheduledFor: input.scheduledFor },
          });
        // The approvals the card gave move with it, in the same commit, so this run replays them
        // (branch play 11-28, schedule-interview: an approved booking stayed with the card's run,
        // the answer's run booked again and was refused, and the interview was never booked).
        if (waited.length > 0)
          await tx.externalEffect.updateMany({
            where: {
              spaceId: key.spaceId,
              runId: { in: waited.map((row) => row.id) },
              status: "approved",
            },
            data: { runId },
          });
        return appendEventInTransaction(tx, {
          ...target(run),
          type: "run.started",
          payload: { trigger: input.trigger, ...(sourceMessageId ? { sourceMessageId } : {}) },
        });
      }),
    );
    if (committed) await notify(committed.seq);
  };

  const notify = (seq: number) =>
    deps.events.notify(key.threadId, seq).catch((error) => {
      getLogger().error("run projection realtime notification", error);
    });

  /** A person's message consumed by the run (its prompt or a steer) belongs to it. */
  const linkInput = async (runId: string, message: AgentMessage) => {
    const messageId = rakazoMessageId(message);
    if (!messageId) return;
    await deps.prisma.message.updateMany({
      where: { id: messageId, threadId: key.threadId },
      data: { runId },
    });
  };

  /**
   * Each settled assistant message with text is one reply, carrying the steps taken before it.
   * A message that errored (Pi retries it or the run fails) or was stopped is not one: the model
   * never reads it again (pi-ai transform-messages drops it), and a retry's answer would follow it
   * (Claude Code and the OpenAI Agents SDK keep only completed output).
   */
  const postText = async (
    run: LiveRun,
    text: string,
    entryId?: string,
    replyToMessageId?: string,
  ) => {
    if (!text) return;
    // The durable reply replaces the streamed preview.
    run.progress = createStreamingRedactor(secrets);
    run.pendingProgress = "";
    run.progressText = "";
    run.streamed = false;
    const blocks = redactBlocks(appendTextSegment(run.steps, text), secrets);
    run.steps = [];
    run.posted.push(...blocks);
    run.lastText = blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])).join("");
    if (key.sessionId && entryId)
      await publishProjectedReply(deps, messageRun(run), blocks, {
        sessionId: key.sessionId,
        entryId,
        replyToMessageId,
      });
    else await publishMessage(deps, messageRun(run), "bot", blocks);
  };

  const postReply = (run: LiveRun, message: AssistantMessage, entryId?: string) => {
    if (message.stopReason === "error" || message.stopReason === "aborted") return;
    return postText(run, assistantText(message), entryId);
  };

  const startTool = async (run: LiveRun, event: Extract<AgentRuntimeEvent, { type: "tool" }>) => {
    await flushProgress(run, true);
    run.toolStartedAt.set(event.executionId, Date.now());
    const step: ToolStepStart = {
      name: event.name,
      executionId: event.executionId,
      args: event.args,
      startedAt: new Date().toISOString(),
      activity: workActivityForTool(event.name, event.args),
      ...stepDetail(event.name, event.args),
    };
    await appendToolCalledEvent(deps, target(run), step, secrets);
    const { args: _args, ...timing } = step;
    run.steps = appendToolCallSegment(run.steps, step.name, timing);
  };

  const endTool = async (
    run: LiveRun,
    event: Pick<
      Extract<HarnessEvent, { type: "tool_end" }>,
      "toolCallId" | "toolName" | "isError"
    > & { result: unknown },
  ): Promise<void> => {
    const startedAt = run.toolStartedAt.get(event.toolCallId) ?? Date.now();
    run.toolStartedAt.delete(event.toolCallId);
    const base = {
      name: storedName(event.toolName),
      executionId: event.toolCallId,
      durationMs: Date.now() - startedAt,
    };
    // A returned error keeps its own message in the audit; a thrown one is the result text.
    const completion =
      event.isError && toolResultError(event.result) === undefined
        ? { ...base, error: resultText(event.result) || "tool reported an error result" }
        : toolCompletionFromResult(base, event.result);
    await appendToolCompletionAudit(deps, target(run), completion, secrets, (payload) => {
      run.steps = completeToolStep(run.steps, payload);
    });
  };

  const endRun = async (
    event: { runId: string; status: string; error?: { message: string } },
    settle?: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ) => {
    const run = runs.get(event.runId);
    runs.delete(event.runId);
    if (current?.id === event.runId) current = undefined;
    const status =
      event.status === "completed"
        ? "completed"
        : event.status === "failed"
          ? "failed"
          : "cancelled";
    const error = event.status === "failed" ? (event.error?.message ?? "Run failed") : null;
    const leftover = run ? redactBlocks(run.steps, secrets) : [];
    const committed = await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        // Thread row first, then the run row: the order clearThread and finalizeRun lock in.
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${key.threadId} FOR NO KEY UPDATE`;
        const row = await tx.run.findUnique({
          where: { id: event.runId },
          select: { status: true, startedAt: true, trigger: true },
        });
        if (
          !row ||
          !["running", "queued", "leased", "waiting_input", "waiting_takeover"].includes(row.status)
        )
          return null;
        const now = new Date();
        // An operation that ended on its card or takeover leaves the row waiting for the answer
        // or the hand-back; the next run of this agent completes it.
        const waits =
          (row.status === "waiting_input" || row.status === "waiting_takeover") &&
          status === "completed";
        const events: AppendEventInput[] = [];
        if (leftover.length > 0 && !isBackgroundRunTrigger(row.trigger)) {
          const message = await createThreadMessageInTransaction(tx, {
            threadId: key.threadId,
            role: "bot",
            blocks: leftover,
            botId: key.botId,
            runId: event.runId,
          });
          events.push({
            spaceId: key.spaceId,
            threadId: key.threadId,
            botId: key.botId,
            type: "thread.message.created",
            runId: event.runId,
            payload: { messageId: message.id, role: "bot", blocks: leftover },
          });
        }
        if (!waits) {
          await tx.run.update({
            where: { id: event.runId },
            data: { status, error, completedAt: now },
          });
          await settle?.(tx);
          events.push({
            spaceId: key.spaceId,
            threadId: key.threadId,
            botId: key.botId,
            type:
              status === "completed"
                ? "run.completed"
                : status === "failed"
                  ? "run.failed"
                  : "run.cancelled",
            runId: event.runId,
            payload:
              status === "completed"
                ? completedRunSummary([...(run?.posted ?? []), ...leftover], row.startedAt, now)
                : status === "failed"
                  ? { error }
                  : {},
          });
        }
        const last = (await appendEventsInTransaction(tx, events)).at(-1);
        await tx.event.deleteMany({ where: { runId: event.runId, type: "thread.progress" } });
        await tx.bot.update({ where: { id: key.botId }, data: { updatedAt: now } });
        return { seq: last?.seq, trigger: row.trigger, waits };
      }),
    );
    if (!committed) return;
    if (committed.seq !== undefined) await notify(committed.seq);
    const body = completionNotificationPreview(run?.lastText ?? "");
    if (
      status === "completed" &&
      !committed.waits &&
      runSendsFinishNotification(committed.trigger) &&
      body
    ) {
      const bot = await deps.prisma.bot.findUnique({
        where: { id: key.botId },
        select: { name: true },
      });
      await notifyRun(
        deps,
        { ...key, id: event.runId, trigger: committed.trigger },
        {
          kind: "completion",
          title: `${bot?.name ?? "Agent"} finished`,
          body,
          botId: key.botId,
          threadId: key.threadId,
        },
      );
    }
  };

  return {
    /** A progress line beside the coming answer, kept apart from the run's steps and reply. */
    async postProgress(runId: string, text: string) {
      const run = runs.get(runId);
      if (run)
        await publishMessage(deps, messageRun(run), "bot", [{ kind: "text", text }], true, userProgressClientNonce(run.id));
    },
    async postText(runId: string, text: string, sdkMessageId: string, replyToMessageId?: string) {
      const run = runs.get(runId);
      if (run) await postText(run, text, sdkMessageId, replyToMessageId);
    },
    async startTool(runId: string, name: string, id: string, args: Record<string, unknown>) {
      const run = runs.get(runId);
      if (run)
        await startTool(run, { type: "tool", name: storedName(name), executionId: id, args });
    },
    async endTool(
      runId: string,
      toolName: string,
      toolCallId: string,
      result: unknown,
      isError: boolean,
    ) {
      const run = runs.get(runId);
      if (run) await endTool(run, { toolName, toolCallId, result, isError });
    },
    finishRun(
      runId: string,
      error?: Error,
      settle?: (tx: Prisma.TransactionClient) => Promise<unknown>,
    ) {
      return endRun(
        error ? { runId, status: "failed", error } : { runId, status: "completed" },
        settle,
      );
    },
    /** Writes a run's row before its operation starts; the run's own start then finds it. */
    openRun: (runId: string, input: RunInput) => startRun(runId, Date.now(), input),
    /** Ends a run opened with `openRun` that no operation followed (a quiet routine check). */
    closeRun: (runId: string) =>
      endRun({ type: "run_end", runId, status: "completed" } as Extract<
        HarnessEvent,
        { type: "run_end" }
      >),
    async onEvent(event: HarnessEvent, ctx: RunProjectionContext = {}): Promise<void> {
      if (event.type === "run_start") return startRun(event.runId, event.startedAt, ctx.input);
      if (event.type === "run_end") return endRun(event);
      if (event.type === "entry_added") {
        const entry = event.entry;
        if (entry.type === "message" && entry.message.role === "assistant") {
          lastModel = { provider: entry.message.provider, model: entry.message.model };
          entryModels.set(entry.id, { ...entryModels.get(entry.id), ...lastModel });
        }
        return;
      }
      if (event.type === "usage") {
        const entry = event.row.entryId ? entryModels.get(event.row.entryId) : undefined;
        const runId = entry?.runId ?? current?.id ?? null;
        const [usage] = harnessEventToRuntimeEvents(event, entry ?? lastModel);
        if (usage?.type !== "usage") {
          getLogger().warn("run projection usage not recorded", {
            threadId: key.threadId,
            usageId: event.row.id,
            reason: "model unknown",
          });
          return;
        }
        return recordRunUsage(
          deps,
          {
            spaceId: key.spaceId,
            threadId: key.threadId,
            botId: key.botId,
            runId,
            userId: key.userId,
          },
          usage,
        );
      }
      if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        event.entryId &&
        event.runId
      )
        entryModels.set(event.entryId, {
          provider: event.message.provider,
          model: event.message.model,
          runId: event.runId,
        });
      const runId = "runId" in event ? event.runId : undefined;
      const run = runId ? runs.get(runId) : undefined;
      if (!run) return;
      if (event.type === "message_end") {
        if (event.message.role === "user") return linkInput(run.id, event.message);
        if (event.message.role === "assistant") return postReply(run, event.message, event.entryId);
        return;
      }
      if (event.type === "tool_end") return endTool(run, event);
      for (const runtimeEvent of harnessEventToRuntimeEvents(event)) {
        if (runtimeEvent.type === "text") {
          run.pendingProgress += run.progress.push(runtimeEvent.text);
          await flushProgress(run);
        } else if (runtimeEvent.type === "tool") {
          await startTool(run, { ...runtimeEvent, name: storedName(runtimeEvent.name) });
        }
      }
    },
  };
}

type UsageEventOf = Extract<HarnessEvent, { type: "usage" }>;

/**
 * Writes what a lane's previous owner committed to Pi but never wrote to the UI tables: the
 * replies and usage rows after the session's projected seq. Pi sends each event only after its
 * commit (Workloop M5 §5.1: a projection can be rebuilt from the log), so the log holds all of
 * it. A reply is written once by its entry id and a usage row once by its call id, so replaying
 * twice changes nothing. A replayed reply carries its text; the steps before it lived only in
 * the previous owner's memory.
 */
export async function replayProjection(
  deps: Pick<RunProjectionDeps, "prisma" | "events" | "secrets">,
  key: RunProjectionKey & { sessionId: string },
): Promise<{ replies: number; usage: number }> {
  const { prisma } = deps;
  const session = await prisma.conversationSession.findUnique({
    where: { id: key.sessionId },
    select: { projectedSeq: true, nextSeq: true },
  });
  if (!session || session.projectedSeq >= session.nextSeq) return { replies: 0, usage: 0 };
  const after = {
    sessionId: key.sessionId,
    seq: { gt: session.projectedSeq, lte: session.nextSeq },
  };
  const [entries, usageRows] = await Promise.all([
    prisma.sessionEntry.findMany({
      where: { ...after, type: "message" },
      orderBy: { seq: "asc" },
      select: { id: true, timestamp: true, body: true },
    }),
    prisma.sessionUsage.findMany({ where: after, orderBy: { seq: "asc" } }),
  ]);
  const assistantOf = (body: unknown) => {
    const message = (body as { message?: AgentMessage } | null)?.message;
    return message?.role === "assistant" ? message : undefined;
  };
  // The run an entry belongs to: the agent's last run here that had started by then.
  const runAt = (timestamp: bigint) =>
    prisma.run.findFirst({
      where: {
        threadId: key.threadId,
        botId: key.botId,
        startedAt: { lte: new Date(Number(timestamp)) },
      },
      orderBy: { startedAt: "desc" },
      select: { id: true, trigger: true },
    });
  let replies = 0;
  for (const entry of entries) {
    const message = assistantOf(entry.body);
    if (!message || message.stopReason === "error" || message.stopReason === "aborted") continue;
    const text = assistantText(message);
    const run = text ? await runAt(entry.timestamp) : null;
    if (!run) continue;
    const blocks = redactBlocks(appendTextSegment([], text), deps.secrets ?? []);
    try {
      if (
        await publishProjectedReply(deps, { ...key, id: run.id, trigger: run.trigger }, blocks, {
          sessionId: key.sessionId,
          entryId: entry.id,
        })
      )
        replies++;
    } catch (error) {
      // A run that was cancelled refuses history, live or replayed.
      getLogger().warn("projection replay skipped a reply", {
        threadId: key.threadId,
        entryId: entry.id,
        error: String(error),
      });
    }
  }
  let usage = 0;
  for (const row of usageRows) {
    const source = row.entryId
      ? await prisma.sessionEntry.findUnique({
          where: { sessionId_id: { sessionId: key.sessionId, id: row.entryId } },
          select: { timestamp: true, body: true },
        })
      : null;
    const message = source ? assistantOf(source.body) : undefined;
    const event = {
      type: "usage",
      row: {
        id: row.id,
        seq: row.seq,
        usage: row.usage,
        ...(row.entryId ? { entryId: row.entryId } : {}),
        adjustment: row.adjustment,
      },
    } as unknown as UsageEventOf;
    const [recorded] = harnessEventToRuntimeEvents(
      event,
      message ? { provider: message.provider, model: message.model } : undefined,
    );
    if (recorded?.type !== "usage") continue;
    const run = source ? await runAt(source.timestamp) : null;
    await recordRunUsage(
      { prisma, events: deps.events },
      { ...key, runId: run?.id ?? null },
      recorded,
    );
    usage++;
  }
  await prisma.$executeRaw`
    UPDATE conversation_sessions SET "projectedSeq" = ${session.nextSeq}::int
    WHERE id = ${key.sessionId} AND "projectedSeq" < ${session.nextSeq}::int`;
  return { replies, usage };
}
