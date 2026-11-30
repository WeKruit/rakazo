import { randomUUID } from "node:crypto";
import type { JsonValue, Session } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT, StorageBackedSession, value } from "@earendil-works/pi-agent-core";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { boundDirectApprovalDetails, catalogApprovalDetails } from "@rakazo/core";
import type { PrismaClient, SessionLease } from "@rakazo/db";
import {
  acquireSessionLease,
  appendEventInTransaction,
  cancelRunsInTransaction,
  markSessionInputDelivered,
  pendingSessionInputs,
  recordTypedCardAnswers,
  releaseSessionLease,
  renewSessionLease,
  sessionTopic,
  withDatabaseActor,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ExecutorDeps } from "../executor.js";
import { closeUnusedCardConfirmations, offerCardConfirmation } from "../send-confirmation.js";
import { PostgresSessionStorage } from "./postgres-session-storage.js";
import type { RunInput, RunProjectionDeps } from "./run-projection.js";
import {
  createRunProjection,
  rakazoMessageId,
  replayProjection,
  toolResultError,
} from "./run-projection.js";
import type { OpenRunTurn } from "./run-turns.js";
import { createRunTurns } from "./run-turns.js";
import type { SessionConfig } from "./session-config.js";
import type {
  ApprovedCallOutcome,
  RunApprovedCall,
  SessionHostOutcome,
  SessionInputRow,
} from "./session-host.js";
import { runSessionHost } from "./session-host.js";
import type { SessionLoadDeps, SessionRunnerTools } from "./session-load.js";
import { loadSessionConfig } from "./session-load.js";
import { prismaSeedSource, seedSession } from "./session-seed.js";
import type { ToolScope, ToolServices } from "./tools/contract.js";
import { dispatchApproved, heldByOwnerRule } from "./tools/factory.js";
import { createSessionRunner } from "./tools/runner.js";

/** A stopped run whose operation no lane is running ends here, as Stop asked. */
async function endStaleRun(deps: Pick<SessionDriverDeps, "prisma" | "projection">, runId: string) {
  const committed = await deps.prisma.$transaction(async (tx) => {
    const now = new Date();
    const [run] = await tx.run.updateManyAndReturn({
      where: { id: runId, status: { in: ["queued", "leased", "running", "waiting_input"] } },
      data: { status: "cancelled", completedAt: now },
      select: { id: true, taskId: true, spaceId: true, threadId: true, botId: true },
    });
    if (!run) return null;
    await cancelRunsInTransaction(tx, [run], now);
    return appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      type: "run.cancelled",
      runId: run.id,
      payload: {},
    });
  });
  if (committed)
    await deps.projection.events
      .notify(committed.threadId, committed.seq)
      .catch((error: unknown) => {
        getLogger().error("stale run realtime notification", error, { runId });
      });
}

export interface SessionDriverDeps {
  prisma: PrismaClient;
  realtime: Pick<RealtimeFanout, "subscribe">;
  workerId: string;
  /** Loads a (thread, bot) session's prompt, tools and models. */
  load: Omit<SessionLoadDeps, "toolHost" | "runner" | "registerSecrets" | "trigger" | "prisma">;
  projection: Omit<RunProjectionDeps, "prisma" | "secrets" | "storedToolName">;
  /**
   * Who runs the tools: the executor's per-operation setup on the run row (`openRunTurn`), or
   * the runner's own definitions (plan step 5). The composition root passes exactly one.
   */
  tools: { openRunTurn: OpenRunTurn } | { runner: SessionRunnerTools };
  /** After a run's terminal row is written: routine bookkeeping and the messaging mirror. */
  afterRun?(runId: string): Promise<void>;
  /** Deployment-wide secret values never written to a projected row. */
  secrets?: readonly string[];
}

/** Written last by the one-time import: a session without it has no complete seed. */
const SEEDED = value<true>("rakazo.seed", "done");

async function isSeeded(prisma: PrismaClient, sessionId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM session_values
    WHERE "sessionId" = ${sessionId} AND namespace = ${SEEDED.namespace} AND key = ${SEEDED.key}
    LIMIT 1`;
  return rows.length > 0;
}

/**
 * Removes what an interrupted import left behind. Safe only before a harness opens the session:
 * without the seed marker no lane has ever run on it. Fenced so a stale owner removes nothing.
 */
async function clearPartialSeed(prisma: PrismaClient, lease: SessionLease): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const owned = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM conversation_sessions
      WHERE id = ${lease.sessionId} AND "leaseFence" = ${lease.fence}::int FOR UPDATE`;
    if (owned.length === 0) return;
    await tx.$executeRaw`DELETE FROM session_usage WHERE "sessionId" = ${lease.sessionId}`;
    await tx.$executeRaw`DELETE FROM session_list_elements WHERE "sessionId" = ${lease.sessionId}`;
    await tx.$executeRaw`DELETE FROM session_values WHERE "sessionId" = ${lease.sessionId}`;
    await tx.$executeRaw`DELETE FROM session_entries WHERE "sessionId" = ${lease.sessionId}`;
    await tx.$executeRaw`
      UPDATE conversation_sessions SET "messageCount" = 0, usage = NULL WHERE id = ${lease.sessionId}`;
  });
}

/** Messages before the first undelivered input are history; that input and later ones are not. */
async function seedBeforeSeq(prisma: PrismaClient, sessionId: string, threadId: string) {
  const first = await prisma.sessionInput.findFirst({
    where: { sessionId, deliveredAt: null, messageId: { not: null } },
    orderBy: { seq: "asc" },
    select: { messageId: true },
  });
  const message = first?.messageId
    ? await prisma.message.findUnique({ where: { id: first.messageId }, select: { seq: true } })
    : null;
  if (message) return message.seq;
  const thread = await prisma.thread.findUniqueOrThrow({
    where: { id: threadId },
    select: { nextMessageSeq: true },
  });
  return thread.nextMessageSeq;
}

function runInputOf(input: SessionInputRow | undefined): RunInput {
  if (!input) return { trigger: "user" };
  const payload = input.payload as {
    text?: unknown;
    routineId?: unknown;
    scheduledFor?: unknown;
  } | null;
  return {
    trigger: input.trigger,
    sourceMessageId: input.messageId ?? null,
    ...(typeof payload?.text === "string" ? { prompt: payload.text } : {}),
    ...(typeof payload?.routineId === "string" ? { routineId: payload.routineId } : {}),
    ...(typeof payload?.scheduledFor === "string" ? { scheduledFor: payload.scheduledFor } : {}),
    ...(input.kind === "cardAnswer" ? { cardAnswer: true } : {}),
  };
}

/** The executor's wrapper of a connector approval (`CATALOG_APPROVAL_TOOL`, executor.ts). */
const CATALOG_APPROVAL_MARKER = "__rakazoCatalogTool";

/** The arguments an approval stored, as the call that asked for it passed them. */
function approvedArgs(request: unknown): Record<string, JsonValue> {
  const direct = boundDirectApprovalDetails(request, CATALOG_APPROVAL_MARKER);
  if (direct) return direct.args as Record<string, JsonValue>;
  const inner = catalogApprovalDetails(request, CATALOG_APPROVAL_MARKER)?.args.arguments;
  const args = inner ?? request;
  return args && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, JsonValue>)
    : {};
}

/** A pressed card whose action has no send tool here (facts only). */
export const NO_LONGER_AVAILABLE = "This action is no longer available. Nothing ran.";

/**
 * A card pressed while the lane waits at its call: the approved request runs through its own
 * tool's `dispatch`, after the session's `before_tool` checks once more (what was true when the
 * card was shown may have changed), and the outcome becomes that call's result (OpenAI Agents
 * SDK: an approved interruption runs on resume). Every outcome is stated, never left out.
 */
export async function runApprovedCall(
  deps: {
    prisma: Pick<PrismaClient, "externalEffect" | "thread">;
    services: ToolServices;
    config: Pick<SessionConfig, "toolSet" | "toolContext" | "checkTool">;
    signal: AbortSignal;
  },
  operationId: string,
  _input: SessionInputRow,
  effectId: string,
): ReturnType<RunApprovedCall> {
  const failed = (text: string): ApprovedCallOutcome => ({
    content: [{ type: "text", text }],
    isError: true,
  });
  const { toolSet, toolContext, checkTool } = deps.config;
  if (!toolSet || typeof toolContext !== "function")
    return failed("This session's tools cannot run an approved action.");
  const scope = (await toolContext(BACKGROUND_CONTEXT)) as ToolScope;
  const effect = await deps.prisma.externalEffect.findFirst({
    where: { id: effectId, spaceId: scope.spaceId, run: { threadId: scope.threadId } },
    select: { id: true, kind: true, request: true, result: true, idempotencyKey: true },
  });
  if (!effect) return failed("The approved action was not found.");
  const stored = {
    kind: effect.kind,
    request: effect.request as JsonValue,
    result: effect.result as JsonValue | null,
  };
  // An outside send shows a card, and so does a call an owner's rule held. A card kept from
  // before (a retired tool, one that no longer asks, or one this agent no longer has) is closed
  // and nothing runs: its stored request is never replayed out of its turn.
  const sends = [...toolSet.byName.values()].some(
    (definition) => definition.effect === "send" && definition.dispatches?.(stored) === true,
  );
  const own = toolSet.byName.get(effect.kind);
  const held = own !== undefined && own.effect !== "send" && heldByOwnerRule(stored.result);
  if (!sends && own?.effect !== "send" && !held) {
    await deps.prisma.externalEffect.updateMany({
      where: { id: effect.id, spaceId: scope.spaceId, status: { in: ["intended", "approved"] } },
      data: { status: "cancelled", result: { error: NO_LONGER_AVAILABLE, dispatched: false } },
    });
    return failed(NO_LONGER_AVAILABLE);
  }
  const args = approvedArgs(effect.request);
  const block = await checkTool?.({
    runId: operationId,
    toolCallId: effect.id,
    toolName: effect.kind,
    args,
  });
  if (block) return failed(block.reason);
  try {
    const result = await dispatchApproved(
      toolSet,
      {
        id: effect.id,
        kind: effect.kind,
        request: effect.request as JsonValue,
        result: effect.result as JsonValue | null,
      },
      {
        scope,
        invocationId: effect.idempotencyKey,
        operationId,
        signal: deps.signal,
        progress: () => undefined,
        memo: { getMemo: async () => undefined, setMemo: async () => undefined },
        services: deps.services,
      },
    );
    return { content: result.content, isError: toolResultError(result) !== undefined };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/**
 * `session.drive`: owns one conversation session while it has work. Binds the session host to
 * the database lease and outbox, the realtime notify, Postgres storage, the run projection and
 * the executor's tool setup.
 */
export function createSessionDriver(deps: SessionDriverDeps) {
  return async (sessionId: string, signal: AbortSignal): Promise<SessionHostOutcome> => {
    const row = await deps.prisma.conversationSession.findUnique({ where: { id: sessionId } });
    if (!row) return "not_owner";
    const key = {
      spaceId: row.spaceId,
      userId: row.userId,
      threadId: row.threadId,
      botId: row.botId,
    };
    const secrets = [...(deps.secrets ?? [])];
    const triggers = new Map<string, string>();
    let config: SessionConfig | undefined;
    const runner = "runner" in deps.tools ? deps.tools.runner : undefined;
    const turns =
      "openRunTurn" in deps.tools
        ? createRunTurns(deps.tools.openRunTurn, (call) => config?.checkTool?.(call))
        : undefined;
    let lease: SessionLease | null = null;
    /** Stop for an approved tool the runner is dispatching, by its operation. */
    const approvedStops = new Map<string, AbortController>();
    let projection: ReturnType<typeof createRunProjection> | undefined;

    const buildConfig = async () => {
      config ??= await loadSessionConfig(
        {
          ...deps.load,
          prisma: deps.prisma,
          ...(turns ? { toolHost: (models) => turns.host(models) } : {}),
          ...(runner ? { runner } : {}),
          registerSecrets: (values) => secrets.push(...values),
          trigger: (runId) => triggers.get(runId) ?? "user",
        },
        { ...key, sessionId },
      );
      projection ??= createRunProjection(
        {
          ...deps.projection,
          prisma: deps.prisma,
          secrets,
          // The configuration in use, which a new run may have read again.
          ...(config.storedToolName
            ? { storedToolName: (name: string) => config?.storedToolName?.(name) ?? name }
            : {}),
        },
        { ...key, sessionId },
      );
      return config;
    };

    const openSession = async (): Promise<Session> => {
      if (!lease) throw new Error("Session lease is not held");
      const loaded = await buildConfig();
      const seeded = await isSeeded(deps.prisma, sessionId);
      if (!seeded) await clearPartialSeed(deps.prisma, lease);
      const session = new StorageBackedSession(
        { id: sessionId, createdAt: row.createdAt.getTime(), storageVersion: row.storageVersion },
        new PostgresSessionStorage(deps.prisma, sessionId, lease.fence),
      );
      if (!seeded) {
        const beforeSeq = await seedBeforeSeq(deps.prisma, sessionId, key.threadId);
        await seedSession(
          session,
          prismaSeedSource(deps.prisma),
          { ...key, model: loaded.model },
          beforeSeq,
          BACKGROUND_CONTEXT,
        );
        await session.setValue(SEEDED, true, BACKGROUND_CONTEXT);
        // The seed is the thread's history, already on screen.
        await deps.prisma.$executeRaw`
          UPDATE conversation_sessions SET "projectedSeq" = "nextSeq" WHERE id = ${sessionId}`;
      } else {
        // A previous owner may have stopped between Pi's commit and its projection.
        const replayed = await replayProjection(
          { ...deps.projection, prisma: deps.prisma, secrets },
          { ...key, sessionId },
        );
        if (replayed.replies || replayed.usage)
          getLogger().info("session.projection.replayed", { sessionId, ...replayed });
      }
      return session;
    };

    return runSessionHost(
      {
        async acquireLease() {
          // One owner per drive, so a second drive in this worker waits like a peer worker's.
          lease = await acquireSessionLease(
            deps.prisma,
            sessionId,
            `${deps.workerId}:${randomUUID()}`,
          );
          const held = lease;
          if (!held) return null;
          return {
            previous: held.previous,
            renew: () => renewSessionLease(deps.prisma, held),
            release: () => releaseSessionLease(deps.prisma, held),
          };
        },
        inputs: {
          async pending() {
            const rows = await pendingSessionInputs(deps.prisma, sessionId);
            return rows.map((input) => ({
              id: input.id,
              seq: input.seq,
              kind: input.kind,
              messageId: input.messageId,
              payload: input.payload,
              trigger: input.trigger,
            }));
          },
          async markDelivered(inputId, delivery) {
            if (!lease) return;
            const marked = await markSessionInputDelivered(deps.prisma, lease, inputId, delivery);
            // A scheduled routine steered into a live run fired in that run; one that starts a
            // run is recorded when its run row is written (run-projection.ts).
            if (marked && delivery.piEntryId !== undefined && delivery.operationId)
              await recordSteeredRoutine(deps.prisma, key, inputId, delivery.operationId);
          },
        },
        subscribe(onNotify) {
          const subscribed = deps.realtime.subscribe(sessionTopic(sessionId), () => onNotify());
          subscribed.catch((error: unknown) =>
            getLogger().error("session.subscribe.failed", error, { sessionId }),
          );
          return () => {
            void subscribed.then((unsubscribe) => unsubscribe()).catch(() => undefined);
          };
        },
        openSession,
        buildConfig,
        // A new run reads the agent as it is now: its instructions, tools, skills and guards.
        reloadConfig: async () => {
          config = undefined;
          return buildConfig();
        },
        endStaleRun: (runId) => endStaleRun(deps, runId),
        // A run its previous owner left unfinished: its projection and tools are set up again
        // from the run row, so the continued turn can call tools and its reply is posted.
        async resumeRun(runId) {
          await buildConfig();
          const run = await deps.prisma.run.findUnique({
            where: { id: runId },
            select: { trigger: true, sourceMessageId: true },
          });
          if (!run) return;
          triggers.set(runId, run.trigger);
          await projection!.openRun(runId, {
            trigger: run.trigger,
            sourceMessageId: run.sourceMessageId,
          });
          turns?.start(runId);
        },
        // An allowed approval's run starts first, so its setup runs the approved tool and the
        // outcome becomes the card call's result.
        // A routine's check command runs in its run before the prompt reaches the model (the
        // old run setup's probe): nothing printed closes the run with no model call.
        async routineCheck(operationId, input) {
          const routineId = (input.payload as { routineId?: unknown } | null)?.routineId;
          if (!runner?.probe || typeof routineId !== "string") return undefined;
          const routine = await deps.prisma.routine
            .findUnique({ where: { id: routineId }, select: { probeCommand: true } })
            .catch(() => null);
          if (!routine?.probeCommand) return undefined;
          const loaded = await buildConfig();
          if (typeof loaded.toolContext !== "function") return undefined;
          const scope = (await loaded.toolContext(BACKGROUND_CONTEXT)) as ToolScope;
          triggers.set(operationId, input.trigger);
          await projection!.openRun(operationId, runInputOf(input));
          const probe = await runner.probe(scope, operationId, routine.probeCommand);
          getLogger().info("routine.probe", {
            runId: operationId,
            empty: probe.empty,
            code: probe.code,
          });
          if (!probe.empty) return { note: probe.note ?? "" };
          triggers.delete(operationId);
          await projection!.closeRun(operationId);
          await runner.operations?.end(operationId);
          return { quiet: true };
        },
        async runApproved(operationId, input, effectId) {
          const loaded = await buildConfig();
          const runInput = runInputOf(input);
          triggers.set(operationId, runInput.trigger);
          await projection!.openRun(operationId, runInput);
          // Only the card this run's input answered moves to it, by its effect id; the run's
          // setup replays it as that card call's result.
          await deps.prisma.externalEffect.updateMany({
            where: {
              id: effectId,
              spaceId: key.spaceId,
              status: "approved",
              run: { threadId: key.threadId, botId: key.botId, userId: key.userId },
            },
            data: { runId: operationId },
          });
          if (!turns) {
            const stop = new AbortController();
            approvedStops.set(operationId, stop);
            try {
              return await runApprovedCall(
                {
                  prisma: deps.prisma,
                  services: runner!.services,
                  config: loaded,
                  signal: AbortSignal.any([signal, stop.signal]),
                },
                operationId,
                input,
                effectId,
              );
            } finally {
              approvedStops.delete(operationId);
            }
          }
          turns.start(operationId);
          return turns.approvedCall(operationId, effectId);
        },
        offerConfirmation: (offer) => offerCardConfirmation(deps.prisma, key, offer),
        async answeredInChat(answer) {
          const seq = await recordTypedCardAnswers(deps.prisma, key, answer);
          if (seq !== null)
            await deps.projection.events.notify(key.threadId, seq).catch((error: unknown) => {
              getLogger().error("typed card answer realtime notification", error);
            });
        },
        // Stop pressed while that approved tool runs: it hears the stop before reaching out.
        abortRun: (runId) =>
          turns ? turns.abort(runId) : approvedStops.get(runId)?.abort(new Error("Stopped")),
        async onEvent(event, context) {
          if (!projection) return;
          if (event.type === "run_start") {
            const input = runInputOf(context.input);
            triggers.set(event.runId, input.trigger);
            await projection.onEvent(event, { input });
            turns?.start(event.runId);
            return;
          }
          if (event.type === "run_end") {
            await turns?.end(event.runId, event.status !== "completed");
            await runner?.operations
              ?.end(event.runId)
              .catch((error: unknown) =>
                getLogger().error("session.operation.end_failed", error, { runId: event.runId }),
              );
            // A send confirmation this run was offered and did not use closes with it.
            await closeUnusedCardConfirmations(deps.prisma, key, event.runId).catch(
              (error: unknown) =>
                getLogger().error("session.confirmations.close_failed", error, {
                  runId: event.runId,
                }),
            );
            await projection.onEvent(event);
            triggers.delete(event.runId);
            if (deps.afterRun) {
              const runId = event.runId;
              void deps
                .afterRun(runId)
                .catch((error: unknown) =>
                  getLogger().error("session.after_run.failed", error, { runId }),
                );
            }
            return;
          }
          if (event.type === "operation_abort") turns?.abort(event.operationId);
          if (event.type === "message_end") {
            const messageId = rakazoMessageId(event.message);
            if (messageId && event.runId) {
              turns?.consumed(event.runId, messageId);
              await runner?.operations?.steered(event.runId, messageId).catch(() => undefined);
            }
          }
          await projection.onEvent(event);
        },
      },
      signal,
    );
  };
}

export type DriveSession = ReturnType<typeof createSessionDriver>;

/**
 * The composition roots' one binding (plan step 5): the session driver with each tool run by its
 * own definition (tools/runner.ts), built from the executor's dependencies, and the job handlers'
 * bookkeeping.
 */
export function bindSessionRunner(deps: {
  executor: { sessionLoadDeps: ExecutorDeps };
  realtime: Pick<RealtimeFanout, "subscribe">;
  workerId: string;
  projection: SessionDriverDeps["projection"];
  afterRun?: SessionDriverDeps["afterRun"];
  /**
   * The restricted, row-level-secured client (`createActorDb`) with the stores built on it (plan
   * steps 11b and 11c). When given, the session's load, storage, lease, projection, memory and
   * every tool read and write through it as the session's own account; only finding the session's
   * account and the after-run work keep the worker's client.
   */
  actor?: Pick<ExecutorDeps, "prisma" | "events" | "memory">;
}): DriveSession {
  const sessionLoadDeps = deps.actor
    ? { ...deps.executor.sessionLoadDeps, ...deps.actor }
    : deps.executor.sessionLoadDeps;
  const runner = createSessionRunner(sessionLoadDeps);
  const { prisma, secrets, ...load } = sessionLoadDeps;
  const drive = createSessionDriver({
    prisma,
    realtime: deps.realtime,
    workerId: deps.workerId,
    load,
    projection: deps.actor ? { ...deps.projection, events: deps.actor.events } : deps.projection,
    tools: { runner },
    ...(deps.afterRun ? { afterRun: deps.afterRun } : {}),
    ...(secrets ? { secrets } : {}),
  });
  return deps.actor ? driveAsSessionAccount(deps.executor.sessionLoadDeps.prisma, drive) : drive;
}

/**
 * Drives a session inside its account's database identity (`withDatabaseActor`), so the
 * restricted client the tools hold sees only that account's rows. A session that no longer exists
 * is not this worker's to drive.
 */
export function driveAsSessionAccount(
  prisma: Pick<PrismaClient, "conversationSession">,
  drive: DriveSession,
): DriveSession {
  return async (sessionId, signal) => {
    const account = await prisma.conversationSession.findUnique({
      where: { id: sessionId },
      select: { userId: true, spaceId: true },
    });
    if (!account) return "not_owner";
    const driven = await withDatabaseActor(account, async () => ({
      output: await drive(sessionId, signal),
    }));
    return driven.output;
  };
}

/** `routine.fired` for a scheduled routine's prompt that was steered into the run `runId`. */
async function recordSteeredRoutine(
  prisma: PrismaClient,
  key: { spaceId: string; threadId: string; botId: string },
  inputId: string,
  runId: string,
) {
  const input = await prisma.sessionInput.findUnique({
    where: { id: inputId },
    select: { payload: true },
  });
  const payload = (input?.payload ?? {}) as { routineId?: unknown; scheduledFor?: unknown };
  if (typeof payload.routineId !== "string" || typeof payload.scheduledFor !== "string") return;
  const { routineId, scheduledFor } = payload;
  await prisma.$transaction((tx) =>
    appendEventInTransaction(tx, {
      spaceId: key.spaceId,
      threadId: key.threadId,
      botId: key.botId,
      runId,
      type: "routine.fired",
      payload: { routineId, scheduledFor },
    }),
  );
}
