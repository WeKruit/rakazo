import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { decryptAgentEnvironment } from "@rakazo/adapters/modules/agent-environment";
import { scheduleComputerSleep } from "@rakazo/adapters/modules/computer-idle";
import type { ComputerExecutionLease } from "@rakazo/adapters/modules/computer-lifecycle";
import {
  acquireComputerExecutionLease,
  ComputerBusyError,
  provisionComputerAfterBoot,
  releaseComputerExecutionLease,
  renewComputerExecutionLease,
  screenLeaseIdForRun,
} from "@rakazo/adapters/modules/computer-lifecycle";
import {
  applyComputerNetworkPolicy,
  egressLocked,
  egressPolicy,
  loadEgressRules,
} from "@rakazo/adapters/modules/computer-network";
import { checkpointRunComputerWorkspace } from "@rakazo/adapters/modules/computer-workspace";
import type { ExecutorDeps } from "@rakazo/adapters/modules/executor";
import { newestRecruiterMessage } from "@rakazo/adapters/modules/recruiting/roles/global-role-writes";
import { lazyRunComputer } from "@rakazo/adapters/modules/run-computer";
import {
  botSiteCredentialHeaders,
  commandCredentialRedactions,
  loadBotCommandEnvironment,
} from "@rakazo/adapters/modules/secrets/bot-secrets";
import { takeoverContinuePlan } from "@rakazo/adapters/modules/takeover-resume";
import type { MessageBlock } from "@rakazo/contracts";
import { isCallClientNonce, messagingChannelId } from "@rakazo/core";
import { parseComputerMode } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { adapterContextFor } from "../../src/tools/adapter-context.js";
import type { BuiltinOperation, OperationComputer } from "../../src/tools/builtin/services.js";
import type { ToolCall } from "./contract.js";

// The facts of one Pi operation that the builtin and coordination tools read (workstream A's
// `BuiltinServices.operation`), built from the run's records the first time a tool of that
// operation runs and kept until the operation ends. This is the part of the executor's run setup
// (`openRunTurn`) the tools need, and its end-of-run cleanup; the model, history, prompt and
// per-turn notes of that setup are Pi's session and `before_run` now. The lane holds a session's
// operation on one worker, so the facts live with it there (Workloop: a run's resources are held
// by its lease holder); every value comes from records, so another worker rebuilds them.

export type RunOperationsDeps = Pick<
  ExecutorDeps,
  | "prisma"
  | "events"
  | "jobs"
  | "sandbox"
  | "home"
  | "secretStore"
  | "secrets"
  | "dataDir"
  | "contextStrategy"
  | "listConnectedPluginSlugs"
>;

/** A tool this session offers, as `task_catalog` lists it. */
type OfferedTool = BuiltinOperation["tools"][number];

export interface RunOperations {
  /** The facts of the call's operation, loaded on its first call. */
  get(call: ToolCall): Promise<BuiltinOperation>;
  /** What a session's config was built with: its tools and its model's context window. */
  session(
    sessionId: string,
    loaded: { tools: readonly OfferedTool[]; contextWindow?: number },
  ): void;
  /** The context window of the session's model, once its config is built. */
  contextWindow(sessionId: string): number | undefined;
  /** A person's message delivered into the running operation (a steer). */
  steered(operationId: string, messageId: string): Promise<void>;
  /** The operation ended: export the workspace, release the computer. */
  end(operationId: string): Promise<void>;
}

interface LiveOperation {
  facts: Promise<BuiltinOperation>;
  /** Ends the operation's computer work (the executor's run abort). */
  abort: AbortController;
  cleanup(): Promise<void>;
}

export function createRunOperations(deps: RunOperationsDeps): RunOperations {
  const live = new Map<string, LiveOperation>();
  // Pi can consume a steer before the first tool opens this operation's facts.
  const beforeFirstTool = new Map<string, { id: string; text: string }>();
  /** Operations that ended on this worker: a late call never opens their facts again. */
  const ended = new Set<string>();
  const sessions = new Map<string, { tools: readonly OfferedTool[]; contextWindow?: number }>();
  const adapterContext = adapterContextFor(deps);

  const open = (call: ToolCall): LiveOperation => {
    const abort = new AbortController();
    const cleanups: Array<() => Promise<unknown>> = [];
    const operation: LiveOperation = {
      abort,
      facts: load(call, abort, cleanups, () => sessions.get(call.scope.sessionId)?.tools ?? []),
      async cleanup() {
        for (const step of cleanups.reverse()) await step().catch(() => undefined);
      },
    };
    return operation;
  };

  const load = async (
    call: ToolCall,
    abort: AbortController,
    cleanups: Array<() => Promise<unknown>>,
    tools: () => readonly OfferedTool[],
  ): Promise<BuiltinOperation> => {
    const { scope } = call;
    const runId = call.operationId;
    const account = { spaceId: scope.spaceId, userId: scope.userId };
    const run = await deps.prisma.run.findFirst({
      where: { id: runId, ...account, threadId: scope.threadId, botId: scope.botId },
    });
    if (!run) throw new Error("This call's run is not in this conversation.");
    const [bot, thread, source, agentSecretRows, commandEnvironment, context] = await Promise.all([
      deps.prisma.bot.findFirstOrThrow({
        where: { id: run.botId, ...account },
        include: { computer: true },
      }),
      deps.prisma.thread.findFirstOrThrow({ where: { id: run.threadId, ...account } }),
      run.sourceMessageId
        ? deps.prisma.message.findFirst({
            where: { id: run.sourceMessageId, threadId: run.threadId },
            select: { blocks: true, seq: true, clientNonce: true },
          })
        : null,
      deps.prisma.agentSecret.findMany({
        where: { spaceId: run.spaceId },
        select: { name: true, secret: { select: { id: true, ciphertext: true } } },
      }),
      loadBotCommandEnvironment(deps.prisma, deps.secretStore, run),
      adapterContext(scope, call),
    ]);
    const agentEnvironment = await decryptAgentEnvironment(agentSecretRows, deps.secretStore);
    const values = [
      ...deps.secrets,
      ...Object.values(agentEnvironment),
      ...commandCredentialRedactions(commandEnvironment),
    ];
    const secrets = {
      get values() {
        return values;
      },
      register(more: string[]) {
        values.push(...more);
      },
    };
    const runContext: AdapterContext = { ...context, signal: abort.signal };
    const sourceBlocks =
      run.trigger === "messaging" ? (source?.blocks as MessageBlock[] | undefined) : undefined;
    const callEnd = run.trigger === "call_end";
    const clientNonce = callEnd
      ? run.clientNonce
      : run.trigger === "user" || run.trigger === "follow_up"
        ? (source?.clientNonce ?? null)
        : null;
    const strategy = deps.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY;
    const recruiter = await newestRecruiterMessage(deps.prisma, thread.id);
    return {
      run: {
        id: run.id,
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        threadId: run.threadId,
        trigger: run.trigger,
        sourceMessageId: run.sourceMessageId,
      },
      bot: { id: bot.id, name: bot.name, spaceId: bot.spaceId },
      thread: {
        id: thread.id,
        groupId: thread.groupId,
        activeRecruitingRoleId: thread.activeRecruitingRoleId,
        nextMessageSeq: thread.nextMessageSeq,
        historyCompactedUpToSeq: thread.historyCompactedUpToSeq,
        historyCompactionGeneration: thread.historyCompactionGeneration,
      },
      context: runContext,
      secrets,
      agentEnvironment,
      computer: runComputer(run, bot, runContext, secrets, abort, cleanups),
      channelId: messagingChannelId(sourceBlocks),
      historySearchBeforeSeq: strategy !== "current" && source ? source.seq : thread.nextMessageSeq,
      get tools() {
        return tools();
      },
      ...(recruiter ? { recruiterMessage: { id: recruiter.messageId, text: recruiter.text } } : {}),
      ...(callEnd || isCallClientNonce(clientNonce)
        ? { voiceCall: { clientNonce, ended: false } }
        : {}),
    };
  };

  /** The run's computer as the executor's run setup started it: lazily, under its lease. */
  const runComputer = (
    run: {
      id: string;
      spaceId: string;
      userId: string;
      botId: string;
      status: string;
      checkpoint: string | null;
    },
    bot: { id: string; computer: { id: string; scope: string; homeKey: string } | null },
    context: AdapterContext,
    secrets: BuiltinOperation["secrets"],
    abort: AbortController,
    cleanups: Array<() => Promise<unknown>>,
  ): OperationComputer => {
    const stored = bot.computer;
    if (!stored) throw new Error("Bot has no computer");
    const mode = parseComputerMode(stored.scope);
    const { heldForTakeover, resumeHeldLease } = takeoverContinuePlan(run);
    let lease: ComputerExecutionLease | null = null;
    let networkLocked = false;
    let screen: ComputerRef | undefined;
    const heartbeat = setInterval(() => {
      void renewComputerExecutionLease(deps.prisma, lease)
        .then((renewed) => {
          if (!renewed) abort.abort();
        })
        .catch(() => abort.abort());
    }, 60_000);
    heartbeat.unref?.();
    const applyNetwork = async (computer: ComputerRef) => {
      const rules = await loadEgressRules(deps.prisma, run.spaceId);
      networkLocked = egressLocked(rules);
      await applyComputerNetworkPolicy(
        deps.sandbox,
        computer,
        egressPolicy(
          rules,
          // A shared computer carries no one bot's credentials.
          networkLocked && mode === "dedicated"
            ? await botSiteCredentialHeaders({
                prisma: deps.prisma,
                secretStore: deps.secretStore,
                scope: run,
                registerRedactions: (values) => secrets.register(values),
              })
            : [],
        ),
        context,
      );
    };
    const live = async () =>
      (await deps.prisma.run.count({ where: { id: run.id, status: "running" } })) === 1;
    const computer = lazyRunComputer(async () => {
      context.signal.throwIfAborted();
      if (!(await live())) throw new Error("This run has ended.");
      if (!resumeHeldLease) {
        const target = await deps.prisma.bot.findUniqueOrThrow({
          where: { id: bot.id },
          select: { computerId: true, computerSwitching: true },
        });
        if (target.computerSwitching || target.computerId !== stored.id)
          throw new ComputerBusyError();
        lease = await acquireComputerExecutionLease(deps.prisma, {
          computerId: stored.id,
          runId: run.id,
          botId: bot.id,
        });
        context.screenLeaseId = screenLeaseIdForRun(lease, run.id);
      }
      if (!(await live())) throw new Error("This run has ended.");
      context.signal.throwIfAborted();
      const started = await provisionComputerAfterBoot(deps, stored.id, context, "bot");
      screen = started;
      await applyNetwork(started);
      scheduleComputerSleep(deps.jobs, stored.id);
      context.signal.throwIfAborted();
      return started;
    });
    const checkpoint = createRunWorkspaceCheckpoint(async () => {
      if (computer.ready)
        await checkpointRunComputerWorkspace(deps, stored, computer.ready, context);
    });
    // Run in reverse at the end: the export first, then the screen and the lease.
    cleanups.push(async () => {
      clearInterval(heartbeat);
      if (screen) await deps.sandbox.releaseScreen?.(screen, context).catch(() => undefined);
      await releaseComputerExecutionLease(deps.prisma, lease);
    });
    cleanups.push(() =>
      checkpoint
        .flush()
        .catch((error: unknown) =>
          getLogger().warn("run workspace checkpoint", { runId: run.id, error: String(error) }),
        ),
    );
    return {
      storedId: stored.id,
      mode,
      get: () => computer.get(),
      get ready() {
        return computer.ready;
      },
      markDirty: () => checkpoint.markDirty(),
      flush: () => checkpoint.flush(),
      heldForTakeover,
      networkLocked: () => networkLocked,
      applyNetwork,
      visual: { streak: { count: 0 } },
    };
  };

  return {
    get(call) {
      if (ended.has(call.operationId)) return Promise.reject(new Error("This run has ended."));
      let operation = live.get(call.operationId);
      if (!operation) {
        operation = open(call);
        const consumed = beforeFirstTool.get(call.operationId);
        beforeFirstTool.delete(call.operationId);
        if (consumed)
          operation.facts = operation.facts.then((facts) => {
            if (consumed.id !== facts.run.sourceMessageId) facts.steeredMessage = consumed;
            return facts;
          });
        live.set(call.operationId, operation);
      }
      return operation.facts;
    },
    session(sessionId, loaded) {
      sessions.set(sessionId, {
        tools: loaded.tools.map(({ name, description, readOnly, route }) => ({
          name,
          description,
          readOnly,
          route,
        })),
        ...(loaded.contextWindow ? { contextWindow: loaded.contextWindow } : {}),
      });
    },
    contextWindow: (sessionId) => sessions.get(sessionId)?.contextWindow,
    async steered(operationId, messageId) {
      if (ended.has(operationId)) return;
      const message = await deps.prisma.message.findFirst({
        where: {
          id: messageId,
          role: "user",
          botId: null,
          externalTranscriptFor: null,
          thread: { runs: { some: { id: operationId } } },
        },
        select: { id: true, blocks: true },
      });
      const blocks = (Array.isArray(message?.blocks) ? message.blocks : []) as MessageBlock[];
      if (
        !message ||
        !blocks.length ||
        !blocks.every(
          (block) => block.kind === "text" || block.kind === "file" || block.kind === "image",
        )
      )
        return;
      const text = blocks
        .flatMap((block) => (block.kind === "text" ? [block.text] : []))
        .join("\n")
        .trim();
      if (!text && !blocks.some((block) => block.kind === "file" || block.kind === "image")) return;
      const consumed = { id: message.id, text };
      const operation = live.get(operationId);
      if (!operation) {
        if (!ended.has(operationId)) beforeFirstTool.set(operationId, consumed);
        return;
      }
      const facts = await operation.facts.catch(() => undefined);
      if (facts && consumed.id !== facts.run.sourceMessageId) facts.steeredMessage = consumed;
    },
    async end(operationId) {
      const operation = live.get(operationId);
      beforeFirstTool.delete(operationId);
      live.delete(operationId);
      ended.add(operationId);
      // Bounded: only ids are kept, and the oldest go first.
      if (ended.size > 10_000) ended.delete(ended.values().next().value as string);
      if (!operation) return;
      operation.abort.abort(new Error("The run ended."));
      await operation.facts.catch(() => undefined);
      await operation.cleanup();
    },
  };
}

/** Avoid an expensive remote workspace export when a turn never touched the computer. */
export function createRunWorkspaceCheckpoint(checkpoint: () => Promise<unknown>) {
  let dirty = false;
  return {
    /** A flush would export the workspace; the final reply should not wait behind it. */
    get pending() {
      return dirty;
    },
    markDirty() {
      dirty = true;
    },
    async flush() {
      if (!dirty) return false;
      dirty = false;
      try {
        await checkpoint();
        return true;
      } catch (error) {
        dirty = true;
        throw error;
      }
    },
  };
}
