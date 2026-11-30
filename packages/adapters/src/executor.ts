import type {
  AgentContextStrategy,
  AgentHomeStore,
  AgentRuntime,
  ArtifactStore,
  AutoReviewProvider,
  BrowserProvider,
  ConnectorProvider,
  JobPublisher,
  ManagedConnectorProvider,
  MemoryStore,
  NotificationProvider,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY, routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import { isOneShotRoutineCrons, nextRoutineWakeAt } from "@rakazo/core";
import {
  isToolEffectIdempotencyKey,
  legacyScopedToolEffectIdempotencyKey,
  stableJsonValue,
} from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient, TextEmbedder, ThreadEvents } from "@rakazo/db";
import { submitRoutineInput } from "./agent-session/routine-input.js";
import { resolveBotModel, resolveConnectedModelFor } from "./agent-session/session-models.js";
import { expandRoutineSkills } from "./agent-skills.js";
import type { CloudAgentConnection } from "./cloud-agent-factory.js";
import type { TextJudge } from "./judge.js";
import type { PageReader } from "./keyless-http-web.js";
import type { CodexLiveCatalog } from "./pi-codex-catalog.js";
import type { RemoteTransportDependencies } from "./remote-mcp.js";
import { isExactNoResponse, NO_RESPONSE, stripNoResponseReply } from "./silent-reply.js";
import { listAgentSkillRecords } from "./skill-tools.js";
import type { TicketChangeNotifier } from "./ticket-changes.js";

export interface ExecutorDeps {
  contextStrategy?: AgentContextStrategy;
  prisma: PrismaClient;
  events: ThreadEvents;
  runtime: AgentRuntime;
  sandbox: SandboxProvider;
  memory: MemoryStore;
  home: AgentHomeStore;
  artifacts?: ArtifactStore;
  connector?: ConnectorProvider;
  connectors?: { managed(id: string): ManagedConnectorProvider | undefined };
  secrets: string[];
  secretStore: SecretStore;
  deploymentModelKey?: string;
  /** The deployment default model can run; see resolveDeploymentModel. */
  deploymentModelConfigured?: boolean;
  dataDir?: string;
  notifications?: NotificationProvider;
  /** Account email; when present, agents can offer to email the recruiter when long work ends. */
  email?: TransactionalEmailProvider;
  /** Web app origin for links in those emails. */
  webOrigin?: string;
  jobs: JobPublisher;
  /** Publishes board-change signals and wakes ticket owners; absent disables both. */
  onTicketChange?: TicketChangeNotifier;
  ticketBoardEnabled?: boolean;
  /** Messaging surface; absent means zero identity queries and no chat prompts. */
  messaging?: { hasIdentity(botId: string): Promise<boolean> };
  listConnectedPluginSlugs?: (userId: string) => Promise<string[]>;
  /** Builtin web_search / web_fetch. Defaults to keyless HTTP when omitted. */
  web?: WebProvider;
  /** Meaning vectors for history search when no words match; absent keeps word search only. */
  embedder?: TextEmbedder | null;
  /** Optional yes/no judge the server asks about replies; absent means the wording rules decide. */
  judge?: { resolve(): Promise<TextJudge | undefined> };
  /** Reads a person's full profile page before the first pick; absent keeps the search's own text. */
  profileReader?: PageReader;
  /** Page browser (DOM refs) on the bot computer. Defaults to the sandbox live browser when supported. */
  browser?: BrowserProvider;
  secretHttp?: RemoteTransportDependencies;
  /** Allow RFC1918 / Docker-network MCP URLs when the deployment owner enabled the escape. */
  mcpAllowPrivateEndpoint?: boolean;
  /** Remote cloud coding agents. Null/omit means tools stay uninjected. */
  cloudAgent?: CloudAgentConnection | null;
  /** Optional Auto Review verifier. When omitted, the factory selects from env (llm | jev | scripted). */
  autoReview?: AutoReviewProvider;
  /** Suggest the user's next message after each reply (one extra small model call). */
  replySuggestions?: boolean;
  /**
   * Live Codex model catalog; when present, a statically excluded Codex model
   * can still run for the OAuth account whose backend lists it.
   */
  codexCatalog?: CodexLiveCatalog;
}

export async function deferFutureRoutine(
  jobs: JobPublisher,
  routineId: string,
  scheduledAt: Date,
): Promise<boolean> {
  if (scheduledAt.getTime() <= Date.now() + 1_000) return false;
  await jobs.enqueue(routineWakeupJob(routineId, scheduledAt));
  return true;
}

export function createRunExecutor(deps: ExecutorDeps) {
  const contextStrategy = deps.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY;
  const resolveConnectedModel = (
    scope: { userId: string; spaceId: string },
    provider: string,
    modelId: string,
    registerSecrets?: (values: string[]) => void,
  ) => resolveConnectedModelFor(deps, scope, provider, modelId, registerSecrets);
  return {
    resolveConnectedModel,
    contextStrategy,
    /** What a session's configuration is loaded with: this executor's own dependencies. */
    sessionLoadDeps: deps,
    resolveModel(scope: { userId: string; spaceId: string; botId?: string }) {
      return resolveBotModel(deps, scope);
    },

    async wakeRoutine(routineId: string, scheduledFor: string) {
      const scheduledAt = new Date(scheduledFor);
      if (!Number.isFinite(scheduledAt.getTime())) return;
      const routine = await deps.prisma.routine.findUnique({
        where: { id: routineId },
      });
      if (!routine?.active || routine.nextRunAt?.getTime() !== scheduledAt.getTime()) return;
      if (await deferFutureRoutine(deps.jobs, routineId, scheduledAt)) return;
      const bot = await deps.prisma.bot.findUnique({
        where: { id: routine.botId },
        include: { thread: true },
      });
      if (bot?.archivedAt) {
        // Archiving pauses a bot's routines; re-pause one that slipped back to active.
        await deps.prisma.routine.updateMany({
          where: { id: routine.id, active: true },
          data: { active: false, nextRunAt: null },
        });
        return;
      }
      if (!bot?.thread) return;
      const targetThread = routine.threadId
        ? await deps.prisma.thread.findFirst({
            where: {
              id: routine.threadId,
              spaceId: routine.spaceId,
              OR: [
                { botId: bot.id },
                {
                  group: {
                    archivedAt: null,
                    members: { some: { botId: bot.id } },
                  },
                },
              ],
            },
            select: { id: true },
          })
        : null;
      if (routine.threadId && !targetThread) {
        // A saved destination is part of the routine; losing it must not redirect the run.
        await deps.prisma.routine.updateMany({
          where: { id: routine.id, active: true, nextRunAt: scheduledAt },
          data: { active: false, nextRunAt: null },
        });
        return;
      }
      const thread = targetThread ?? bot.thread;
      // A schedule with no valid parseable cron among its crons (e.g. a
      // legacy row accepted before cron validation was added) fires the
      // already-due run once, then nextRunAt stays null and the routine
      // pauses rather than crash-looping the wakeup job.
      const nextRunAt = nextRoutineWakeAt(
        routine,
        new Date(Math.max(Date.now(), scheduledAt.getTime())),
      );
      // Event-only routines have no next wake but stay armed for their events.
      const keepsActive = Boolean(nextRunAt) || routine.crons.length === 0;
      const skillRecords = await listAgentSkillRecords(deps.prisma, {
        spaceId: routine.spaceId,
        userId: routine.userId,
      });
      const claimed = await deps.prisma.$transaction(async (tx) => {
        const updated = await tx.routine.updateMany({
          where: {
            id: routine.id,
            active: true,
            nextRunAt: scheduledAt,
            bot: { archivedAt: null },
          },
          data: {
            lastRunAt: new Date(),
            nextRunAt,
            ...(keepsActive ? {} : { active: false }),
          },
        });
        if (updated.count !== 1) return null;
        // The claim locks the row, so prompt and model are the values committed when it fired.
        const currentRoutine = await tx.routine.findUnique({
          where: { id: routine.id },
          select: {
            prompt: true,
            modelProvider: true,
            modelId: true,
            thinkingLevel: true,
          },
        });
        if (!currentRoutine) return null;
        return submitRoutineInput(tx, {
          routineId: routine.id,
          spaceId: routine.spaceId,
          userId: routine.userId,
          threadId: thread.id,
          botId: bot.id,
          prompt: expandRoutineSkills(currentRoutine.prompt, skillRecords),
          model: currentRoutine,
          scheduledFor,
        });
      });
      if (!claimed) return;
      // The input is durable; a lost wake is repaired by the session sweep. The run it starts
      // records the firing (run-projection.ts).
      await deps.events.wakeSessions([claimed.sessionId]);
      if (isOneShotRoutineCrons(routine.crons)) {
        try {
          await deps.jobs.cancel(routineJobKey(routine.id));
        } catch {
          // Best effort: the input is already queued.
        }
      } else if (nextRunAt) {
        await deps.jobs.enqueue(routineWakeupJob(routine.id, nextRunAt));
      }
    },
  };
}

export { isExactNoResponse, NO_RESPONSE, stripNoResponseReply };

/** Decode only the exact backend Pi namespace shape, never an arbitrary provider ID. */
export function legacyPiToolCallId(executionId: string): string | undefined {
  try {
    const value: unknown = JSON.parse(executionId);
    if (
      Array.isArray(value) &&
      value.length === 3 &&
      value[0] === "pi-tool" &&
      typeof value[1] === "string" &&
      value[1].length > 0 &&
      typeof value[2] === "string" &&
      value[2].length > 0
    )
      return value[2];
  } catch {
    // Other runtimes keep their existing opaque execution IDs.
  }
  return undefined;
}

export async function recordEffect(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; threadId: string; botId: string },
  kind: string,
  idempotencyKey: string,
  request: unknown,
  legacyIdempotencyKey?: string,
  consumedIds?: Set<string>,
  skipLegacyReconciliation = false,
) {
  const existing = await deps.prisma.externalEffect.findUnique({
    where: { idempotencyKey },
  });
  if (existing && (existing.runId !== run.id || existing.spaceId !== run.spaceId)) {
    throw new Error("Stored tool execution does not belong to this run.");
  }
  if (existing) {
    consumedIds?.add(existing.id);
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      type: "effect.reconciled",
      runId: run.id,
      payload: { executionId: idempotencyKey, kind },
    });
    return { duplicate: true, effect: existing };
  }

  // Pre-fix rows used bare provider ids or scoped keys that included the
  // ephemeral model tool-call id. Same-id unique lookup still works; a restart
  // with a new id finds the row by run, tool, and request instead.
  let expectedRequest: string | undefined;
  try {
    expectedRequest = skipLegacyReconciliation ? undefined : stableJsonValue(request);
  } catch {
    expectedRequest = undefined;
  }
  const rawPiId =
    !skipLegacyReconciliation && legacyIdempotencyKey && legacyPiToolCallId(legacyIdempotencyKey);
  if (rawPiId) {
    const oldPi = await deps.prisma.externalEffect.findUnique({
      where: { idempotencyKey: rawPiId },
    });
    if (oldPi?.runId === run.id && oldPi.spaceId === run.spaceId) {
      // A bare Pi call id does not say which agent owned it. Its outcome is uncertain.
      throw uncertainEffectError(kind);
    }
  }
  if (legacyIdempotencyKey && legacyIdempotencyKey !== idempotencyKey && expectedRequest) {
    const scopedLegacy =
      request && typeof request === "object" && !Array.isArray(request)
        ? legacyScopedToolEffectIdempotencyKey(
            run.id,
            kind,
            legacyIdempotencyKey,
            request as Record<string, unknown>,
          )
        : undefined;
    for (const candidate of [scopedLegacy, legacyIdempotencyKey]) {
      if (!candidate || candidate === idempotencyKey) continue;
      const sameIdLegacy = await deps.prisma.externalEffect.findUnique({
        where: { idempotencyKey: candidate },
      });
      if (
        sameIdLegacy &&
        !consumedIds?.has(sameIdLegacy.id) &&
        sameIdLegacy.runId === run.id &&
        sameIdLegacy.spaceId === run.spaceId &&
        sameIdLegacy.kind === kind &&
        stableJsonValue(sameIdLegacy.request) === expectedRequest
      ) {
        consumedIds?.add(sameIdLegacy.id);
        await deps.events.append({
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          type: "effect.reconciled",
          runId: run.id,
          payload: { executionId: candidate, kind, legacy: true },
        });
        return { duplicate: true, effect: sameIdLegacy };
      }
    }
  }

  const prior = await deps.prisma.externalEffect.findMany({
    where: { runId: run.id, spaceId: run.spaceId, kind },
    orderBy: { createdAt: "asc" },
  });
  const legacy =
    expectedRequest === undefined
      ? undefined
      : prior.find((candidate) => {
          if (consumedIds?.has(candidate.id)) return false;
          if (candidate.idempotencyKey === idempotencyKey) return false;
          if (
            candidate.runId !== run.id ||
            candidate.spaceId !== run.spaceId ||
            candidate.kind !== kind
          )
            return false;
          try {
            if (stableJsonValue(candidate.request) !== expectedRequest) return false;
          } catch {
            return false;
          }
          // Live later occurrences use a new modern key; do not steal an earlier modern row.
          return !isToolEffectIdempotencyKey(candidate.idempotencyKey, run.id, kind);
        });
  if (legacy) {
    consumedIds?.add(legacy.id);
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      type: "effect.reconciled",
      runId: run.id,
      payload: { executionId: legacy.idempotencyKey, kind, legacy: true },
    });
    return { duplicate: true, effect: legacy };
  }

  const effect = await deps.prisma.externalEffect.create({
    data: {
      spaceId: run.spaceId,
      runId: run.id,
      kind,
      idempotencyKey,
      status: "intended",
      request: request as never,
    },
  });
  consumedIds?.add(effect.id);
  return { duplicate: false, effect };
}

function uncertainEffectError(toolName: string): Error {
  return new Error(
    `tool ${toolName} has an earlier execution with an uncertain outcome; it may already have completed, so verify the destination before retrying`,
  );
}

/** Names a teammate in shared history; falls back to the id when the bot is gone. */
/** The earliest message by someone else after this bot's own latest message in the thread. */
export function firstUnseenMessageId(
  messages: readonly {
    id: string;
    seq: number;
    role: string;
    botId: string | null;
  }[],
  botId: string,
): string | undefined {
  let lastOwn = -1;
  for (const m of messages)
    if (m.role === "bot" && m.botId === botId) lastOwn = Math.max(lastOwn, m.seq);
  if (lastOwn < 0) return undefined;
  let first: { id: string; seq: number } | undefined;
  for (const m of messages) {
    if (m.seq <= lastOwn || (m.role === "bot" && m.botId === botId) || m.role === "system")
      continue;
    if (!first || m.seq < first.seq) first = m;
  }
  return first?.id;
}

export function teammateLabel(
  botId: string | null | undefined,
  names: ReadonlyMap<string, string>,
): string {
  const name = botId ? names.get(botId)?.trim() : undefined;
  return name ? `${name.replace(/[[\]\n]/g, " ")} (id: ${botId})` : `${botId}`;
}
