import type { AttachmentContentBlock } from "../input/message-attachments.js";
import type { RuntimeInput } from "./contract.js";
import { messageAttachmentContent } from "../input/message-attachments.js";
import { clockToolName, recruitingClockServer } from "./claude-clock.js";
import { AsyncResource } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID, type UUID } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type EffortLevel,
  listSubagents,
  type ModelUsage,
  query,
  type SDKPartialAssistantMessage,
  type SDKUserMessage,
  type HookInput,
  type StopHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import {
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  RUN_COST_LIMIT_USD,
  RUN_STALL_MS,
  RUN_WALL_CLOCK_LIMIT_MS,
  type RunBudgetLimit,
  redactSecrets,
} from "@rakazo/core";
import { type Prisma } from "@rakazo/db"
import { acquireSessionLease, type ConversationSessionKey, markSessionInputDelivered, pendingSessionInputs, answerHeldOpenQuestions, recordTypedCardAnswers, releaseSessionLease, renewSessionLease, sessionTopic } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { roleMailDispositionProgress } from "@rakazo/adapters/modules/candidate-mail-disposition";
import { openRequestAtStop } from "@rakazo/adapters/modules/recruiting/search/open-request-at-stop";
import { closeUnusedCardConfirmations, offerCardConfirmation } from "@rakazo/adapters/modules/send-confirmation";
import { readRoleReplyApprovalEvidence } from "./role-mail-evidence.js";
import { isExactNoResponse, NO_RESPONSE } from "@rakazo/adapters/modules/silent-reply";
import { compactForCurrentTools } from "./claude-tool-refresh.js";
import { type ClaudeCardCheckpoint, currentClaudeCard } from "./claude-card-checkpoint.js";
import {
  foldedSupervisorPrompts,
  type NativePeerReceipt,
  peerBodyHash,
  publishedPeerAnswer,
  recordSupervisorInput,
} from "./claude-peer-inbox.js";
import {
  acknowledgePeerReturn,
  currentReturnReceipt,
  forwardedMessageId,
  latePeerReturn,
  type PeerReturn,
  peerSends,
  reservePeerReturn,
} from "./claude-peer-return.js";
import { earlierRoleMaterial, openingQuestionBrief, typedRoleQuestion } from "./claude-role-opening.js";
import { openClaudePeer, RoleMaterialConflict, selectRecruiterSource } from "./claude-peers.js";
import { currentClaudeSkills, writeClaudeSkills } from "./claude-skills.js";
import { type DraftTarget, nativeDraftGrant, publishNativeDraft } from "../input/recruiter-reply.js";
import { settledSpecialistResults } from "./claude-specialist-results.js";
import {
  type ClaudeCardAnswer,
  type ClaudeToolRun,
  claudeRecruitingSpecialists,
  createClaudeToolServer,
  listenClaudeTools,
} from "./claude-tool-server.js";
import { claudeTranscript } from "./claude-transcript.js";
import { prismaCatchupSource, roomCatchup } from "./room-catchup.js";
import { createRunProjection, publishMessage, recordRunUsage } from "./run-projection.js";
import {
  cancelUnavailableApproval,
  endStoppedSessionRun,
  NO_LONGER_AVAILABLE,
  runApprovedCall,
  runInputOf,
  type SessionDriverDeps,
} from "./session-driver.js";
import {
  inputMessage,
  SESSION_HOST_TIMING,
  type SessionHostOutcome,
  type SessionInputRow,
} from "./session-host.js";
import { RECRUITING_CLAUDE_MODEL } from "@rakazo/adapters/modules/deployment-model";
import { recruitingClaudeEffort } from "./claude-effort.js";
import { loadSessionConfig } from "./session-load.js";
import { verifyStageLease } from "./stage-model-gateway.js";
import { isUniqueViolation } from "../tools/builtin/define.js";

import { RoleHandoffs, roleResults } from "./claude-role-handoff.js";
import { ROLE_CONTEXT_KEY } from "../input/role-context.js";
import { ownSearchRunning } from "@rakazo/domain/search";
import { admitResidentSession, makeRoomForSessions } from "./resident-sessions.js";

const STATE = "claude-agent-sdk";
type Source = NonNullable<ReturnType<typeof selectRecruiterSource>>;
type Input = SessionInputRow & {
  payload: {
    runId?: string;
    text?: string;
    originalRequestId?: string;
    internal?: boolean;
    forwarded?: true;
    materialRef?: string;
    recruitingRequestId?: string;
    answeredCardId?: string;
    cancellationShownOnCard?: boolean;
    wakeKey?: string;
    nativePeer?: NativePeerReceipt;
  } & ClaudeCardAnswer;
};
/** Correspondence and room facts enter the native conversation as text blocks. */
/**
 * How long a recruiting session (Kruit or a role) stays open after its last activity: reopening
 * one from storage cost 6.6–8.6 s of a reply (round G/H 12-09).
 */
const RECRUITING_IDLE_MS = 10 * 60_000;
/** How long a resumed session waits for Claude Code to re-run a turn a restart cut off. */
const INTERRUPTED_TURN_WAIT_MS = 30_000;
/** Session value naming the role revision whose context the native session already holds. */
const ROLE_CONTEXT_VALUE = "roleContext";
/**
 * Session value: hash of the instructions the native session holds. The Agent SDK records a
 * session's system prompt on its first request and reuses it until compaction; changed
 * instructions go into the next user message instead (agent-sdk/modifying-system-prompts,
 * "Update Claude's instructions mid-session").
 */
const INSTRUCTIONS_VALUE = "instructions";
/** Session value: digest of the tool definitions the native session recorded (claude-tool-refresh.ts). */
const TOOLS_VALUE = "tools";

export function claudeUserInput(
  input: Pick<Input, "id" | "trigger" | "messageId" | "payload"> & Partial<Pick<Input, "kind">>,
  nativeSessionId: string,
  context: { type: "text"; text: string }[],
  attachments: AttachmentContentBlock[] = [],
  priority?: RuntimeInput["priority"],
): SDKUserMessage {
  return {
    type: "user",
    uuid: input.id as UUID,
    session_id: nativeSessionId,
    parent_tool_use_id: null,
    client_composed: true,
    ...(priority ? { priority } : {}),
    ...(input.trigger === "user" && input.messageId && !input.payload.internal
      ? { origin: { kind: "human" as const } }
      : {}),
    message: {
      role: "user",
      content: [
        ...context,
        ...(input.payload.forwarded && input.payload.materialRef
          ? [{ type: "text" as const, text: JSON.stringify({ materialRef: input.payload.materialRef }) }]
          : []),
        ...(input.kind === "cardAnswer" &&
        input.payload.result?.connected === true &&
        input.payload.result.drafts
          ? [
              {
                type: "text" as const,
                text: JSON.stringify({
                  connectedAccount: input.payload.result.app,
                  preservedEmailDrafts: input.payload.result.drafts,
                  sendingRequiresSeparateApproval: true,
                }),
              },
            ]
          : []),
        { type: "text", text: input.payload.text ?? "" },
        ...attachments,
      ],
    },
  };
}
type Run = {
  id: string;
  promptIds?: Set<string>;
  forwardedForReturn?: Set<string>;
  mailInputId?: string;
  continuedAfterCancellation?: boolean;
  stopKind?: RunBudgetLimit | "model_blocked";
  apiFailure?: string;
  input?: Input;
  source?: Source;
  handoffs?: RoleHandoffs;
  results?: ReturnType<typeof roleResults>;
  answer?: ClaudeCardAnswer;
};
function promptIds(frame: { user_message_uuid?: string; user_message_uuids?: string[] }) {
  return frame.user_message_uuids ?? (frame.user_message_uuid ? [frame.user_message_uuid] : []);
}

function isRecruiterMessage(input: Input | undefined) {
  return (
    input?.kind === "message" &&
    input.trigger === "user" &&
    !!input.messageId &&
    !input.payload.internal &&
    !input.payload.forwarded &&
    !input.payload.nativePeer
  );
}


function roleMailInputId(input: Input | undefined) {
  if (
    input?.kind === "followUp" &&
    input.trigger === "recruiting_checkin" &&
    input.payload.internal === true &&
    input.payload.wakeKey?.startsWith("inbound-mail:")
  )
    return input.id;
}

function nativeMessageReceipt(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return;
  const receipt = result as { success?: unknown; msg_id?: unknown };
  if (receipt.success === true && typeof receipt.msg_id === "string" && receipt.msg_id)
    return receipt.msg_id;
}

type Peer = Awaited<ReturnType<typeof openClaudePeer>>;

function modelEnvironment(peer: Peer) {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: peer.configDir,
    CLAUDE_CONFIG_DIR: peer.configDir,
    XDG_RUNTIME_DIR: peer.runtimeDir,
    ANTHROPIC_API_KEY: peer.stageGateway?.token ?? process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_DEFAULT_SONNET_MODEL: RECRUITING_CLAUDE_MODEL.id,
    ANTHROPIC_DEFAULT_OPUS_MODEL: RECRUITING_CLAUDE_MODEL.id,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: RECRUITING_CLAUDE_MODEL.id,
    CLAUDE_CODE_SUBAGENT_MODEL: RECRUITING_CLAUDE_MODEL.id,
    // A deployment may connect Claude through its existing authenticated gateway.
    ANTHROPIC_BASE_URL: peer.stageGateway?.baseUrl ?? process.env.ANTHROPIC_BASE_URL,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    // Request the public idle event after all native background results have drained.
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    // Claude Code's tuned `auto` window for 1M models (code.claude.com/docs/en/model-config,
    // "Compaction near 400K"); the bundled 2.1.332 predates it and resumed sessions run to 1M.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
  };
  if (!env.ANTHROPIC_API_KEY)
    throw new Error("The recruiting runtime needs its configured Anthropic credential.");
  return env;
}

export async function driveClaudeRecruitingSession(
  deps: SessionDriverDeps,
  key: ConversationSessionKey & { sessionId: string },
  signal: AbortSignal,
): Promise<SessionHostOutcome> {
  for (;;) {
    const outcome = await runClaudeQuery(deps, key, signal);
    if (outcome !== "reload_tools") return outcome;
    if (signal.aborted) return "released";
  }
}

async function runClaudeQuery(
  deps: SessionDriverDeps,
  key: ConversationSessionKey & { sessionId: string },
  signal: AbortSignal,
): Promise<SessionHostOutcome | "reload_tools"> {
  const db = deps.prisma;
  const reportClaudeUsage = (
    runId: string, uuid: string, model: string, usage: ModelUsage, previous?: ModelUsage,
  ) =>
    recordRunUsage(
      { prisma: db, events: deps.projection.events },
      { ...key, runId },
      {
        type: "usage",
        provider: "anthropic",
        model,
        callId: `${uuid}:${model}`,
        inputTokens: Math.max(0, usage.inputTokens - (previous?.inputTokens ?? 0)),
        outputTokens: Math.max(0, usage.outputTokens - (previous?.outputTokens ?? 0)),
        cacheReadTokens: Math.max(
          0,
          usage.cacheReadInputTokens - (previous?.cacheReadInputTokens ?? 0),
        ),
        cacheWriteTokens: Math.max(
          0,
          usage.cacheCreationInputTokens - (previous?.cacheCreationInputTokens ?? 0),
        ),
        costUsd: Math.max(0, usage.costUSD - (previous?.costUSD ?? 0)),
        costSource: "provider",
        usageSource: "provider",
      },
    );
  const lease = await acquireSessionLease(db, key.sessionId, `${deps.workerId}:${randomUUID()}`);
  if (!lease) return "not_owner";
  const controller = new AbortController();
  const allSignals = AbortSignal.any([controller.signal, signal]);
  const queue: SDKUserMessage[] = [];
  const submitted = new Map<string, Input>();
  const observedMailInputs = new Map<string, Input>();
  let pendingDraft: DraftTarget | undefined;
  let predictionController: AbortController | undefined;
  let lastAnswer: { uuid: string; text: string } | undefined;
  let stoppedDraft: typeof lastAnswer;
  const shownLive = new Set<string>();
  // A continuation may echo the same reply under a new SDK UUID. Keep the published entry
  // for live frames, the final result and any suggestion until the next recruiter input.
  const postedAtStop = new Map<string, string>();
  // A tool ran in this turn: later text is the agent's working notes (user decision 2026-12-18).
  let workedThisTurn = false;
  let withheld: { uuid: string; text: string }[] = [];
  const seenWhenConsumed = new Map<string, number>();
  let resumeInput: Input | undefined;
  let humanDecisionSent = false;
  let humanDecisionConsumed = false;
  const inputWritten = new Map<string, () => void>();
  let wake: (() => void) | undefined;
  let scheduleTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let turnTimeout: ReturnType<typeof setTimeout> | undefined;
  let unsub: (() => void) | undefined;
  let client: ReturnType<typeof query> | undefined;
  let effort: EffortLevel | undefined;
  let peer: Peer | undefined;
  let toolEndpoint: Awaited<ReturnType<typeof listenClaudeTools>> | undefined;
  let clockEndpoint: Awaited<ReturnType<typeof listenClaudeTools>> | undefined;
  let skillsDir: string | undefined;
  let lastActivity = Date.now();
  let backgroundTasks = new Set<string>();
  let releaseResident: (() => void) | undefined;
  let run: (Run & { tools: AbortController; signal: AbortSignal }) | undefined;
  let openingRun: Promise<void> | undefined;
  // The input pump, peer stream and concurrent hooks can all observe an idle session.
  // Serialize only admission so the winner owns a single run before the next check.
  let admitting: Promise<void> | undefined;
  const admit = async (claim: () => Promise<void>) => {
    while (admitting) await admitting;
    try {
      admitting = claim();
      await admitting;
    } finally {
      admitting = undefined;
    }
  };
  let outcome: SessionHostOutcome | "reload_tools" = "released";
  let fatal: Error | undefined;
  let pumping: Promise<void> | undefined;
  let closing = false;
  let settling = false;
  /** Claude Code started a turn in this worker (its init frame). */
  let turnStarted = false;
  let releaseParkedPermission: (() => void) | undefined;
  const close = () => {
    closing = true;
    run?.tools.abort();
    pendingDraft = undefined;
    predictionController?.abort();
    releaseParkedPermission?.();
    wake?.();
    client?.close();
    for (const settled of inputWritten.values()) settled();
  };
  const onAbort = () => close();
  allSignals.addEventListener("abort", onAbort, { once: true });
  const secrets = [
    ...(deps.secrets ?? []),
    ...(process.env.ANTHROPIC_API_KEY ? [process.env.ANTHROPIC_API_KEY] : []),
  ];
  const projection = createRunProjection({ ...deps.projection, prisma: db, secrets }, key);
  // The SDK stamps the first top-level stream event for a submitted prompt. Never
  // infer ownership from the current run alone: peers and steers share the query.
  let previewPrompt: string | undefined;
  let preview: { runId: string; index?: number; prefix?: string; write?: Promise<void> } | undefined;
  const discardPreview = async () => {
    const old = preview;
    preview = undefined;
    if (!old) return;
    await old.write;
    try {
      await projection.clearPreview(old.runId);
    } catch {
      // A failed live notification must not prevent a stop or lease release.
      getLogger().warn("recruiting.preview.clear_failed", { runId: old.runId });
    }
  };
  function fail(error: unknown) {
    fatal ??= error instanceof Error ? error : new Error(String(error));
    close();
  }
  // An input re-admitted after its run ended (a worker failed mid-turn and its input stayed
  // pending) starts a new run, as Pi's lane.abort hands pulled messages to lane.nextRun. Reusing
  // the ended row left the role on a failed run: every later message steered into it and each
  // write was refused (stage round O 12-09, pause play: no search ever started).
  const openableRunId = async (id: string) => {
    const row = await db.run.findUnique({ where: { id }, select: { status: true } });
    return !row || (ACTIVE_RUN_STATUSES as readonly string[]).includes(row.status) ? id : randomUUID();
  };
  const start = async (input: Run, configureEffort = true) => {
    pendingDraft = undefined;
    predictionController?.abort();
    const toolController = new AbortController();
    const r = {
      ...input, id: await openableRunId(input.id), tools: toolController,
      signal: AbortSignal.any([allSignals, toolController.signal]),
    };
    run = r;
    observedMailInputs.clear();
    lastActivity = Date.now();
    clearTimeout(turnTimeout);
    // Only a stalled run ends: no SDK message for RUN_STALL_MS is a deadlock (P9 allows deadlock
    // timeouts only). A long find-N that keeps working is never cut at a fixed length (user 12-19:
    // no blocks on the recruiter's request).
    const watchStall = () => {
      turnTimeout = setTimeout(() => {
        if (Date.now() - lastActivity < RUN_STALL_MS) return watchStall();
        r.stopKind = "time";
        fail(new Error(`The recruiting run received nothing for ${RUN_STALL_MS / 60_000} minutes.`));
      }, Math.max(1_000, RUN_STALL_MS - (Date.now() - lastActivity)));
    };
    watchStall();
    openingRun = projection.openRun(r.id, {
      ...(r.input
        ? runInputOf(r.input)
        : { trigger: "bot_message", sourceMessageId: r.source?.messageId }),
      model: { provider: RECRUITING_CLAUDE_MODEL.provider, id: RECRUITING_CLAUDE_MODEL.id },
    });
    if (configureEffort) {
      const [, next] = await Promise.all([
        openingRun,
        recruitingClaudeEffort({ ...deps.load, prisma: db }, key),
      ]);
      if (next !== effort) {
        if (client) await client.applyFlagSettings({ effortLevel: next ?? null });
        effort = next;
      }
    } else await openingRun;
    return r;
  };
  const clearCheckpoint = (tx: Prisma.TransactionClient, id: string) =>
    tx.sessionValue.deleteMany({
      where: {
        ...getKey("deferred"),
        session: { leaseFence: lease.fence, leaseOwner: lease.workerId },
        value: { path: ["id"], equals: id },
      },
    });
  const finish = async (
    error?: Error,
    settledReturn?: PeerReturn,
    settledInputs?: { receipts: Input[]; resumeCheckpoint?: string },
  ) => {
    if (!run) return;
    run.tools.abort();
    const { id, input, stopKind } = run;
    // A limit is terminal for this input. A replacement worker must not start the expired
    // request again. Inputs submitted later retain their own delivery records.
    await projection.finishRun(
      id,
      error && new Error(redactSecrets(error.message, secrets)),
      async (tx) => {
        if (stopKind) {
          await tx.run.update({ where: { id }, data: { stopKind } });
          // A resumed reply the SDK never pulled from the queue ends with this stop, but it is
          // not a transcript frame of this run.
          if (input && input === resumeInput && input.kind === "message" &&
            (!humanDecisionSent || queue.some((queued) => queued.uuid === input.id)))
            await markSessionInputDelivered(tx, lease!, input.id, { operationId: id });
          else if (input) await recordDelivery(tx, input, id);
        }
        // Persist observed SDK consumption with the terminal run, including failed material
        // checks and recovered cards: a crash after this commit must not repeat a paid turn.
        if (settledInputs) {
          for (const receipt of settledInputs.receipts) await recordDelivery(tx, receipt, id);
          if (settledInputs.resumeCheckpoint) await clearCheckpoint(tx, settledInputs.resumeCheckpoint);
        }
        if (settledReturn) {
          await tx.sessionValue.deleteMany({
            where: {
              ...getKey("peerReturn"),
              session: { leaseFence: lease.fence, leaseOwner: lease.workerId },
              value: { equals: settledReturn },
            },
          });
        }
      },
    );
    await closeUnusedCardConfirmations(db, key, id);
    await deps.runner.operations?.end(id);
    await deps
      .afterRun?.(id)
      .catch((error) => getLogger().error("recruiting.sdk.after_run", error, { runId: id }));
    run = undefined;
    clearTimeout(turnTimeout);
  };
  const getKey = (name: string) => ({
    sessionId: key.sessionId,
    namespace: STATE,
    key: name,
  });
  const getValue = async (name: string) =>
    (
      await db.sessionValue.findUnique({
        where: { sessionId_namespace_key: getKey(name) },
      })
    )?.value;
  const setValue = async (name: string, value: unknown) => {
    const json = JSON.parse(JSON.stringify(value));
    await db.$transaction(async (tx) => {
      const held = await tx.conversationSession.updateMany({
        where: {
          id: key.sessionId,
          leaseFence: lease.fence,
          leaseOwner: lease.workerId,
        },
        data: { nextSeq: { increment: 1 } },
      });
      if (!held.count) throw new Error("The recruiting session lost its lease.");
      if (value === null) {
        await tx.sessionValue.deleteMany({ where: getKey(name) });
        return;
      }
      const { nextSeq: seq } = await tx.conversationSession.findUniqueOrThrow({
        where: { id: key.sessionId },
        select: { nextSeq: true },
      });
      await tx.sessionValue.upsert({
        where: { sessionId_namespace_key: getKey(name) },
        create: { ...getKey(name), value: json, seq },
        update: { value: json, seq },
      });
    });
  };
  async function recordDelivery(tx: Prisma.TransactionClient, input: Input, operationId: string) {
    const projected = input.payload.nativePeer
      ? await tx.sessionInput.findFirst({
          where: { id: input.id, sessionId: key.sessionId },
          select: { piEntryId: true },
        })
      : null;
    await markSessionInputDelivered(tx, lease!, input.id, {
      operationId,
      piEntryId: projected?.piEntryId ?? input.payload.nativePeer?.prompt ?? input.id,
    });
  }
  async function mark(input: Input, operationId: string) {
    await recordDelivery(db, input, operationId);
    for (const [uuid, queued] of submitted) if (queued.id === input.id) submitted.delete(uuid);
    const seen = seenWhenConsumed.get(input.id);
    if (seen !== undefined) {
      await setValue("seen", seen);
      seenWhenConsumed.delete(input.id);
    }
  }
  async function inTranscript(items: Input[]) {
    const candidates = items.filter(
      (i) => (i.kind === "message" || i.kind === "followUp") && !i.payload.nativePeer,
    );
    const entryId = (i: Input) => JSON.stringify(["claude", "", i.id]);
    if (!candidates.length) return [];
    const sent = new Set(
      (
        await db.sessionEntry.findMany({
          where: {
            sessionId: key.sessionId,
            type: "claude",
            customType: "",
            id: { in: candidates.map(entryId) },
            body: { path: ["type"], equals: "user" },
          },
          select: { id: true },
        })
      ).map((row) => row.id),
    );
    return candidates.filter((i) => sent.has(entryId(i)));
  }
  /** Whether the transcript holds a finished answer after this input's own entry. */
  async function answeredInTranscript(i: Input) {
    const entry = await db.sessionEntry.findFirst({
      where: { sessionId: key.sessionId, type: "claude", customType: "", id: JSON.stringify(["claude", "", i.id]) },
      select: { seq: true },
    });
    if (!entry) return false;
    return Boolean(
      await db.sessionEntry.findFirst({
        where: {
          sessionId: key.sessionId,
          seq: { gt: entry.seq },
          body: { path: ["message", "stop_reason"], equals: "end_turn" },
        },
        select: { seq: true },
      }),
    );
  }
  async function* inputs(requireLease: boolean, endpoint: Peer) {
    while (!closing && !allSignals.aborted) {
      if (!queue.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      while (queue.length) {
        const next = queue.shift()!;
        if (requireLease) await verifyStageLease(true, endpoint.stageGateway, key.spaceId);
        await discardPreview();
        if (closing) return;
        const input = next.uuid ? submitted.get(next.uuid) : undefined;
        previewPrompt = endpoint.recruiting && isRecruiterMessage(input) && !input?.payload.answeredCardId
          ? next.uuid : undefined;
        yield next;
        if (next.uuid) {
          inputWritten.get(next.uuid)?.();
          inputWritten.delete(next.uuid);
        }
      }
    }
  }
  let afterRenew: (() => void | Promise<void>) | undefined;
  heartbeat = setInterval(() => {
    void renewSessionLease(db, lease)
      .then((held) => {
        if (held) return afterRenew?.();
        outcome = "lease_lost";
        controller.abort();
      })
      .catch(fail);
  }, SESSION_HOST_TIMING.renewMs);
  try {
    const connectorAssignments = async () =>
      JSON.stringify(
        await db.botMcpServer.findMany({
          where: { spaceId: key.spaceId, userId: key.userId, botId: key.botId },
          orderBy: { serverId: "asc" },
          select: {
            serverId: true,
            updatedAt: true,
            server: { select: { revision: true, enabled: true } },
          },
        }),
      );
    const loadedAssignments = await connectorAssignments();
    const assignmentsChanged = async () => (await connectorAssignments()) !== loadedAssignments;
    const staleConnectionCatalog = (input: Input) =>
      input.kind === "cardAnswer" && input.payload.result?.connected === true && assignmentsChanged();
    const [config, transcriptEntry, savedNativeSession, card] = await Promise.all([
      loadSessionConfig(
        {
          ...deps.load,
          prisma: db,
          runner: deps.runner,
          registerSecrets: (values) => secrets.push(...values),
          trigger: () => run?.input?.trigger ?? "user",
        },
        key,
        RECRUITING_CLAUDE_MODEL,
      ),
      db.sessionEntry.findFirst({
        where: {
          sessionId: key.sessionId,
          type: "claude",
          customType: "",
          OR: [
            { body: { path: ["type"], equals: "user" } },
            { body: { path: ["type"], equals: "assistant" } },
          ],
        },
        select: { id: true },
      }),
      getValue("nativeSessionId"),
      getValue("deferred"),
    ]);
    const hasTranscript = Boolean(transcriptEntry);
    const savedCard = card as ClaudeCardCheckpoint | null;
    const deferred =
      hasTranscript || savedNativeSession ? await currentClaudeCard(db, key, savedCard) : savedCard;
    peer = await openClaudePeer({
      ...key,
      prisma: db,
      // A title alone occupies the SDK ID. Keep it only for a saved turn or a pending card.
      nativeSessionId:
        (hasTranscript || deferred) && typeof savedNativeSession === "string"
          ? (savedNativeSession as UUID)
          : hasTranscript
            ? undefined
            : randomUUID(),
      dataDir: deps.dataDir ?? ".rakazo",
      wake: (id) => deps.load.events.wakeSessions([id]),
      notify: (threadId, seq) => deps.projection.events.notify(threadId, seq),
    });
    const endpoint = peer;
    await verifyStageLease(config.requiresStageLease, endpoint.stageGateway, key.spaceId);
    if (savedNativeSession !== peer.nativeSessionId)
      await setValue("nativeSessionId", peer.nativeSessionId);
    if (deferred && deferred !== savedCard) await setValue("deferred", deferred);
    const roleAgent = endpoint.recruiting && endpoint.title !== "kruit";
    const activeMailInput = () =>
      roleAgent ? (run?.mailInputId ?? roleMailInputId(run?.input)) : undefined;
    const checkMailDisposition = async (
      inputId: string,
    ): Promise<{ error?: Error; pendingClarification?: boolean }> => {
      try {
        const progress = await roleMailDispositionProgress(db, key, inputId);
        if (progress.missing.length)
          return {
            error: new Error(
              `Candidate mail is missing a material disposition or its clarification receipt for these provider message IDs: ${JSON.stringify(progress.missing)}.`,
            ),
          };
        return {
          pendingClarification: progress.pendingClarification,
        };
      } catch {
        return {
          error: new Error(
            "The recorded material disposition could not be verified for this role's inbound mail.",
          ),
        };
      }
    };
    let owed = roleAgent ? ((await getValue("peerReturn")) as PeerReturn | null) : null;
    let writingReturn = Promise.resolve();
    const saveReturn = (value: PeerReturn | null) => {
      owed = value;
      writingReturn = writingReturn.then(() => setValue("peerReturn", value));
      return writingReturn;
    };
    const expectReturn = async (id: string, request: NonNullable<PeerReturn["following"]>) => {
      if (!owed || owed.runId !== id || currentReturnReceipt(owed))
        await saveReturn({ runId: id, ...request });
      else if (owed.callId)
        // This request arrived after the model submitted its earlier answer.
        await saveReturn({ ...owed, following: request });
    };
    const forwardedReturn = async (input: Input, id: string) => {
      const messageId = forwardedMessageId(input);
      if (roleAgent && messageId) {
        await expectReturn(id, {
          sourceMessageId: messageId, replyAddress: "kruit", request: input.payload.text,
        });
      }
    };
    // The SDK may pull the next prompt before consuming it. Its first frame names
    // the opening batch. Later steers can reach the native journal between tool rounds.
    const acceptedPrompt = (current: Run, id: string) => current.promptIds?.has(id) ?? id === current.input?.id;
    // The SDK can prefetch the next turn. Only a newly consumed steer supersedes a stopped answer.
    const clearSupersededAnswer = (current: Run, ids: readonly string[]) => {
      if (ids.some(id => !acceptedPrompt(current, id) && submitted.get(id)?.trigger === "user")) {
        postedAtStop.clear();
        stoppedDraft = undefined;
      }
    };
    const turnPrompts = async (current: Run) => {
      const prompts = [...submitted.values()];
      const accepted = (input: Input) => acceptedPrompt(current, input.id);
      const recorded = await inTranscript(prompts.filter(input => !accepted(input)));
      return prompts.filter(input => accepted(input) || recorded.includes(input));
    };
    const pendingForwards = async (current: NonNullable<typeof run>) => {
      const prior = owed?.runId === current.id ? owed : undefined;
      const pending = (await turnPrompts(current)).filter(i =>
        forwardedMessageId(i) && !current.forwardedForReturn?.has(i.id) &&
        !prior?.consumed?.some(row => row.inputId === i.id));
      const next = pending[0];
      if (next && !current.signal.aborted && !prior?.consumed && (!prior || currentReturnReceipt(prior)))
        await forwardedReturn(next, current.id);
      return pending;
    };
    const confirmReturn = (current: PeerReturn, callId: string, receipt: string) => {
      const updated = acknowledgePeerReturn(current, callId, receipt);
      if (updated === current) return;
      return saveReturn(
        updated.following && currentReturnReceipt(updated)
          ? { runId: updated.runId, ...updated.following }
          : updated,
      );
    };
    const originalReceipt = async (callId: string) => {
      const entry = await db.sessionEntry.findFirst({
        where: {
          sessionId: key.sessionId,
          type: "claude",
          customType: "",
          AND: [
            {
              body: {
                path: ["message", "content", "0", "tool_use_id"],
                equals: callId,
              },
            },
            { body: { path: ["toolUseResult", "success"], equals: true } },
          ],
        },
        select: { body: true },
      });
      return nativeMessageReceipt(
        (entry?.body as { toolUseResult?: unknown } | null)?.toolUseResult,
      );
    };
    let awaitingBackground = false;
    const beforeRoleStops = async (event: StopHookInput) => {
      await admitting;
      if (event.agent_id || event.session_id !== endpoint.nativeSessionId) return {};
      // A parent can stop between native child notifications, including when the
      // recruiter addressed this role directly and no peer return is owed.
      awaitingBackground = Boolean(event.background_tasks?.length);
      if (awaitingBackground) return {};
      const pendingHandoff = run?.handoffs?.beforeStop();
      const reasons: string[] = pendingHandoff ? [pendingHandoff] : [];
      const mailInputId = activeMailInput();
      if (mailInputId && !event.stop_hook_active) {
        const { error } = await checkMailDisposition(mailInputId);
        // A fact only (Development standard 7 and 12): the turn is never failed over it.
        if (error) reasons.push(error.message);
      }
      if (roleAgent && run && submitted.size > 1) await pendingForwards(run);
      if (owed && owed.runId === run?.id && !currentReturnReceipt(owed)) {
        for (const send of peerSends(owed).filter((send) => !send.receipt)) {
          const receipt = await originalReceipt(send.callId);
          if (receipt && owed) await confirmReturn(owed, send.callId, receipt);
        }
        if (owed && !currentReturnReceipt(owed))
          reasons.push("This turn came from Kruit. No SendMessage to kruit is recorded for it.");
      }
      // Only the request this turn owns can have work outstanding here.
      if (roleAgent && !event.stop_hook_active) {
        const open = await openRequestAtStop(db, key, {
          messageId: run?.source?.messageId,
          originalRequestId: run?.source?.originalRequestId,
          recruitingRequestId: run?.input?.payload.recruitingRequestId,
        });
        if (open) {
          reasons.push(open);
          // A continuation can change the answer. Preserve an unpublished draft
          // for a silent continuation without publishing a provisional count.
          const answer = lastAnswer;
          if (answer && run && !activeMailInput() && !isExactNoResponse(answer.text) && !postedAtStop.has(answer.text)) {
            const { uuid } = answer;
            if (shownLive.has(uuid)) postedAtStop.set(answer.text, uuid);
            else if (!withheld.some((frame) => frame.uuid === uuid)) stoppedDraft = answer;
          }
        }
      }
      // The SDK gets one Stop continuation. Its settled result independently verifies receipts.
      if (event.stop_hook_active || !reasons.length) return {};
      return { decision: "block" as const, reason: reasons.join(" ") };
    };
    let recoveringReturn: string | undefined;
    // The first result was already shown. A coordinator-only report has no new public answer.
    const reportOnly = (ids: readonly string[]) => Boolean(
      recoveringReturn && owed?.consumed && ids.every(id => id === recoveringReturn),
    );
    const resumeReturn = (pending: PeerReturn) => {
      const uuid = randomUUID();
      recoveringReturn = uuid;
      queue.push({
        type: "user",
        uuid,
        session_id: endpoint.nativeSessionId,
        parent_tool_use_id: null,
        origin: { kind: "coordinator" },
        client_composed: true,
        message: {
          role: "user",
          content: [
            "Kruit has not received this result. Report the outcome from the session history without repeating the work.",
            JSON.stringify({ originalPeerRequest: pending.request }),
          ].join("\n"),
        },
      });
      wake?.();
    };
    const readFacts = (input: Input, afterCompaction = false) =>
      config.runFacts(
        [inputMessage(input)], allSignals,
        async (contextKey) => (await getValue(ROLE_CONTEXT_VALUE)) === contextKey,
        { ...input, messageId: input.messageId ?? null, afterCompaction },
      );
    // After a compaction the facts come back in brief (state, decisions, the newest recruiter
    // messages, open cards; details one tool read away), as Claude Code re-adds only its memory
    // files and todos. Each SessionStart hook's additionalContext is capped at 10,000 characters
    // (code.claude.com/docs/en/hooks, hook output); a brief that still runs longer goes in parts.
    let compactRead: Promise<string[]> | undefined;
    const factsAfterCompaction = async (currentRun: Run) => {
      const prompts = await turnPrompts(currentRun);
      const input = prompts.at(-1) ?? currentRun.input;
      if (!input) return [];
      const materialRef = (prompts.findLast(i => i.payload.forwarded) ?? input).payload.materialRef;
      const [facts, current] = await Promise.all([readFacts(input, true), assignedSkills()]);
      const skills = skillNames.filter((_, index) => current.has(config.skills[index]!));
      return contextParts([
        ...(materialRef || config.skills.length ? [JSON.stringify({ materialRef, skills })] : []),
        ...facts.flatMap((m) => m.role !== "user" ? [] : typeof m.content === "string" ? [m.content] :
          m.content.flatMap((p) => p.type === "text" ? [p.text] : [])),
      ].join("\n\n"));
    };
    /** The instructions this process passes as the system prompt; set before the query starts. */
    let instructions: { text: string; hash: string } | undefined;
    const priorUsage = ((await getValue("usage")) ?? {}) as Record<string, ModelUsage>;
    const pending = () => pendingSessionInputs(db, key.sessionId) as unknown as Promise<Input[]>;
    const source = async (input: Input): Promise<Source | undefined> => {
      if (!input.messageId) return undefined;
      const cardRun =
        (input.kind === "cardAnswer" || input.payload.answeredCardId) && input.payload.runId
          ? await db.run.findFirst({
              where: {
                id: input.payload.runId,
                threadId: key.threadId,
                botId: key.botId,
              },
              select: { sourceMessageId: true },
            })
          : null;
      return {
        messageId: input.messageId,
        originalRequestId: cardRun?.sourceMessageId ?? input.payload.originalRequestId,
        words: input.payload.text,
      };
    };
    let withdrawn: { id: string; name: string; reason: string } | undefined;
    const humanForCard = (i: Input) =>
      i.kind === "cardAnswer"
        ? (i.payload.toolCallId === deferred?.id ||
            (!i.payload.toolCallId && Boolean(i.payload.effectId))) &&
          i.payload.effectId === deferred?.effectId
        : i.kind === "message" &&
          i.trigger === "user" &&
          !!i.messageId &&
          !(i.payload as { internal?: boolean }).internal;
    const queued = await pending();
    // Before native submission the copied input itself owns recovery (including
    // its files). Never enqueue an additional coordinator prompt for that copy.
    const queuedForward = owed?.sourceMessageId && queued.find((input) =>
      input.payload.forwarded && input.messageId === owed?.sourceMessageId);
    const returnInputs = (pending: PeerReturn) => pending.consumed
      ? pending.consumed.flatMap(({ inputId }) => submitted.get(inputId) ?? queued.find(i => i.id === inputId) ?? [])
      : queuedForward ? [queuedForward] : [];
    if (queuedForward && !deferred && owed && !owed.callId && !owed.consumed &&
        !(await inTranscript([queuedForward])).length) await saveReturn(null);
    // A receipt created in this worker is already being processed by the SDK. Only
    // redrive receipts left by a previous worker; never send the peer message a second time.
    const interruptedInbox = new Set(queued.filter((i) => i.payload.nativePeer).map((i) => i.id));
    // A crash after persisting a native deferral but before acknowledging the originating
    // input is recoverable: the durable card proves this exact input has already run.
    // A typed reply the SDK never journaled did not run, even when its resume published the card.
    const runOriginal = deferred?.runId && queued.find((i) =>
      i.id === deferred.runId ||
      (i.kind === "message" && i.messageId && i.messageId === deferred.sourceMessageId));
    const parkedOriginal = runOriginal &&
      !(runOriginal.kind === "message" && humanForCard(runOriginal) && !(await inTranscript([runOriginal])).length)
      ? runOriginal : undefined;
    if (parkedOriginal) await mark(parkedOriginal, parkedOriginal.id);
    const nextInput = (items: Input[]) =>
      items.find((i) => i !== parkedOriginal && (deferred ? humanForCard(i) : i.kind !== "stop"));
    let first = nextInput(queued);
    const parked = Boolean(deferred && !first);
    // Messages an earlier worker already handed to Claude Code are in the transcript; a restart
    // cut off the last one's turn. Claude Code re-runs that turn itself on resume when its host
    // sets CLAUDE_CODE_RESUME_INTERRUPTED_TURN (its own hosts do on a worker restart), and drops a
    // copy re-sent under the same uuid, so the last one is bound to the re-run and none is sent
    // again (stage 12-11: a preempted worker's role never answered its re-sent message).
    const handedOver = deferred || owed ? [] : await inTranscript(queued);
    const interrupted = handedOver.at(-1);
    for (const earlier of handedOver.slice(0, -1)) await mark(earlier, interrupted!.id);
    const runApproved = async (operationId: string, input: Input, effectId: string) =>
      runApprovedCall(
        {
          prisma: db,
          services: deps.runner.services,
          config,
          scope: await config.toolContext(),
          signal: allSignals,
        },
        operationId,
        input,
        effectId,
      );
    const attachmentsFor = (input: Input) =>
      messageAttachmentContent(
        { prisma: db, ...(deps.load.artifacts ? { artifacts: deps.load.artifacts } : {}) },
        key,
        { threadId: key.threadId, messageId: input.messageId },
      ).catch((): AttachmentContentBlock[] => [
        { type: "text", text: "The files attached to this message could not be read from storage." },
      ]);
    const typedMessage = async (input: Input) =>
      claudeUserInput(input, endpoint.nativeSessionId, [], await attachmentsFor(input), "now");
    let outcomeInputId: string | undefined;
    async function submitResumeInput(decision: Input, toolCallId: string, answer: ClaudeCardAnswer) {
      humanDecisionSent = true;
      if (answer.typed) {
        queue.push(await typedMessage(decision));
      } else {
        const resolution = withdrawn
          ? { unavailable: withdrawn.reason }
          : answer.effectId && answer.approved
            ? await runApproved(decision.id, decision, answer.effectId)
            : { text: answer.text, result: answer.result, approved: answer.approved };
        queue.push(claudeUserInput(decision, endpoint.nativeSessionId, [{
          type: "text",
          text: JSON.stringify({
            resolvedCard: {
              scope: "The recorded decision settles this card. Other tasks retain their own decisions and notifications.",
              toolCallId,
              outcome: resolution,
              roleInbox: answer.roleInbox,
              recruiterHistory: answer.recruiterHistory,
            },
          }),
        }]));
      }
      outcomeInputId = decision.id;
      wake?.();
    }
    if (first && deferred) {
      // OAuth may commit while this query loads. Resume the same durable decision with its grant.
      if (await staleConnectionCatalog(first)) return "reload_tools";
      resumeInput = first;
      const answer: ClaudeCardAnswer =
        first.kind === "cardAnswer"
          ? { ...first.payload }
          : {
              toolCallId: deferred.id,
              effectId: deferred.effectId,
              text: first.payload.text,
              // A suspended resume can publish another card before reading this message.
              // Its words predate that card and cannot answer it.
              typed: first === runOriginal || deferred.beforeCard?.includes(first.id) ? "before_card" : true,
              ...(first.messageId ? { messageId: first.messageId } : {}),
            };
      if (
        first.kind === "cardAnswer" &&
        answer.effectId &&
        !answer.toolCallId &&
        answer.effectId === deferred.effectId
      )
        answer.toolCallId = deferred.id;
      const original =
        deferred.name ??
        (await db.sessionEntry
          .findFirst({
            where: {
              sessionId: key.sessionId,
              type: "claude",
              customType: "",
              body: { path: ["attachment", "toolUseID"], equals: deferred.id },
            },
            orderBy: { seq: "desc" },
            select: { body: true },
          })
          .then(
            (row) =>
              (row?.body as { attachment?: { toolName?: string } } | undefined)?.attachment
                ?.toolName,
          ));
      const prefix = "mcp__recruiting__";
      if (
        original?.startsWith(prefix) &&
        !config.toolSet.tools.some((t) => prefix + t.name === original)
      ) {
        let reason = NO_LONGER_AVAILABLE;
        if (answer.effectId && answer.approved) {
          const where = {
            id: answer.effectId,
            spaceId: key.spaceId,
            run: { threadId: key.threadId, botId: key.botId, userId: key.userId },
          };
          const changed = await cancelUnavailableApproval(db, where);
          if (!changed.count) {
            const saved = await db.externalEffect.findFirst({
              where,
              select: { status: true, result: true },
            });
            if (!saved)
              throw new Error("The original approval is unavailable in this conversation.");
            if (saved.status !== "cancelled")
              reason = `The original action is recorded as ${saved.status}. This connection is no longer available.`;
          }
        }
        withdrawn = { id: deferred.id, name: original.slice(prefix.length), reason };
      }
      if (first.kind === "cardAnswer" && answer.effectId && answer.approved) {
        const row = await db.externalEffect.findFirst({
          where: {
            id: answer.effectId,
            spaceId: key.spaceId,
            run: {
              userId: key.userId,
              threadId: key.threadId,
              botId: key.botId,
            },
          },
          select: { result: true },
        });
        const draft = (row?.result as { mailReplyApproval?: Record<string, unknown> } | undefined)
          ?.mailReplyApproval;
        if (roleAgent && draft) {
          const evidence = await readRoleReplyApprovalEvidence(db, key, draft.inReplyTo).catch(() => ({
            roleInbox: { unavailable: true },
            recruiterHistory: { unavailable: true },
          }));
          if (evidence) Object.assign(answer, evidence);
        }
        // A standalone approval has its exact dispatch result. Each separate incoming
        // message already wakes its owner, and a role-wide query is available on request.
        if (draft)
          answer.approvedDraft = {
            body: draft.body,
            cc: draft.cc,
            to: draft.to,
            subject: draft.subject,
          };
      }
      if (answer.typed === true && !answer.effectId && answer.text) {
        const seq = await recordTypedCardAnswers(db, key, {
          text: answer.text,
          toolCallIds: [deferred.id],
          ...(first.messageId ? { messageId: first.messageId } : {}),
        });
        if (seq !== null) await deps.projection.events.notify(key.threadId, seq);
      }
      // Older native checkpoints identify the originating input by their run ID.
      const priorMailId =
        roleAgent && deferred.runId && !deferred.mailInputId
          ? await db.sessionInput.findFirst({
              where: {
                sessionId: key.sessionId,
                id: deferred.runId,
                kind: "followUp",
                trigger: "recruiting_checkin",
                payload: { path: ["wakeKey"], string_starts_with: "inbound-mail:" },
              },
              select: { id: true },
            })
          : null;
      const mailInputId = deferred.mailInputId ?? priorMailId?.id;
      if (mailInputId && deferred.resumingInputId !== first.id)
        await setValue("deferred", { ...deferred, mailInputId, resumingInputId: first.id });
      const recruiterSource = await source(first);
      const resumedQuestion =
        endpoint.title === "kruit" && !withdrawn && recruiterSource && answer.typed === true &&
        !answer.effectId && deferred.runId && original === prefix + "ask_user"
          ? await typedRoleQuestion(db, key, recruiterSource.messageId, {
              runId: deferred.runId,
              toolCallId: deferred.id,
            })
          : undefined;
      const resumed = await start({
        mailInputId,
        // Starting a distinct run settles the waiting row in the projection.
        id: first === runOriginal ? randomUUID() : first.id,
        input: first,
        source: resumedQuestion ? { ...recruiterSource!, ...resumedQuestion } : recruiterSource,
        answer,
      });
      if (owed && owed.runId === deferred.runId && !currentReturnReceipt(owed)) {
        await saveReturn({ ...owed, runId: resumed.id });
      }
      await forwardedReturn(first, resumed.id);
      // A message older than the card cannot confirm it (adoptCardConfirmation refuses
      // before_card); the offer only lets this run's end close the card its paused call left.
      if (!withdrawn && answer.typed && deferred.effectId && first.messageId) {
        await offerCardConfirmation(db, key, {
          runId: resumed.id,
          messageId: first.messageId,
          effectIds: [deferred.effectId],
        });
      }
      if (deferred.interruptedBeforeDeferral)
        await submitResumeInput(first, deferred.id, answer);
    }
    // Native peer deliveries can reach the verified journal without an SDK user echo.
    // A hook needs that same turn before the result, even for parallel reads.
    const journaledPeer = async (field: "promptId" | "id", value: string) => {
      if (endpoint.title !== "kruit" || (run && field === "promptId")) return;
      await admit(async () => {
        if ([...submitted.values()].some((i) => i.payload.nativePeer?.[field] === value)) return;
        const input = (await pending()).find((i) => i.payload.nativePeer?.[field] === value);
        if (!input?.payload.nativePeer || closing) return;
        const { prompt } = input.payload.nativePeer;
        submitted.set(prompt, input);
        if (!run) await start({ id: prompt, input });
      });
    };
    const effective = async (promptId?: string): Promise<ClaudeToolRun> => {
      // SDK hooks execute concurrently with user/peer stream consumption. A published
      // in-memory turn is not writable until its scoped run transaction commits.
      await admitting;
      await openingRun;
      if (!run) throw new Error("A native tool call has no authenticated conversation turn.");
      const current = run;
      // A hook prompt_id can differ from the client's UUID. Only a single
      // stamped input can resolve it without choosing among simultaneous requests.
      const single = submitted.size === 1 && current.promptIds?.size === 1 && current.input &&
        current.promptIds.has(current.input.id) ? submitted.get(current.input.id) : undefined;
      const prompt = promptId ? submitted.get(promptId) ?? single : undefined;
      const promptMessageId = isRecruiterMessage(prompt) ? prompt?.messageId : forwardedMessageId(prompt);
      return {
        id: current.id,
        ...(promptMessageId ? { promptMessageId } : {}),
        resolveQuestions: async (input) => {
          const seq = await answerHeldOpenQuestions(db, key, input);
          if (seq !== null) await deps.projection.events.notify(key.threadId, seq);
          return seq !== null;
        },
        showRole: (role, clientNonce = "open-role:" + role.groupId) =>
          publishMessage(
            { prisma: db, events: deps.projection.events },
            {
              ...key,
              id: current.id,
              trigger: current.input?.trigger ?? "bot_message",
            },
            "bot",
            [{ kind: "role_link", ...role }],
            undefined,
            clientNonce,
          ).catch(async (error) => {
            if (!isUniqueViolation(error)) throw error;
            const previous = await db.message.findUnique({
              where: { threadId_clientNonce: { threadId: key.threadId, clientNonce } },
              select: { id: true },
            });
            if (!previous) throw error;
            return previous;
          }),
        signal: current.signal,
        earlierMaterial: (currentId, earlierIds) => earlierRoleMaterial(db, key, currentId, earlierIds),
        openingBrief: (original) => openingQuestionBrief(db, key, original),
        pauseApproval: async (effectId) => {
          const paused = await deps.load.events.pauseRunForInput({
            ...key,
            runId: current.id,
            blocks: [],
            existingApprovalEffectId: effectId,
          });
          if (
            !paused &&
            !(await db.externalEffect.count({
              where: {
                id: effectId,
                spaceId: key.spaceId,
                runId: current.id,
                status: { in: ["approved", "denied"] },
              },
            }))
          )
            throw new Error("This approval card no longer has an active recruiting run.");
        },
        answer: current.answer,
        async recordRecruiterDecision() {
          if (humanDecisionSent || !current.input || !current.answer) return;
          const { input, answer } = current;
          humanDecisionSent = true;
          const reply = answer.typed && await typedMessage(input);
          if (reply && current.signal.aborted) return;
          const written = new Promise<void>((resolve) => inputWritten.set(input.id, resolve));
          // A typed reply is a new human prompt. A button press is already the tool's result.
          if (reply) {
            queue.push(reply);
          } else {
            queue.push({
              type: "user",
              uuid: input.id as UUID,
              session_id: endpoint.nativeSessionId,
              parent_tool_use_id: null,
              origin: { kind: "human" },
              shouldQuery: false,
              client_composed: true,
              message: { role: "user", content: JSON.stringify({
                source: "recruiter_card",
                approved: answer.approved === true,
                originalToolCallId: answer.toolCallId,
                ...(answer.approvedDraft ? { draft: answer.approvedDraft } : {}),
              }) },
            });
          }
          wake?.();
          await written;
        },
        runApproved: async (effectId) => {
          if (!current.input || current.answer?.effectId !== effectId || !current.answer.approved)
            throw new Error("This approval does not address the original action.");
          return runApproved(current.id, current.input, effectId);
        },
        started: (name, id, args) => {
          if (current.input?.payload.cancellationShownOnCard && id !== current.input.payload.toolCallId)
            current.continuedAfterCancellation = true;
          return projection.startTool(current.id, name, id, args);
        },
        ended: async (name, id, result, isError, args) => {
          await projection.endTool(current.id, name, id, result, isError);
          if (!roleAgent || isError) return;
          current.results ??= roleResults(endpoint.title);
          current.results.record(config.storedToolName(name), id, result.details, promptMessageId ?? undefined, args);
        },
      };
    };
    // A native query can consume several recruiter messages in one model turn. The address
    // identifies the destination, while the authenticated message ID identifies its original.
    const recruiterSources = async (current: Run) => {
      const sources = new Map<string, Source>();
      // A deferred card resumes outside the submitted prompt queue.
      if (current.source && (!current.input || current.input === resumeInput))
        sources.set(current.source.messageId, current.source);
      for (const input of await turnPrompts(current)) {
        const original = input.id === current.input?.id ? current.source :
          isRecruiterMessage(input) ? await source(input) : undefined;
        if (original) sources.set(original.messageId, original);
      }
      return sources;
    };
    const tools = createClaudeToolServer(
      config,
      db,
      lease.fence,
      effective,
      endpoint,
      async () => {
        const sources = run && await recruiterSources(run);
        return (id) => selectRecruiterSource(undefined, sources, id);
      },
      withdrawn,
      (runId, address, original, opening, deliveredId) => {
        if (!run || run.id !== runId) throw new Error("The originating recruiter turn has ended.");
        run.handoffs ??= new RoleHandoffs();
        const handoffs = run.handoffs;
        handoffs.prepare(address, original, opening);
        if (deliveredId) {
          handoffs.submitting(address, deliveredId);
          handoffs.acknowledge(deliveredId, deliveredId);
        }
      },
      secrets,
    );
    toolEndpoint = await listenClaudeTools(tools.server);
    skillsDir = await mkdtemp(join(peer.cwd, "skills-"));
    const skillNames = await writeClaudeSkills(skillsDir, config.skills);
    const assignedSkills = async () => currentClaudeSkills(config.skills, await config.currentSkills());
    // Specialists and the clock go in the startup flags (--agents, --mcp-config) rather than
    // the SDK's initialize message: a session resumed on a deferred tool call starts that turn
    // before initialize-borne agents and in-process MCP servers are registered (stage 12-16:
    // after a send card was approved the role lost both and converted a time by hand).
    const specialists = roleAgent ? claudeRecruitingSpecialists(config) : undefined;
    const agentsFile = specialists && join(skillsDir, "agents.json");
    if (agentsFile) await writeFile(agentsFile, JSON.stringify(specialists), { mode: 0o600 });
    if (endpoint.recruiting) clockEndpoint = await listenClaudeTools(recruitingClockServer());
    const loadedSkills = JSON.stringify(config.skills);
    const personalSkills = config.skills.flatMap((skill, index) =>
      skill.source === "user" ? [{ name: skill.name, skill: skillNames[index], revision: skill.revision }] : [],
    );
    const draftGrantFor = (input?: Input) =>
      endpoint.recruiting && isRecruiterMessage(input) && !input?.payload.answeredCardId
        ? nativeDraftGrant(deps, key)
        : null;
    const openingInput = interrupted ?? first;
    const draftGrant = await draftGrantFor(openingInput);
    const add = async (i: Input, skip: ReadonlySet<string>) => {
      if (i.id === resumeInput?.id || submitted.has(i.id)) return;
      if (
        !resumeInput &&
        !parked &&
        (i.kind === "message" || i.kind === "followUp") &&
        ((await assignmentsChanged()) ||
          JSON.stringify(await config.currentSkills()) !== loadedSkills)
      ) {
        // Keep this input pending. The existing session owner reopens its native query
        // against current grants before admitting the new request.
        if (!run) {
          outcome = "reload_tools";
          close();
        }
        return;
      }
      if (i.payload.nativePeer) {
        if (!interruptedInbox.has(i.id) || run || parked) return;
        const receipt = await publishedPeerAnswer(db, key, i.id);
        const previous = receipt.operationId
          ? await db.run.findFirst({
              where: { id: receipt.operationId, threadId: key.threadId, botId: key.botId },
              select: { status: true },
            })
          : null;
        if (
          receipt.published ||
          previous?.status === "cancelled" ||
          previous?.status === "failed"
        ) {
          if (receipt.published && receipt.operationId && previous?.status === "running") {
            await start({ id: receipt.operationId, input: i }, false);
            await finish();
          }
          await mark(i, receipt.operationId ?? i.id);
          interruptedInbox.delete(i.id);
          return;
        }
        const id = previous?.status === "running" ? receipt.operationId! : await openableRunId(i.id);
        await start({ id, input: i });
        await db.sessionInput.update({ where: { id: i.id }, data: { operationId: id } });
        submitted.set(i.id, i);
        queue.push({
          type: "user",
          uuid: i.id as UUID,
          session_id: endpoint.nativeSessionId,
          parent_tool_use_id: null,
          origin: { kind: "coordinator" },
          client_composed: true,
          message: {
            role: "user",
            content: JSON.stringify({
              note: "A role reply reached this conversation before the worker stopped. Its delivery was recorded.",
              role: i.payload.nativePeer.sender,
              result: i.payload.text,
            }),
          },
        });
        interruptedInbox.delete(i.id);
        wake?.();
        return;
      }
      if (i.kind === "stop") {
        const stoppedId = i.payload.runId ?? run?.id;
        if (stoppedId) {
          const stoppedReply = stoppedId === run?.id && resumeInput?.kind === "message" ? resumeInput : undefined;
          // interrupt() leaves an unread SDK prompt queued. A resume admits only this
          // reply, so close its query and retire the reply with the original checkpoint.
          if (stoppedReply) controller.abort();
          if (stoppedId === run?.id) {
            run.tools.abort();
            previewPrompt = undefined;
            await discardPreview();
          }
          await endStoppedSessionRun(deps, key, stoppedId);
          if (owed?.runId === stoppedId) await saveReturn(null);
          if (stoppedReply && deferred) {
            await db.$transaction(async (tx) => {
              await markSessionInputDelivered(tx, lease, stoppedReply.id, {
                operationId: stoppedId, piEntryId: humanDecisionConsumed ? stoppedReply.id : undefined,
              });
              await clearCheckpoint(tx, deferred.id);
            });
            await finish();
          } else {
            if (deferred?.runId === stoppedId) await setValue("deferred", null);
            if (run?.id === stoppedId) await client?.interrupt();
          }
        }
        await mark(i, stoppedId ?? i.id);
        if (parked && stoppedId === deferred?.runId) close();
        return;
      }
      if (i.kind === "cardAnswer" && !deferred) {
        // A card issued by an older worker/driver remains actionable via its saved exact request and account.
        if (i.payload.approved && i.payload.effectId)
          await offerCardConfirmation(db, key, {
            runId: run?.id ?? i.id,
            effectIds: [i.payload.effectId],
            press: true,
          });
      }
      // The run's opening and the input's context reads do not depend on each other: run them
      // together so the model starts after the slower of the two, not after both in turn.
      // What the person attached goes to the model whole, as the message's own content blocks.
      const attached = attachmentsFor(i);
      const reads = Promise.all([
        getValue("seen").then((seen) => roomCatchup(prismaCatchupSource(db), key, {
          messageId: i.messageId,
          seen: typeof seen === "number" ? seen : null,
          skip,
        })),
        // Every run opens with the current facts read from the records (role, count, cards, the
        // recruiter's own words); a compaction inside the run reads them again (SessionStart hook).
        readFacts(i),
        instructions
          ? getValue(INSTRUCTIONS_VALUE).then((held) => held !== instructions?.hash)
          : false,
      ]);
      reads.catch(() => undefined);
      await admit(async () => {
        if (!run) await start({ id: i.id, input: i, source: await source(i) });
        else if (!queuedForNextTurn(i) && i.messageId)
          await deps.runner.operations?.steered(run.id, i.messageId);
      });
      // A peer can start a run while the pump is reading the grants.
      if (queuedForNextTurn(i)) return;
      const recruiterMessageId = i.trigger === "user" && !i.payload.internal && !i.payload.forwarded
        ? i.messageId : undefined;
      const [caught, facts, instructionsChanged] = await reads;
      const roleContextKey = facts.flatMap((message) => {
        const value = (message as unknown as Record<string, unknown>)[ROLE_CONTEXT_KEY];
        return typeof value === "string" ? [value] : [];
      })[0];
      const prior = [...caught.messages, ...facts].flatMap((m) =>
        m.role === "user"
          ? typeof m.content === "string"
            ? [m.content]
            : m.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
          : [],
      );
      // The native resume input was excluded above. A later card press in this worker
      // must execute its own saved effect before the model sees the answer.
      let resolvedCard: unknown;
      if (i.kind === "cardAnswer" && i.payload.effectId && i.payload.approved) {
        resolvedCard = await runApproved(run!.id, i, i.payload.effectId);
      }
      const context =
        prior.length || resolvedCard || personalSkills.length || recruiterMessageId
          ? [
              {
                type: "text" as const,
                text: JSON.stringify({
                  conversationContext: prior,
                  recruiterMessageId,
                  ...(personalSkills.length
                    ? {
                        currentPersonalSkills: personalSkills,
                        skillUse:
                          "These are the current versions of the recruiter's personal skills, with their latest explicit changes. Earlier answers may have used a superseded version.",
                      }
                    : {}),
                  resolvedCard,
                }),
              },
            ]
          : [];
      const delivered = instructionsChanged ? instructions : undefined;
      if (delivered)
        context.unshift({
          type: "text" as const,
          text: `This conversation's instructions changed after its system prompt was recorded. Current instructions, superseding the recorded system prompt:\n\n${delivered.text}`,
        });
      if (run!.input?.id === i.id) await forwardedReturn(i, run!.id);
      submitted.set(i.id, i);
      // The SDK can background in-flight tools on a human steer. A queued request
      // stays a separate turn. Only a targeted stop calls interrupt().
      const priority =
        i.kind === "followUp" ? "later" :
        i.kind === "message" && i.trigger === "user" && i.messageId && !i.payload.internal &&
          !i.payload.answeredCardId && run?.id !== i.id ? "now" : undefined;
      queue.push(claudeUserInput(i, endpoint.nativeSessionId, context, await attached, priority));
      if (roleContextKey) await setValue(ROLE_CONTEXT_VALUE, roleContextKey);
      if (delivered) await setValue(INSTRUCTIONS_VALUE, delivered.hash);
      seenWhenConsumed.set(i.id, caught.seenThrough);
      wake?.();
    };
    const queuedForNextTurn = (row: Input) =>
      run && run.input?.id !== row.id && row.kind !== "stop" &&
      (row.kind === "followUp" || row.trigger !== "user");
    const pump = () => {
      if (recoveringReturn || settling || pumping || closing) return;
      pumping = (async () => {
        const rows = await pending();
        const skip = new Set(rows.flatMap((i) => (i.messageId ? [i.messageId] : [])));
        for (const row of rows) {
          if (closing || settling || allSignals.aborted) return;
          // Only a live recruiter message can steer the current turn. A queued follow-up
          // and an independent check-in keep their source and run until this turn settles.
          if (queuedForNextTurn(row)) continue;
          // The CLI replays the blocked tool as the first turn on resume. Injecting another
          // message before this result makes the provider see a synthetic missing-tool error.
          if (resumeInput && row.id !== resumeInput.id && row.kind !== "stop") continue;
          // A suspended native tool accepts only its own human resolution. Other triggers
          // keep their original durable inputs until the decision, including across restarts.
          if (parked && row.kind !== "stop" && !humanForCard(row)) continue;
          // The SDK reads promptSuggestions at startup. Leave the next input pending
          // and resume the same transcript if its grant or eligibility changed.
          if (!run && !parked && row.kind !== "stop" && row.id !== openingInput?.id &&
            (await draftGrantFor(row)) !== draftGrant) {
            outcome = "reload_tools";
            close();
            return;
          }
          if (!run && await staleConnectionCatalog(row)) {
            // A typed reply can settle request_connection before OAuth finishes. The verified
            // answer still carries the original work and must reach a query with the new tools.
            outcome = "reload_tools";
            close();
            return;
          }
          if (parked && humanForCard(row)) {
            // Wake the worker anew so its native resume reads this exact human card answer.
            close();
            return;
          }
          // When the SDK is about to suspend a call, the next input resumes it in a fresh client.
          if (!resumeInput && run && !submitted.has(row.id) && row.kind === "cardAnswer") continue;
          if (
            !resumeInput &&
            run &&
            !submitted.has(row.id) &&
            row.kind !== "stop" &&
            (await db.run.count({
              where: { id: run.id, status: "waiting_input" },
            }))
          )
            continue;
          await add(row, skip);
        }
      })()
        .catch(fail)
        .finally(() => {
          pumping = undefined;
        });
    };
    const idleMs = endpoint.recruiting ? RECRUITING_IDLE_MS : SESSION_HOST_TIMING.idleEvictMs;
    // A tool call the CLI moved to the background still owes its result: the session stays open
    // until it lands (headless docs: keep the input open until the task ends).
    const idle = () =>
      !run && !submitted.size && !backgroundTasks.size && Date.now() - lastActivity >= idleMs;
    afterRenew = async () => {
      // A pending input this owner has not handed to the model by now is held by one of these
      // states; the log names which (stage 12-09: a role session kept its lease for an hour
      // after a worker restart without taking its pending input).
      if (!run && !submitted.size && Date.now() - lastActivity > 60_000) {
        const waiting = await pending();
        if (waiting.length)
          getLogger().warn("recruiting.input.held", {
            sessionId: key.sessionId,
            inputs: waiting.map((i) => i.id),
            pumping: Boolean(pumping),
            settling,
            closing,
            recoveringReturn: !!recoveringReturn,
            resumeInput: resumeInput?.id ?? null,
            parked,
          });
      }
      pump();
      // Sessions admitted while every open one was busy close the longest idle once a turn ends.
      makeRoomForSessions();
      if (!idle()) return;
      // A people search this agent started (or, for Kruit, one it handed to a role) wakes it or
      // brings the recruiter back; reopening from storage costs several seconds, so the session
      // stays for it, then idles out as usual.
      if (await ownSearchRunning(db, key, Date.now(), endpoint.title === "kruit")) lastActivity = Date.now();
      else if (idle()) close();
    };
    const addresses = await endpoint.addresses();
    const instructionText = [
      config.systemPrompt,
      ...(endpoint.recruiting
        ? [
            "In a recruiter turn, text before the first tool call and the final answer are visible. Intermediate notes are private. Other turns show only the final answer.",
          ]
        : []),
      "Use ToolSearch for tools deferred at startup:",
      tools.capabilities,
      "Open relevant procedures with Skill by plugin-qualified name. Use native ListAgents and SendMessage for peers.",
      "Current peers:",
    ].join("\n");
    instructions = {
      text: `${instructionText}\n${JSON.stringify(addresses)}`,
      hash: createHash("sha256").update(instructionText).digest("hex"),
    };
    // A new session records these instructions on its first request.
    if (!hasTranscript) await setValue(INSTRUCTIONS_VALUE, instructions.hash);
    const sessionStore = claudeTranscript(
      db,
      lease,
      peer.nativeSessionId,
      resumeInput ? deferred?.cursor : undefined,
      endpoint.title === "kruit"
        ? async (tx, entry) => {
            await recordSupervisorInput(tx, key.sessionId, entry, endpoint.verifiedPeer);
          }
        : roleAgent ? endpoint.recordOpeningReceipt : undefined,
      (threadId, seq) => deps.projection.events.notify(threadId, seq),
    );
    let pid: number | undefined;
    releaseResident = admitResidentSession(key.sessionId, {
      idle: () => !run && !submitted.size,
      lastActivity: () => lastActivity,
      close,
    });
    if (interrupted) {
      const resumed = await start({ id: interrupted.id, input: interrupted, source: await source(interrupted) });
      await forwardedReturn(interrupted, resumed.id);
      submitted.set(interrupted.id, interrupted);
    }
    // Steering inside the MCP call interrupts its result. Wait for the SDK to accept
    // that exact result (including a withdrawn tool's error) before the model continues.
    const resumeReply = {
      matcher: "^mcp__recruiting__",
      hooks: [async (e: HookInput) => {
        if ((e.hook_event_name === "PostToolUse" ||
            (e.hook_event_name === "PostToolUseFailure" && !e.is_interrupt)) &&
            !e.agent_id && e.session_id === endpoint.nativeSessionId && resumeInput?.kind === "message" &&
            run?.answer?.typed && run.answer.toolCallId === e.tool_use_id)
          await (await effective()).recordRecruiterDecision();
        return {};
      }],
    };
    const native = {
      prompt: inputs(config.requiresStageLease, endpoint),
      options: {
        cwd: peer.cwd,
        includePartialMessages: endpoint.recruiting,
        promptSuggestions: draftGrant !== null,
        env: {
          ...modelEnvironment(peer),
          // A tool call past two minutes moves to a background task and its result arrives when it
          // ends, instead of holding the turn (code.claude.com/docs/en/mcp#automatic-backgrounding-of-long-tool-calls).
          CLAUDE_AUTO_BACKGROUND_TASKS: "1",
          ...(interrupted
            ? {
                CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
                CLAUDE_CODE_RESUME_REASON: "container_recreated",
                CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: String(RUN_WALL_CLOCK_LIMIT_MS),
              }
            : {}),
        },
        title: peer.title,
        model: RECRUITING_CLAUDE_MODEL.id,
        ...(effort ? { effort } : {}),
        ...(hasTranscript ? { resume: peer.nativeSessionId } : { sessionId: peer.nativeSessionId }),

        persistSession: true,
        sessionStore,
        sessionStoreFlush: "eager",
        settingSources: ["user"],
        skills: skillNames,
        plugins: [{ type: "local", path: skillsDir }],
        tools: [
          "Skill",
          "ToolSearch",
          ...(endpoint.recruiting ? ["Agent"] : []),
          ...(peer.recruiting ? ["ListAgents", "SendMessage"] : []),
        ],
        ...(agentsFile ? { extraArgs: { agents: agentsFile } } : {}),
        allowedTools: [
          ...(endpoint.recruiting ? [clockToolName] : []),
          "Skill",
          "ToolSearch",
          ...(peer.recruiting ? ["ListAgents", "SendMessage"] : []),
          ...(endpoint.recruiting ? ["Agent"] : []),
        ],
        mcpServers: { recruiting: toolEndpoint.config, ...(clockEndpoint ? { clock: clockEndpoint.config } : {}) },
        canUseTool: async (name, args, request) => {
          // The SDK asks again when a worker opens a suspended session. A system wake
          // cannot supply a denial. A real decision reopens the saved tool checkpoint.
          if (parked && request.toolUseID === deferred?.id) {
            if (!closing && !request.signal.aborted)
              await new Promise<void>((resolve) => {
                releaseParkedPermission = resolve;
                request.signal.addEventListener("abort", () => resolve(), { once: true });
              });
            throw new Error("The parked SDK permission closed without a human decision.");
          }
          await admitting;
          return (
            (run &&
              (await tools.resumePermission(
                name,
                args,
                request.toolUseID,
                endpoint.nativeSessionId,
                request.signal,
              ))) || {
              behavior: "deny",
              message: "This capability is outside the assigned recruiting tools.",
            }
          );
        },
        // No per-call spend ceiling: in streaming input one query() carries every turn of the
        // conversation and maxBudgetUsd counts the whole call (agent-sdk/cost-tracking, "Track
        // costs in streaming input mode"), so a $5 ceiling stopped a recruiter's send after the
        // conversation's earlier turns had spent it (prod 12-19). Spend stops only at the account's
        // monthly cap (maintainer 12-19: no blocks on recruiter requests).
        abortController: controller,
        systemPrompt: endpoint.recruiting
          ? { type: "preset", preset: "claude_code", append: instructions.text }
          : instructions.text,
        spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
          const childEnv: Record<string, string | undefined> = modelEnvironment(endpoint);
          // The transport adds its own entrypoint/stream flags. Never inherit credentials from API/worker.
          for (const name of [
            "CLAUDE_CONFIG_DIR", // SDK-owned, hydrated native transcript and settings on resume.
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_AGENT_SDK_VERSION",
            "CLAUDE_CODE_SDK_CLIENT",
            "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
          ]) {
            if (env[name]) childEnv[name] = env[name];
          }
          // Native SessionStore restores into a private configuration per process. Its account-level
          // peer discovery reads config/sessions; all this account's peers need that one registry.
          if (childEnv.CLAUDE_CONFIG_DIR && childEnv.CLAUDE_CONFIG_DIR !== endpoint.configDir) {
            const registry = join(endpoint.configDir, "sessions");
            mkdirSync(registry, { recursive: true, mode: 0o700 });
            symlinkSync(registry, join(childEnv.CLAUDE_CONFIG_DIR, "sessions"), "dir");
          }
          const child = spawn(command, args, {
            cwd,
            env: childEnv,
            signal,
            stdio: ["pipe", "pipe", "pipe"],
          });
          child.stderr.resume();
          pid = child.pid;
          return child;
        },
        hooks: {
          // A compaction summarizes the run's opening facts away. Claude Code runs SessionStart
          // hooks with source "compact" right after it, and their additionalContext goes back
          // into the conversation (code.claude.com/docs/en/hooks#sessionstart): the same facts
          // are read again from the records, so the rest of the run still has them.
          SessionStart: Array.from({ length: COMPACT_CONTEXT_PARTS + 1 }, (_, part) => ({
            matcher: "compact",
            hooks: [
              async (e: HookInput) => {
                if (e.hook_event_name !== "SessionStart" || e.source !== "compact" || !run) return {};
                compactRead ??= factsAfterCompaction(run);
                const text = (await compactRead)[part];
                return text
                  ? { hookSpecificOutput: { hookEventName: "SessionStart" as const, additionalContext: text } }
                  : {};
              },
            ],
          })),
          Stop: [
            {
              hooks: [async (e) => (e.hook_event_name === "Stop" ? beforeRoleStops(e) : {})],
            },
          ],
          PostToolUseFailure: [resumeReply],
          PostToolUse: [
            resumeReply,
            {
              matcher: "^SendMessage$",
              hooks: [
                async (e) => {
                  if (
                    e.hook_event_name !== "PostToolUse" ||
                    e.agent_id ||
                    e.session_id !== endpoint.nativeSessionId
                  )
                    return {};
                  const receipt = nativeMessageReceipt(e.tool_response);
                  if (receipt) {
                    const opened = run?.handoffs?.acknowledge(e.tool_use_id, receipt);
                    if (owed) await confirmReturn(owed, e.tool_use_id, receipt);
                    if (opened) return { hookSpecificOutput: {
                      hookEventName: "PostToolUse",
                      additionalContext: "Delivery to the newly opened role is confirmed. Its card and the original assignment are visible.",
                    } };
                  }
                  return {};
                },
              ],
            },
          ],
          PreToolUse: [
            {
              hooks: [
                async (...args) => {
                  const [event] = args;
                  if (event.hook_event_name !== "PreToolUse") return {};
                  if (!event.agent_id && event.session_id === endpoint.nativeSessionId && event.prompt_id)
                    await journaledPeer("promptId", event.prompt_id);
                  if (!event.tool_name.startsWith("mcp__recruiting__")) return {};
                  // A replay already has a durable checkpoint. Let canUseTool hold that
                  // permission; deferring again would replay it on the next wake after Stop.
                  if (
                    parked &&
                    !event.agent_id &&
                    event.session_id === endpoint.nativeSessionId &&
                    event.tool_use_id === deferred?.id
                  ) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "ask",
                      },
                    };
                  }
                  try {
                    return await tools.before(...args);
                  } catch (error) {
                    const message = redactSecrets(
                      error instanceof Error ? error.message : "Recruiting tool failed",
                      secrets,
                    );
                    getLogger().warn("recruiting.sdk.tool_failed", {
                      name: event.tool_name,
                      error: message,
                    });
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason: message,
                      },
                    };
                  }
                },
              ],
            },
            {
              matcher: "Skill",
              hooks: [
                async (event) => {
                  if (event.hook_event_name !== "PreToolUse") return {};
                  const requested = (event.tool_input as { skill?: string }).skill;
                  const index = skillNames.findIndex(
                    (name) => name === requested || name.split(":")[1] === requested,
                  );
                  const published = config.skills[index];
                  return !event.agent_id && published && (await assignedSkills()).has(published)
                    ? {}
                    : {
                        hookSpecificOutput: {
                          hookEventName: "PreToolUse",
                          permissionDecision: "deny",
                          permissionDecisionReason:
                            "This skill is no longer available at this revision in this conversation.",
                        },
                      };
                },
              ],
            },
            {
              matcher: "SendMessage",
              hooks: [
                async (event) => {
                  if (event.hook_event_name !== "PreToolUse") return {};
                  if (event.agent_id || event.session_id !== endpoint.nativeSessionId)
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason:
                          "Only this recruiting session can address a peer.",
                      },
                    };
                  const raw = event.tool_input as {
                    to?: string;
                    message?: string;
                  };
                  await admitting;
                  const intendedRun = run;
                  const target =
                    owed?.replyAddress && raw.to === owed.replyAddress && owed.runId === run?.id
                      ? "kruit"
                      : raw.to;
                  if (
                    roleAgent &&
                    intendedRun &&
                    typeof target === "string" &&
                    target !== "kruit"
                  ) {
                    // A child belongs to its native session. SDK delivery keeps its transcript
                    // and original task identity; the recruiting peer directory is for other sessions.
                    const children = await listSubagents(endpoint.nativeSessionId, {
                      sessionStore,
                    });
                    if (children.includes(target) && run === intendedRun && !intendedRun.signal.aborted)
                      return {
                        hookSpecificOutput: {
                          hookEventName: "PreToolUse",
                          permissionDecision: "allow",
                        },
                      };
                  }
                  const online =
                    typeof target === "string" &&
                    typeof raw.message === "string" &&
                    raw.message.trim().length > 0 &&
                    intendedRun && !intendedRun.signal.aborted &&
                    (await endpoint.prepareSend(target, intendedRun.signal).catch(error => {
                      if (!intendedRun.signal.aborted) throw error;
                      return false;
                    }));
                  const recorded =
                    online &&
                    roleAgent &&
                    target === "kruit" &&
                    (await originalReceipt(event.tool_use_id));
                  let roleBody = raw.message;
                  let forwarded: Input[] = [];
                  if (online && !recorded && roleAgent && target === "kruit") {
                    forwarded = await pendingForwards(intendedRun);
                    const current = owed?.runId === intendedRun.id ? owed : undefined;
                    const sourceId = current?.sourceMessageId;
                    const source = sourceId ? { messageId: sourceId } : intendedRun.source;
                    const ids = current?.consumed?.flatMap(i => i.reportMessageId ? [i.reportMessageId] : []) ?? [];
                    ids.push(...forwarded.map(input => input.messageId!));
                    if (!ids.length && source) ids.push(source.messageId);
                    roleBody = intendedRun.results?.report(raw.message!, ids) ?? raw.message;
                    roleBody = await endpoint.sourceFor(target, roleBody!, source, ids);
                  }
                  const prepared = target && intendedRun?.handoffs?.source(target);
                  const sources = online && !roleAgent && !prepared ? await recruiterSources(intendedRun) : undefined;
                  const original = prepared || selectRecruiterSource(undefined, sources);
                  // Reserve the native call before another hook can observe the same ID.
                  const returning =
                    endpoint.title !== "kruit" && target === "kruit" && owed?.runId === run?.id
                      ? owed
                      : null;
                  const reservation =
                    online &&
                    !recorded &&
                    returning &&
                    reservePeerReturn(returning, event.tool_use_id, peerBodyHash(roleBody!));
                  const reason =
                    !intendedRun || run !== intendedRun || intendedRun.signal.aborted
                      ? "The originating conversation turn is no longer active."
                      : recorded
                        ? "Kruit's delivery receipt is already recorded for this native tool call."
                        : reservation && "reason" in reservation
                          ? reservation.reason
                          : undefined;
                  const sourceError =
                    endpoint.title === "kruit" &&
                    !original && (sources?.size ?? 0) > 1
                      ? "Several recruiter messages are active. Use open_recruiting_chat with this address and the recruiterMessageId of the request you intend to forward."
                      : undefined;
                  const ok = online && !reason && !sourceError;
                  if (ok && reservation && !("reason" in reservation)) {
                    intendedRun.forwardedForReturn ??= new Set();
                    for (const input of forwarded) intendedRun.forwardedForReturn.add(input.id);
                    await saveReturn(reservation);
                  }
                  const text = ok && !roleAgent
                    ? await endpoint.sourceFor(target!, raw.message!, original)
                    : roleBody;
                  const delivered =
                    ok && !roleAgent && original && !intendedRun.signal.aborted
                      ? await endpoint.deliverRecruiterMessage(target!, text!, original, intendedRun.signal).catch((error: unknown) => {
                          if (error instanceof RoleMaterialConflict) return error;
                          throw error;
                        })
                      : undefined;
                  if (delivered) {
                    if (!(delivered instanceof RoleMaterialConflict)) {
                      intendedRun?.handoffs?.submitting(target!, event.tool_use_id);
                      intendedRun?.handoffs?.acknowledge(event.tool_use_id, delivered.inputId);
                    }
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason: delivered instanceof RoleMaterialConflict
                          ? delivered.message
                          : delivered.submitted
                            ? "The recruiter's message and your note were delivered to this role. No additional native message was sent."
                            : "This role already received the recruiter's message. Your new note was not sent.",
                      },
                    };
                  }
                  const allowed = ok && !intendedRun.signal.aborted;
                  if (allowed && target) intendedRun.handoffs?.submitting(target, event.tool_use_id);
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: allowed ? "allow" : "deny",
                      ...(allowed
                        ? {
                            updatedInput: { ...raw, to: target, message: text },
                          }
                        : {
                            permissionDecisionReason:
                              reason ??
                              sourceError ??
                              (endpoint.title === "kruit"
                                ? "No delivery to this address. Look up active role addresses with recruiting_candidates (roles), then use open_recruiting_chat. Use new_role for a new position the recruiter requested."
                                : "This recipient is unavailable or outside your assigned conversations."),
                          }),
                    },
                  };
                },
              ],
            },
          ],
        },
      },
    } satisfies Parameters<typeof query>[0];
    // A resumed session whose tools changed since it recorded them is compacted first, so its
    // next request records the current tools (claude-tool-refresh.ts). Not while a turn waits.
    const heldTools = hasTranscript ? await getValue(TOOLS_VALUE) : undefined;
    if (!hasTranscript) await setValue(TOOLS_VALUE, tools.catalogDigest);
    else if (heldTools !== tools.catalogDigest && !deferred && !interrupted && !resumeInput) {
      const compacted = await compactForCurrentTools(native.options, { sessionId: key.sessionId });
      if (compacted) {
        await setValue(ROLE_CONTEXT_VALUE, null);
        if (instructions) await setValue(INSTRUCTIONS_VALUE, instructions.hash);
        await setValue(TOOLS_VALUE, tools.catalogDigest);
      }
    }
    const streamPreview = async (m: SDKPartialAssistantMessage) => {
      if (closing || !run || m.parent_tool_use_id !== null || m.session_id !== endpoint.nativeSessionId)
        return;
      const event = m.event;
      if (event.type === "message_start") {
        await discardPreview();
        if (
          previewPrompt && m.user_message_uuid === previewPrompt &&
          isRecruiterMessage(run.input) && !activeMailInput() && !workedThisTurn &&
          !resumeInput && !m.resume_reason && !owed && !awaitingBackground &&
          !postedAtStop.size && ![...submitted.values()].some((i) => i.payload.nativePeer) &&
          !m.user_message_uuids?.some((id) => !isRecruiterMessage(submitted.get(id)))
        ) {
          preview = { runId: run.id, prefix: "" };
          previewPrompt = undefined;
        }
        return;
      }
      if (!preview || preview.runId !== run.id) return;
      if (event.type === "content_block_start") {
        const kind = event.content_block.type;
        if (kind === "text") preview.index = event.index;
        else if (kind !== "thinking" && kind !== "redacted_thinking") await discardPreview();
        return;
      }
      if (event.type === "content_block_stop" || event.type === "message_stop") {
        preview.index = undefined;
        return;
      }
      if (event.type !== "content_block_delta" || event.index !== preview.index ||
          event.delta.type !== "text_delta") return;
      let delta = event.delta.text;
      if (preview.prefix !== undefined) {
        // Keep even a split or repeated silent token out of live progress.
        delta = preview.prefix + delta;
        let rest = delta.trimStart();
        while (rest.startsWith(NO_RESPONSE)) rest = rest.slice(NO_RESPONSE.length).trimStart();
        if (NO_RESPONSE.startsWith(rest)) {
          preview.prefix = delta;
          return;
        }
        preview.prefix = undefined;
      }
      const runId = run.id;
      preview.write = projection.streamText(runId, delta).catch(() => {
        getLogger().warn("recruiting.preview.unavailable", { runId });
      });
      await preview.write;
    };
    client = query(native);
    const consume = (async () => {
      for await (const m of settledSpecialistResults(client!)) {
        if (allSignals.aborted) break;
        lastActivity = Date.now();
        if (run && (m.type === "assistant" || m.type === "stream_event") &&
          m.session_id === endpoint.nativeSessionId && !m.parent_tool_use_id) {
          const ids = promptIds(m);
          if (ids.length) {
            clearSupersededAnswer(run, ids);
            run.promptIds ??= new Set();
            for (const uuid of ids) run.promptIds.add(uuid);
          }
        }
        if (m.type === "stream_event") {
          await streamPreview(m);
          continue;
        }
        if (m.type === "prompt_suggestion") {
          if (m.session_id !== endpoint.nativeSessionId) continue;
          const target = pendingDraft;
          pendingDraft = undefined;
          if (!target || closing || run || submitted.size || queue.length) continue;
          predictionController = new AbortController();
          const signal = AbortSignal.any([allSignals, predictionController.signal]);
          void publishNativeDraft(deps, key, target, m.suggestion, secrets, signal).catch(() =>
            getLogger().warn("recruiting.draft.unavailable", { step: "publish" }),
          );
          continue;
        }
        // A compaction summarizes the role context away; the SessionStart hook above reads it
        // again, and the SDK records the current instructions as the system prompt again.
        if (m.type === "system" && m.subtype === "compact_boundary") {
          compactRead = undefined;
          await setValue(ROLE_CONTEXT_VALUE, null);
          if (instructions) await setValue(INSTRUCTIONS_VALUE, instructions.hash);
          await setValue(TOOLS_VALUE, tools.catalogDigest);
        }
        // Long tool calls move to background tasks (automatic backgrounding, CLAUDE_AUTO_BACKGROUND_TASKS);
        // the level signal replaces the live set on every change.
        if (m.type === "system" && m.subtype === "background_tasks_changed")
          backgroundTasks = new Set(m.tasks.map((task) => task.task_id));
        // A background task that settles after the turn ended starts the SDK's own next turn with
        // its result (headless docs: a task notification can follow a result and start another
        // turn); that turn is a run of its own, so its answer reaches the recruiter like any other.
        if (m.type === "system" && m.subtype === "task_notification")
          await admit(async () => {
            if (!run && !closing) await start({ id: randomUUID() });
          });
        if (m.type === "system" && m.subtype === "init") {
          turnStarted = true;
          getLogger().info("recruiting.sdk.ready", {
            sessionId: key.sessionId,
            servers: m.mcp_servers,
            toolCount: m.tools.length,
          });
        }
        if (m.type === "system" && ["mirror_error", "session_writes_lost"].includes(m.subtype))
          throw new Error("The recruiting session transcript could not be persisted.");
        if (m.type === "user" && m.origin?.kind === "peer" && !m.parent_tool_use_id && m.uuid) {
          previewPrompt = undefined;
          await discardPreview();
          const origin = m.origin;
          const deliveryId = m.uuid;
          await admit(async () => {
            const incoming =
              endpoint.title === "kruit"
                ? await db.$transaction((tx) =>
                    recordSupervisorInput(tx, key.sessionId, m, endpoint.verifiedPeer),
                  )
                : undefined;
            if (incoming?.deliveredAt) return;
            const input = incoming as unknown as Input | undefined;
            const sender =
              input?.payload.nativePeer?.sender ??
              (await endpoint.verifiedOrigin(origin.verifiedPeerPid));
            if (!sender)
              throw new Error("The incoming agent message did not originate from this account.");
            const source = await endpoint.receivedRecruiterSource(sender, origin.body);
            const id =
              run?.id ?? (parked && deferred?.runId ? deferred.runId : await openableRunId(deliveryId));
            if (sender === "kruit" && roleAgent) {
              const request = {
                sourceMessageId: source?.messageId,
                replyAddress: origin.from,
                request: origin.body,
              };
              await expectReturn(id, request);
            }
            if (input) {
              submitted.set(deliveryId, input);
              if (!run)
                await db.sessionInput.update({
                  where: { id: input.id },
                  data: { operationId: id },
                });
            }
            if (!run) {
              await start({ id, input, source });
              // The native handoff bypasses the ordinary input queue. Its saved request or
              // supervisor receipt lets a fresh SDK query continue with the current grants.
              if (!parked && !deferred && (input || owed?.runId === id) && await assignmentsChanged()) {
                outcome = "reload_tools";
                close();
              }
            } else if (source) await deps.runner.operations?.steered(run.id, source.messageId);
          });
        }
        if (m.type === "assistant" && !m.parent_tool_use_id && run) {
          run.apiFailure = m.error;
          if (m.error) await discardPreview();
          if (activeMailInput()) {
            for (const uuid of promptIds(m)) {
              const input = uuid === resumeInput?.id ? resumeInput : submitted.get(uuid);
              if (input) observedMailInputs.set(uuid, input);
            }
          }
        }
        if (m.type === "assistant" && !m.parent_tool_use_id && !m.error && run) {
          if (reportOnly(promptIds(m))) continue;
          if (resumeInput?.kind === "message" && !humanDecisionConsumed) {
            humanDecisionConsumed =
              m.user_message_uuid === resumeInput.id ||
              Boolean(m.user_message_uuids?.includes(resumeInput.id));
            if (!humanDecisionConsumed) continue;
          }
          const text = m.message.content
            .flatMap((b) => (b.type === "text" ? [b.text] : []))
            .join("");
          const toolStep = m.message.content.some(
            (b) => b.type === "tool_use",
          );
          if (resumeInput?.kind === "cardAnswer" && run.answer?.approved && !humanDecisionSent)
            continue;
          if (text.trim()) {
            lastAnswer = { uuid: m.uuid, text };
            // On a message the recruiter typed, in a role's conversation or Kruit's main chat, they
            // see the agent's opening words at once (user decisions 2026-12-11 and 2026-12-15).
            // Text written after a tool result is the agent's working notes, kept like thinking;
            // the turn's answer shows at its result (user decision 2026-12-18: stage notes such as
            // "Try adding as a lead directly." followed a tool error). A request Kruit forwarded,
            // notices, resumes, and mail and send-card turns show their answer alone.
            const input = run.input;
            const recruiterTurn = isRecruiterMessage(input);
            if (
              (!endpoint.recruiting || (recruiterTurn && !workedThisTurn)) &&
              !activeMailInput() &&
              !(input?.kind === "cardAnswer" && input.payload.effectId) &&
              !isExactNoResponse(text) && !postedAtStop.has(text)
            ) {
              if ([...submitted.values()].some((i) => i.payload.nativePeer)) withheld.push(lastAnswer);
              else {
                await projection.postText(run.id, text, m.uuid);
                preview = undefined;
                shownLive.add(m.uuid);
              }
            }
          }
          if (toolStep) {
            workedThisTurn = true;
            await discardPreview();
          }
        }
        if (m.type !== "result") continue;
        const resultAt = lastActivity;
        // The SDK can journal the peer prompt without echoing a user frame.
        // Only the exact, verified receipt in this session can own that result.
        const originId =
          m.origin?.kind === "peer" && "msg_id" in m.origin ? m.origin.msg_id : undefined;
        if (typeof originId === "string" && originId) await journaledPeer("id", originId);
        if (!run) continue;
        const postedLive = lastAnswer && shownLive.has(lastAnswer.uuid) ? lastAnswer.uuid : undefined;
        shownLive.clear();
        workedThisTurn = false;
        settling = true;
        const id = run.id;
        let error =
          m.subtype === "success"
            ? m.is_error
              ? new Error(m.result)
              : undefined
            : new Error([m.subtype, ...m.errors].join(" "));
        if (error && m.subtype === "success" && m.terminal_reason === "api_error") {
          // Some SDK versions label an HTTP 402 as "unknown"; the SDK still reports its HTTP status.
          if (
            [
              "billing_error",
              "authentication_failed",
              "oauth_org_not_allowed",
              "account_on_hold",
              "verification_required",
              "cloud_credential_error",
              "model_not_found",
              "invalid_request",
            ].includes(run.apiFailure ?? "") ||
            /^API Error: (?:400|401|402|403|404|422)\b/.test(m.result)
          )
            run.stopKind = "model_blocked";
        }
        if (m.subtype === "error_max_budget_usd") {
          run.stopKind = "cost";
          error = new Error(
            m.errors.join(" ") || `This run reached its $${RUN_COST_LIMIT_USD} spending limit.`,
          );
        }
        for (const [model, usage] of Object.entries(m.modelUsage ?? {})) {
          const last = priorUsage[model];
          // A resumed query restores cumulative counters; a reset starts a fresh accounting period.
          const previous = last && last.costUSD <= usage.costUSD ? last : undefined;
          await reportClaudeUsage(id, m.uuid, model, usage, previous);
          priorUsage[model] = usage;
        }
        if (Object.keys(m.modelUsage ?? {}).length) await setValue("usage", priorUsage);
        const held = m.subtype === "success" ? m.deferred_tool_use : undefined;
        const consumed = [
          ...promptIds(m),
          // Claude Code's re-run of a turn a restart cut off answers the interrupted message even
          // when a message folded into it takes over the echo (big-AY pause play 12-11: the
          // folded stop was acknowledged, the interrupted notice was not, and the role waited).
          ...(m.resume_reason && interrupted && submitted.has(interrupted.id) ? [interrupted.id] : []),
        ];
        // An independent peer turn echoes its native envelope ID. A folded peer can instead
        // appear only in the assistant's persisted parent chain, inside an echoed human turn.
        const incoming: Input[] = [];
        const pending: Input[] = [];
        for (const [uuid, i] of submitted) {
          const peer = i.payload.nativePeer;
          if (!peer) continue;
          if (consumed.includes(uuid) || peer.id === originId) incoming.push(i);
          else pending.push(i);
        }
        // The CLI journals a peer folded into an active turn as a queued command without a
        // live user frame. The mirror recorded its receipt; the answer's own parent chain binds it.
        if (endpoint.title === "kruit" && lastAnswer && m.subtype === "success" && !error && !held)
          for (const row of await pendingSessionInputs(db, key.sessionId)) {
            const i = row as unknown as Input;
            if (i.payload.nativePeer && ![...incoming, ...pending].some((known) => known.id === i.id))
              pending.push(i);
          }
        if (pending.length && lastAnswer && m.subtype === "success" && !error && !held) {
          const folded = await foldedSupervisorPrompts(
            db,
            key.sessionId,
            lastAnswer.uuid,
            consumed,
            pending.map((i) => i.payload.nativePeer!.prompt),
          );
          incoming.push(...pending.filter((i) => folded.includes(i.payload.nativePeer!.prompt)));
        }
        // A restored tool may finish before the SDK ever receives the new question.
        if (!held && !error && deferred && resumeInput && run.answer && !humanDecisionSent &&
          ((resumeInput.kind === "message" && !consumed.includes(resumeInput.id)) ||
            (resumeInput.kind === "cardAnswer" && run.answer.approved && run.answer.effectId === deferred.effectId))) {
          await submitResumeInput(resumeInput, deferred.id, run.answer);
          settling = false;
          continue;
        }
        if (outcomeInputId && !held && !error && !consumed.includes(outcomeInputId)) {
          settling = false;
          continue;
        }
        const mailInputId = activeMailInput();
        const waitingForHumanEcho =
          resumeInput?.kind === "message" &&
          humanDecisionSent &&
          !consumed.includes(resumeInput.id);
        // An immediate steer can end the replay's stream. The SDK already has the next
        // turn, so keep reading the same query without resubmitting or settling the reply.
        if (waitingForHumanEcho && !humanDecisionConsumed && !run.signal.aborted &&
            m.subtype === "error_during_execution" && m.terminal_reason === "aborted_streaming" &&
            (m.queued_turn_count ?? 0) > 0) {
          settling = false;
          continue;
        }
        const mailSettled =
          mailInputId && !held && !error && !awaitingBackground && !waitingForHumanEcho;
        const mailProgress = mailSettled ? await checkMailDisposition(mailInputId) : undefined;
        // A missing filing is a fact the Stop hook already gave the role; the answer still goes out.
        if (mailProgress?.error)
          getLogger().warn("recruiting.mail.disposition_missing", { runId: id, error: mailProgress.error.message });
        clearSupersededAnswer(run, consumed);
        const stoppedEntry = m.subtype === "success" ? postedAtStop.get(m.result) : undefined;
        const answerId = stoppedEntry ??
          (m.subtype === "success" && lastAnswer?.text === m.result ? lastAnswer.uuid : m.uuid);
        const internalReport = !incoming.length && reportOnly(consumed);
        if (internalReport) projection.dropSteps(id);
        else if (!held && !error) {
          const answeredSteer = consumed.some((uuid) =>
            isRecruiterMessage(uuid === resumeInput?.id ? resumeInput : submitted.get(uuid)),
          );
          const resolvedMail = mailSettled &&
            (!mailProgress?.pendingClarification || answeredSteer || m.origin?.kind === "peer");
          const answeredCard = run.input?.kind === "cardAnswer" && run.input.payload.effectId;
          // A button press has its own persistent UI outcome. The SDK still consumes the
          // denied tool result so pending work, an explicit message, or a peer can continue.
          const cardOnlyCancellation = answeredCard && run.input?.payload.cancellationShownOnCard &&
            !answeredSteer && !mailInputId && !owed && !awaitingBackground && !run.continuedAfterCancellation;
          // A final answer of exactly NO_RESPONSE posts nothing (the silent reply of routines and
          // heartbeat turns). A background job's result reaches the role as its own turn and its
          // reply is shown as usual, as Claude Code shows the reply to a task notification; an open
          // question stays open as a held-open card, not by hiding replies (round CY 12-13: a
          // hidden reply dropped the final "50 found" the recruiter had asked for).
          const silentReply = m.subtype === "success" && isExactNoResponse(m.result);
          const publicAnswer = incoming.length > 0 || (!cardOnlyCancellation && (resolvedMail ||
            (!mailInputId && (answeredCard || (endpoint.recruiting && !awaitingBackground)))));
          if (publicAnswer && !silentReply && m.subtype === "success" && m.result.trim() && !stoppedEntry) {
            // Only a published answer can prove a peer delivery after a worker restart.
            if (incoming.length) {
              await db.sessionInput.updateMany({
                where: {
                  sessionId: key.sessionId,
                  id: { in: incoming.map((i) => i.id) },
                  deliveredAt: null,
                },
                data: { piEntryId: answerId, operationId: id },
              });
            }
            if (answerId !== postedLive) await projection.postText(id, m.result, answerId);
          } else if (silentReply && !incoming.length && stoppedDraft && !awaitingBackground && !mailInputId && !cardOnlyCancellation) {
            await projection.postText(id, stoppedDraft.text, stoppedDraft.uuid);
          } else if (silentReply) {
            // Rounds BF: without a reply the tool steps stood alone as an empty-looking message.
            projection.dropSteps(id);
          } else if (!incoming.length && !mailInputId) {
            for (const frame of withheld) await projection.postText(id, frame.text, frame.uuid);
          }
        }
        await discardPreview();
        // A background idle result is not terminal: the stopped draft waits for the true result.
        if (held || error || !awaitingBackground) {
          postedAtStop.clear();
          stoppedDraft = undefined;
        }
        // Only the visible result of one human exchange can own a suggestion.
        const prediction =
          draftGrant !== null &&
          !internalReport &&
          endpoint.recruiting &&
          isRecruiterMessage(run.input) &&
          run.input?.messageId &&
          !run.input.payload.answeredCardId &&
          !mailInputId &&
          !held &&
          !error &&
          !run.stopKind &&
          !incoming.length &&
          !consumed.some((uuid) => {
            const other = submitted.get(uuid);
            return other && other.id !== run?.input?.id && isRecruiterMessage(other);
          }) &&
          m.subtype === "success" &&
          m.result.trim() &&
          !isExactNoResponse(m.result)
            ? {
                runId: id,
                grant: draftGrant,
                resultAt,
                entryId: answerId,
              }
            : undefined;
        withheld = [];
        lastAnswer = undefined;
        if (!held && !error && awaitingBackground) {
          // Native tasks wake this same live query. Their current result is an idle boundary.
          settling = false;
          continue;
        }
        if (roleAgent && !held && !error && !run.signal.aborted) {
          const current = owed?.runId === id ? owed : undefined;
          const queued = !!(recoveringReturn && current?.consumed && consumed.length && !consumed.includes(recoveringReturn));
          const pending = latePeerReturn(id, current, consumed.flatMap(uuid => submitted.get(uuid) ?? []),
            run.forwardedForReturn, queued);
          if (pending) {
            await saveReturn(pending);
            if (!queued) resumeReturn(pending);
            settling = false;
            continue;
          }
          if (current && !currentReturnReceipt(current)) {
            getLogger().warn("recruiting.peer_return.missing", { runId: id });
            if (current.consumed) error = new Error("The role finished the work but its report to Kruit was not confirmed.");
          }
        }
        getLogger().info("recruiting.sdk.result", {
          id,
          terminal: m.subtype === "success" ? m.terminal_reason : m.subtype,
          draftEnabled: draftGrant !== null,
          draftEligible: !!prediction && !error,
          toolId: held?.id,
        });
        if (held) {
          const cards = await db.message.findMany({
            where: { threadId: key.threadId, runId: id, role: "bot" },
            select: { blocks: true },
          });
          const card = cards
            .flatMap((row) => (Array.isArray(row.blocks) ? row.blocks : []))
            .find(
              (b) =>
                b &&
                typeof b === "object" &&
                !Array.isArray(b) &&
                b.kind === "ask" &&
                b.toolCallId === held.id,
            ) as { approvalEffectId?: string } | undefined;
          if (!card)
            throw new Error("The SDK deferred an action without its original product card.");
          const checkpoint = await db.sessionEntry.findFirst({
            where: {
              sessionId: key.sessionId,
              type: "claude",
              customType: "",
              body: { path: ["attachment", "toolUseID"], equals: held.id },
            },
            orderBy: { seq: "desc" },
            select: { body: true },
          });
          const cursor = (checkpoint?.body as { uuid?: string } | undefined)?.uuid;
          await setValue("deferred", {
            id: held.id,
            name: held.name,
            effectId: card.approvalEffectId,
            mailInputId,
            runId: id,
            sourceMessageId: run.input?.messageId,
            cursor,
          });
        }
        // A native replay can finish before the following keyboard message runs. Both belong
        // to the same human decision; keep its product run open until the SDK consumes it.
        if (!held && !error && waitingForHumanEcho) {
          settling = false;
          continue;
        }
        // An error or another card can interrupt the resume before the SDK reads a reply.
        // The paused card then still waits for one, so its checkpoint stays.
        const resumeUnread = resumeInput?.kind === "message" && (held || error) && !humanDecisionConsumed &&
          !consumed.includes(resumeInput.id) && !(await inTranscript([resumeInput])).length;
        const checkpointReceipt = mailInputId || outcomeInputId || deferred?.interruptedBeforeDeferral;
        if (!held && deferred && resumeInput && !checkpointReceipt && !resumeUnread)
          await setValue("deferred", null);
        const acknowledgements = consumed.flatMap((uuid) =>
          submitted.has(uuid) ? [submitted.get(uuid)!] : [],
        );
        if (resumeInput && !resumeUnread) acknowledgements.push(resumeInput);
        for (const i of [...incoming, ...observedMailInputs.values()])
          if (!acknowledgements.some((a) => a.id === i.id)) acknowledgements.push(i);
        // Older error/deferral frames omit the UUID. Match only an unambiguous active original.
        if (!acknowledgements.length && (held || error) && run.input && submitted.has(run.input.id))
          acknowledgements.push(run.input);
        const settledReturn =
          owed?.runId === id && currentReturnReceipt(owed) && !held ? owed : undefined;
        // SDK consumption is independent of the peer receipt. An unconfirmed report
        // cannot make completed work eligible for execution a second time.
        const recovered = recoveringReturn && owed?.runId === id && (owed.consumed || settledReturn) ? owed : undefined;
        if (recovered)
          for (const input of returnInputs(recovered))
            if (!acknowledgements.some(i => i.id === input.id)) acknowledgements.push(input);
        await finish(
          error,
          settledReturn,
          (checkpointReceipt || settledReturn || recovered) && !held
            ? {
                receipts: acknowledgements,
                resumeCheckpoint: resumeInput && deferred && !resumeUnread ? deferred.id : undefined,
              }
            : undefined,
        );
        recoveringReturn = undefined;
        if (settledReturn && settledReturn === owed) owed = null;
        for (const i of acknowledgements) await mark(i, id);
        resumeInput = undefined;
        outcomeInputId = undefined;
        if (held || error) {
          close();
          break;
        }
        pendingDraft = !closing && !submitted.size && !queue.length ? prediction : undefined;
        const next = submitted.values().next().value;
        if (next) {
          const started = await start({ id: next.id, input: next, source: await source(next) });
          await forwardedReturn(next, started.id);
        }
        settling = false;
        pump();
      }
    })();
    void consume.catch((error) => {
      if (!closing && !allSignals.aborted) fail(error);
    });
    await client.initializationResult();
    if (!pid) throw new Error("Claude did not start its recruiting process.");
    await peer.started(pid);
    // Claude Code starts the re-run at once. When it starts no turn and the transcript shows that
    // turn's answer, only its delivery record was lost: end the run as such (deadlock timeout).
    // When the transcript shows the turn was cut before it answered, the message goes to Claude
    // Code again as a new entry, so it is answered once (stage 12-12: a deploy cut a role's turn
    // after one tool call, no re-run started, and the recruiter's question went unanswered).
    if (interrupted)
      setTimeout(() => {
        const current = run;
        if (turnStarted || settling || closing || current?.input?.id !== interrupted.id) return;
        void answeredInTranscript(interrupted)
          .then(async (answered) => {
            if (turnStarted || settling || closing || run !== current) return;
            if (!answered) {
              const uuid = randomUUID();
              submitted.set(uuid, interrupted);
              queue.push(claudeUserInput({ ...interrupted, id: uuid }, endpoint.nativeSessionId, []));
              wake?.();
              return;
            }
            settling = true;
            await finish(
              new Error("This message's turn ended in an earlier worker before its result was recorded; it was not run again."),
            );
            await mark(interrupted, current.id);
            settling = false;
            pump();
          })
          .catch(fail);
      }, INTERRUPTED_TURN_WAIT_MS).unref?.();
    if (
      owed &&
      !deferred &&
      !run &&
      !queued.some(
        (i) => i.kind === "stop" && (!i.payload.runId || i.payload.runId === owed?.runId),
      )
    ) {
      const previous = await db.run.findFirst({
        where: {
          id: owed.runId,
          threadId: key.threadId,
          spaceId: key.spaceId,
          botId: key.botId,
          userId: key.userId,
        },
        select: { status: true },
      });
      if (previous && previous.status !== "running") {
        // A cancelled, failed or completed operation is never restarted by a peer wake.
        await saveReturn(null);
      } else {
        const queuedMail = queued.find((i) => roleMailInputId(i) === owed!.runId);
        await start({
          id: owed.runId,
          input: queuedMail,
          source: owed.sourceMessageId ? { messageId: owed.sourceMessageId } : undefined,
        });
        if (
          queuedMail &&
          (await db.sessionEntry.findFirst({
            where: {
              sessionId: key.sessionId,
              type: "claude",
              customType: "",
              id: JSON.stringify(["claude", "", queuedMail.id]),
              body: { path: ["type"], equals: "user" },
            },
            select: { id: true },
          }))
        )
          observedMailInputs.set(queuedMail.id, queuedMail);
        const home = addresses.find((a) => a.address === "kruit");
        for (const send of peerSends(owed).filter((send) => !send.receipt)) {
          const receipt = await originalReceipt(send.callId);
          const received =
            !receipt && home
              ? await db.sessionInput.findFirst({
                  where: {
                    session: {
                      threadId: home.threadId,
                      userId: key.userId,
                      spaceId: key.spaceId,
                    },
                    AND: [
                      {
                        payload: {
                          path: ["nativePeer", "sourceSession"],
                          equals: key.sessionId,
                        },
                      },
                      {
                        payload: { path: ["nativePeer", "sourceRun"], equals: owed.runId },
                      },
                      {
                        payload: {
                          path: ["nativePeer", "sourceCall"],
                          equals: send.callId,
                        },
                      },
                    ],
                  },
                  select: { payload: true },
                })
              : null;
          const verifiedReceipt = (received?.payload as { nativePeer?: NativePeerReceipt } | null)
            ?.nativePeer?.id;
          const confirmed = receipt ?? verifiedReceipt;
          if (confirmed) await confirmReturn(owed, send.callId, confirmed);
        }
        if (owed.callId) {
          // A submitted tool is never retried when its native receipt cannot be recovered.
          const settledReturn = owed;
          await finish(
            currentReturnReceipt(owed)
              ? undefined
              : new Error(
                  "The previous worker submitted a result to Kruit, but its delivery is unconfirmed. It was not sent again.",
                ),
            settledReturn,
            { receipts: [...observedMailInputs.values(), ...returnInputs(settledReturn)] },
          );
          if (settledReturn === owed) owed = null;
        } else {
          resumeReturn(owed);
        }
      }
    }
    // A notice on the session topic is an input or the recruiter writing (threads.prepare): both
    // keep the session from idling out.
    unsub = await deps.realtime.subscribe(
      sessionTopic(key.sessionId),
      AsyncResource.bind(() => {
        lastActivity = Date.now();
        pump();
      }),
    );
    scheduleTimer = setInterval(pump, 1000);
    pump();
    await consume;
    if (fatal) throw fatal;
    if (!closing && !allSignals.aborted && activeMailInput())
      throw new Error(
        "The native session closed before the candidate mail turn produced a result.",
      );
    return outcome;
  } catch (error) {
    if ((!allSignals.aborted && !closing) || fatal) {
      const failure = fatal ?? (error instanceof Error ? error : new Error(String(error)));
      if (!run) {
        const first = (await pendingSessionInputs(db, key.sessionId))[0] as unknown as
          | Input
          | undefined;
        if (first) await start({ id: first.id, input: first }, false);
      }
      await finish(
        failure,
        undefined,
        observedMailInputs.size
          ? {
              receipts: [...observedMailInputs.values()],
              resumeCheckpoint: resumeInput && run?.answer?.toolCallId,
            }
          : undefined,
      );
      throw failure;
    }
    return outcome;
  } finally {
    releaseResident?.();
    clearTimeout(turnTimeout);
    clearInterval(scheduleTimer);
    clearInterval(heartbeat);
    unsub?.();
    close();
    await pumping;
    await discardPreview();
    allSignals.removeEventListener("abort", onAbort);
    if (skillsDir) await rm(skillsDir, { recursive: true, force: true });
    await toolEndpoint?.close();
    await clockEndpoint?.close();
    await peer?.closed();
    await releaseSessionLease(db, lease);
  }
}

/** SessionStart hooks registered for a compaction; each carries one part of the run's facts. */
const COMPACT_CONTEXT_PARTS = 11;
const COMPACT_PART_CHARS = 9_500;

/** The run's facts cut into parts under the per-hook cap, at line ends where one falls near. */
export function contextParts(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest && parts.length < COMPACT_CONTEXT_PARTS) {
    const cut = rest.length <= COMPACT_PART_CHARS ? -1 : rest.lastIndexOf("\n", COMPACT_PART_CHARS);
    const at =
      rest.length <= COMPACT_PART_CHARS ? rest.length : cut > COMPACT_PART_CHARS / 2 ? cut + 1 : COMPACT_PART_CHARS;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest) parts.push(`(${rest.length} more characters of these facts were not re-added after the compaction.)`);
  return parts;
}
