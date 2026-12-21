import { verifyDeferredApproval, type ApprovalDispatchBinding } from "@rakazo/adapters/modules/approval-verification";
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@rakazo/contracts";
import type { Session } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT, StorageBackedSession } from "@earendil-works/pi-agent-core";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { boundDirectApprovalDetails, catalogApprovalDetails, recruitingBotKey } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db"
import type { SessionLease } from "@rakazo/domain/conversations";
import { withDatabaseActor } from "@rakazo/db"
import { accountSpend, seesOperatorSpend } from "@rakazo/domain/billing"
import { acquireSessionLease, appendEventInTransaction, markSessionInputDelivered, pendingSessionInputs, recordTypedCardAnswers, releaseSessionLease, renewSessionLease, sessionTopic } from "@rakazo/domain/conversations"
import { cancelRunsInTransaction } from "@rakazo/domain/jobs";
import { ensureRecruitingGrants, type RecruitingGrantBot } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import type { ExecutorDeps } from "@rakazo/adapters/modules/executor";
import { closeUnusedCardConfirmations, offerCardConfirmation } from "@rakazo/adapters/modules/send-confirmation";
import { driveClaudeRecruitingSession } from "./claude-driver.js";
import { PostgresSessionStorage } from "./postgres-session-storage.js";
import { prismaCatchupSource, roomCatchup, SEEN_SEQ } from "./room-catchup.js";
import type { RunInput, RunProjectionDeps } from "./run-projection.js";
import {
  createRunProjection,
  rakazoMessageId,
  replayProjection,
  toolResultError,
} from "./run-projection.js";
import { piToolScope, type SessionConfig } from "./session-config.js";
import type {
  ApprovedCallOutcome,
  RunApprovedCall,
  SessionHostOutcome,
  SessionInputRow,
} from "./session-host.js";
import { runSessionHost } from "./session-host.js";
import type { SessionLoadDeps, SessionRunnerTools } from "./session-load.js";
import { loadSessionConfig } from "./session-load.js";
import { sessionOwner } from "./stage-model-gateway.js";
import type { ToolScope, ToolServices } from "../../tools/_kit/contract.js";
import { dispatchApproved, heldByOwnerRule } from "../../tools/_kit/factory.js";
import { createSessionRunner } from "../../tools/_kit/runner.js";

/** A stopped run whose operation no lane is running ends here, as Stop asked. */
export async function endStoppedSessionRun(
  deps: Pick<SessionDriverDeps, "prisma" | "projection">,
  { threadId, botId }: { threadId: string; botId: string },
  runId: string,
) {
  const committed = await deps.prisma.$transaction(async (tx) => {
    const now = new Date();
    const [run] = await tx.run.updateManyAndReturn({
      where: {
        id: runId,
        threadId,
        botId,
        status: { in: ["queued", "leased", "running", "waiting_input"] },
      },
      data: { status: "cancelled", completedAt: now },
      select: { id: true, spaceId: true, threadId: true, botId: true },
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
  dataDir?: string;
  /** Loads a (thread, bot) session's prompt, tools and models. */
  load: Omit<SessionLoadDeps, "toolHost" | "runner" | "registerSecrets" | "trigger" | "prisma">;
  projection: Omit<RunProjectionDeps, "prisma" | "secrets" | "storedToolName">;
  /** The runner's tools: each family's catalog, run by its own definition (plan step 5). */
  runner: SessionRunnerTools;
  /** After a run's terminal row is written: routine bookkeeping and the messaging mirror. */
  afterRun?(runId: string): Promise<void>;
  /** Deployment-wide secret values never written to a projected row. */
  secrets?: readonly string[];
}

export function runInputOf(input: SessionInputRow | undefined): RunInput {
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

export function cancelUnavailableApproval(
  db: Pick<PrismaClient, "externalEffect">,
  where: Prisma.ExternalEffectWhereInput,
  error = NO_LONGER_AVAILABLE,
) {
  return db.externalEffect.updateMany({
    where: { ...where, status: { in: ["intended", "approved"] } },
    data: { status: "cancelled", result: { error, dispatched: false } },
  });
}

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
    config: Pick<SessionConfig, "toolSet" | "checkTool">;
    scope: ToolScope | undefined;
    signal: AbortSignal;
    approvalVerification?: ApprovalDispatchBinding;
  },
  operationId: string,
  _input: SessionInputRow | null,
  effectId: string,
): ReturnType<RunApprovedCall> {
  const failed = (text: string): ApprovedCallOutcome => ({
    content: [{ type: "text", text }],
    isError: true,
  });
  const { toolSet, checkTool } = deps.config;
  const { scope } = deps;
  if (!toolSet || !scope)
    return failed("This session's tools cannot run an approved action.");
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
    await cancelUnavailableApproval(deps.prisma, { id: effect.id, spaceId: scope.spaceId });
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
        approvalVerification: deps.approvalVerification,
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
 * the runner's tools.
 */
export function createSessionDriver(
  deps: SessionDriverDeps,
  prepareRole: (scope: { spaceId: string; userId: string }, bot: RecruitingGrantBot) => Promise<void>,
) {
  return async (
    sessionId: string,
    signal: AbortSignal,
    approvalEffectId?: string,
  ): Promise<SessionHostOutcome> => {
    const row = await deps.prisma.conversationSession.findUnique({ where: { id: sessionId } });
    if (!row) return "not_owner";
    const key = {
      spaceId: row.spaceId,
      userId: row.userId,
      threadId: row.threadId,
      botId: row.botId,
    };
    if (approvalEffectId) {
      await verifyDeferredApproval(
        { prisma: deps.prisma, events: deps.projection.events, jobs: deps.projection.jobs },
        { ...key, sessionId },
        approvalEffectId,
        signal,
        async (operationId, binding) => {
          const config = await loadSessionConfig(
            { ...deps.load, prisma: deps.prisma, runner: deps.runner, trigger: () => "user" },
            { ...key, sessionId },
            "claude",
          );
          return runApprovedCall(
            {
              prisma: deps.prisma,
              services: deps.runner.services,
              config,
              scope: await config.toolContext(),
              signal,
              approvalVerification: binding,
            },
            operationId,
            null,
            approvalEffectId,
          );
        },
      );
      return "released";
    }
    if (!deps.load.runtime.describe().capabilities.scripted) {
      const [thread, bot] = await Promise.all([
        deps.prisma.thread.findUnique({
          where: { id: row.threadId },
          select: { groupId: true, activeRecruitingRoleId: true },
        }),
        deps.prisma.bot.findUnique({
          where: { id: row.botId, userId: row.userId, spaceId: row.spaceId, archivedAt: null },
          select: {
            name: true,
            spawnKey: true,
            mcpServers: {
              select: {
                allowAllTools: true,
                allowedTools: true,
                server: { select: { slug: true, endpoint: true, enabled: true } },
              },
            },
          },
        }),
      ]);
      if (thread?.activeRecruitingRoleId && bot)
        await prepareRole({ spaceId: row.spaceId, userId: row.userId }, bot);
      if (
        thread?.activeRecruitingRoleId ||
        thread?.groupId?.startsWith("recruiting-global-") ||
        (bot && recruitingBotKey(bot))
      )
        return driveClaudeRecruitingSession(deps, { ...key, sessionId }, signal);
    }
    const secrets = [...(deps.secrets ?? [])];
    const triggers = new Map<string, string>();
    let config: SessionConfig | undefined;
    const { runner } = deps;
    let lease: SessionLease | null = null;
    /** Stop for an approved tool the runner is dispatching, by its operation. */
    const approvedStops = new Map<string, AbortController>();
    let projection: ReturnType<typeof createRunProjection> | undefined;

    const buildConfig = async () => {
      config ??= await loadSessionConfig(
        {
          ...deps.load,
          prisma: deps.prisma,
          runner,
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

    let session: Session | undefined;
    const openSession = async (): Promise<Session> => {
      if (!lease) throw new Error("Session lease is not held");
      await buildConfig();
      session = new StorageBackedSession(
        { id: sessionId, createdAt: row.createdAt.getTime(), storageVersion: row.storageVersion },
        new PostgresSessionStorage(deps.prisma, sessionId, lease.fence),
      );
      // A session from before catch-up holds the thread up to now in its own transcript.
      if (row.messageCount > 0 && !(await session.getValue(SEEN_SEQ, BACKGROUND_CONTEXT))) {
        const thread = await deps.prisma.thread.findUniqueOrThrow({
          where: { id: key.threadId },
          select: { nextMessageSeq: true },
        });
        await session.setValue(SEEN_SEQ, thread.nextMessageSeq - 1, BACKGROUND_CONTEXT);
      }
      // A previous owner may have stopped between Pi's commit and its projection.
      const replayed = await replayProjection(
        { ...deps.projection, prisma: deps.prisma, secrets },
        { ...key, sessionId },
      );
      if (replayed.replies || replayed.usage)
        getLogger().info("session.projection.replayed", { sessionId, ...replayed });
      return session;
    };
    const catchUpSource = prismaCatchupSource(deps.prisma);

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
        async catchUp(input, skip) {
          if (!session) return undefined;
          const held = session;
          const seen = (await held.getValue(SEEN_SEQ, BACKGROUND_CONTEXT))?.value ?? null;
          const caught = await roomCatchup(catchUpSource, key, {
            messageId: input.messageId,
            seen,
            skip,
          });
          return {
            messages: caught.messages,
            seen: () => held.setValue(SEEN_SEQ, caught.seenThrough, BACKGROUND_CONTEXT),
          };
        },
        // A new run reads the agent as it is now: its instructions, tools, skills and guards.
        reloadConfig: async () => {
          config = undefined;
          return buildConfig();
        },
        endStaleRun: (runId) => endStoppedSessionRun(deps, key, runId),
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
          const scope = await piToolScope(loaded);
          if (!scope) return undefined;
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
          const stop = new AbortController();
          approvedStops.set(operationId, stop);
          try {
            return await runApprovedCall(
              {
                prisma: deps.prisma,
                services: runner.services,
                config: loaded,
                scope: loaded.toolSet ? await piToolScope(loaded) : undefined,
                signal: AbortSignal.any([signal, stop.signal]),
              },
              operationId,
              input,
              effectId,
            );
          } finally {
            approvedStops.delete(operationId);
          }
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
        abortRun: (runId) => approvedStops.get(runId)?.abort(new Error("Stopped")),
        async onEvent(event, context) {
          if (!projection) return;
          if (event.type === "run_start") {
            const input = runInputOf(context.input);
            triggers.set(event.runId, input.trigger);
            await projection.onEvent(event, { input });
            return;
          }
          if (event.type === "run_end") {
            await runner.operations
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
          if (event.type === "message_end") {
            const messageId = rakazoMessageId(event.message);
            if (messageId && event.runId) {
              await runner.operations?.steered(event.runId, messageId).catch(() => undefined);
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
   * every tool read and write through it as the session's own account. Provisioning uses the
   * worker's client before discovery, scoped to the persisted session owner.
   */
  actor?: Pick<ExecutorDeps, "prisma" | "events" | "memory">;
}): DriveSession {
  const sessionLoadDeps = deps.actor
    ? { ...deps.executor.sessionLoadDeps, ...deps.actor }
    : deps.executor.sessionLoadDeps;
  const readAccountSpend = (userId: string, now?: Date) =>
    accountSpend(deps.executor.sessionLoadDeps.prisma, userId, now);
  const runner = createSessionRunner(sessionLoadDeps, readAccountSpend);
  const { prisma, secrets, ...load } = sessionLoadDeps;
  const drive = createSessionDriver({
    prisma,
    realtime: deps.realtime,
    workerId: deps.workerId,
    dataDir: sessionLoadDeps.dataDir,
    load: {
      ...load,
      isAccountOperator: (userId) =>
        seesOperatorSpend(deps.executor.sessionLoadDeps.prisma, userId),
      readAccountSpend,
      readSessionOwner: (userId) => sessionOwner(deps.executor.sessionLoadDeps.prisma, userId),
    },
    projection: deps.actor ? { ...deps.projection, events: deps.actor.events } : deps.projection,
    runner,
    ...(deps.afterRun ? { afterRun: deps.afterRun } : {}),
    ...(secrets ? { secrets } : {}),
  }, (scope, bot) =>
    ensureRecruitingGrants(deps.executor.sessionLoadDeps.prisma, scope, deps.projection.jobs, bot),
  );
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
  return async (sessionId, signal, approvalEffectId) => {
    const account = await prisma.conversationSession.findUnique({
      where: { id: sessionId },
      select: { userId: true, spaceId: true },
    });
    if (!account) return "not_owner";
    const driven = await withDatabaseActor(account, async () => ({
      output: await (approvalEffectId
        ? drive(sessionId, signal, approvalEffectId)
        : drive(sessionId, signal)),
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
