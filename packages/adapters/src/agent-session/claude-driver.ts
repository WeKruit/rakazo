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
  type SDKUserMessage,
  type HookInput,
  type StopHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type RecruitingCandidateSubsetResult,
  RecruitingCandidateSubsetResultSchema,
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  RUN_COST_LIMIT_USD,
  RUN_STALL_MS,
  RUN_WALL_CLOCK_LIMIT_MS,
  type RunBudgetLimit,
  redactSecrets,
  type ReplyLanguage,
} from "@rakazo/core";
import {
  acquireSessionLease,
  type ConversationSessionKey,
  markSessionInputDelivered,
  type Prisma,
  pendingSessionInputs,
  answerHeldOpenQuestions,
  heldOpenQuestions,
  recordTypedCardAnswers,
  releaseSessionLease,
  renewSessionLease,
  sessionTopic,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { recruiterScreenLanguage } from "../recruiter-language.js";
import { roleMailDispositionProgress } from "../candidate-mail-disposition.js";
import { postPeopleBeyondTarget } from "../recruiting/candidates/post-beyond-target.js";
import { recheckShownPeople } from "../recruiting/candidates/recheck-shown.js";
import { openRequestAtStop } from "../recruiting/search/open-request-at-stop.js";
import { closeUnusedCardConfirmations, offerCardConfirmation } from "../send-confirmation.js";
import { readRoleReplyApprovalEvidence } from "./role-mail-evidence.js";
import { isExactNoResponse } from "../silent-reply.js";
import { ROUTINE_SILENT_REPLY } from "./system-prompt.js";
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
  type PeerReturn,
  peerSends,
  reservePeerReturn,
} from "./claude-peer-return.js";
import { earlierRoleMaterial, openingQuestionBrief, typedRoleQuestion } from "./claude-role-opening.js";
import { openClaudePeer, selectRecruiterSource } from "./claude-peers.js";
import { writeClaudeSkills } from "./claude-skills.js";
import { type DraftTarget, nativeDraftGrant, publishNativeDraft } from "./recruiter-reply.js";
import { settledSpecialistResults } from "./claude-specialist-results.js";
import {
  type ClaudeCardAnswer,
  type ClaudeToolRun,
  claudeRecruitingSpecialists,
  createClaudeToolServer,
  listenClaudeTools,
} from "./claude-tool-server.js";
import {
  CHOICE_IN_TEXT_QUESTION,
  CHOICE_IN_TEXT_THRESHOLD,
  REPLY_CHOICE_SCHEMA,
  choiceInTextFact,
  replyAnswered,
  replySuperseded,
  replyChoices,
  replyMessage,
} from "./claude-reply-choice.js";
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
import {
  loadSessionConfig,
  RECRUITING_CLAUDE_MODEL,
  recruitingClaudeEffort,
} from "./session-load.js";
import { verifyStageLease } from "./stage-model-gateway.js";
import { isUniqueViolation } from "./tools/builtin/define.js";

import { RoleHandoffs } from "./claude-role-handoff.js";
import { ROLE_CONTEXT_KEY } from "./role-context.js";
import { ownSearchRunning } from "../work-estimate.js";
import { admitResidentSession, makeRoomForSessions } from "./resident-sessions.js";

const STATE = "claude-agent-sdk";
type Source = {
  materialMessageId?: string;
  messageId: string;
  originalRequestId?: string | null;
  words?: string;
};
type Input = SessionInputRow & {
  payload: {
    runId?: string;
    text?: string;
    originalRequestId?: string;
    internal?: boolean;
    forwarded?: true;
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
): SDKUserMessage {
  return {
    type: "user",
    uuid: input.id as UUID,
    session_id: nativeSessionId,
    parent_tool_use_id: null,
    ...(input.trigger === "user" && input.messageId && !input.payload.internal
      ? { origin: { kind: "human" as const } }
      : {}),
    message: {
      role: "user",
      content: [
        ...context,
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
      ],
    },
  };
}
type Run = {
  id: string;
  mailInputId?: string;
  continuedAfterCancellation?: boolean;
  stopKind?: RunBudgetLimit | "model_blocked";
  apiFailure?: string;
  input?: Input;
  source?: Source;
  recruiterSources?: Map<string, Source>;
  handoffs?: RoleHandoffs;
  candidateSubsets?: Map<string, RecruitingCandidateSubsetResult>;
  answer?: ClaudeCardAnswer;
};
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

/**
 * Claude Code's `language` setting, which Claude Code passes to the model verbatim: the
 * recruiter's screen language, and a language they explicitly ask for wins (user decision
 * 2026-12-17).
 */
function responseLanguage(screen: ReplyLanguage | undefined): string | undefined {
  const named = screen === "zh" ? "Simplified Chinese" : screen === "en" ? "English" : undefined;
  return named && `${named}, unless the recruiter explicitly asks you to answer in another language`;
}

function modelEnvironment(peer: Peer) {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: peer.configDir,
    CLAUDE_CONFIG_DIR: peer.configDir,
    XDG_RUNTIME_DIR: peer.runtimeDir,
    ANTHROPIC_API_KEY: peer.stageGateway?.token ?? process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_DEFAULT_SONNET_MODEL: RECRUITING_CLAUDE_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: RECRUITING_CLAUDE_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: RECRUITING_CLAUDE_MODEL,
    CLAUDE_CODE_SUBAGENT_MODEL: RECRUITING_CLAUDE_MODEL,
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
  // The text written after the turn's last tool call: the reply a structured turn already wrote.
  let closingText: { uuid: string; text: string } | undefined;
  // The turn's latest structured reply, whether it asked on a card itself, the live-shown texts,
  // and whether the Stop hook sent a choice left in the reply's words back to the agent.
  let replyOutput: unknown;
  let askedThisTurn = false;
  const shownLive = new Set<string>();
  // A tool ran in this turn: later text is the agent's working notes (user decision 2026-12-18).
  let workedThisTurn = false;
  // Live words wait for the next block of their model response: words that response ends with a
  // StructuredOutput call are that reply's own text, and the reply posts its message instead
  // (stage 12-17: a response wrote "StructuredOutput" as text before the call).
  let heldLive: { runId: string; uuid: string; text: string; responseId: string } | undefined;
  const showHeldLive = async () => {
    const held = heldLive;
    heldLive = undefined;
    if (!held) return;
    await projection.postText(held.runId, held.text, held.uuid);
    shownLive.add(held.uuid);
  };
  let choiceSentBack: number | undefined;
  let withheld: { uuid: string; text: string }[] = [];
  // Answers a role already posted when its Stop hook continued the turn.
  const postedAtStop = new Set<string>();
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
  /** Claude Code's response-language setting: the recruiter's screen language (user decision 2026-12-11). */
  let language: string | undefined;
  let peer: Peer | undefined;
  let toolEndpoint: Awaited<ReturnType<typeof listenClaudeTools>> | undefined;
  let clockEndpoint: Awaited<ReturnType<typeof listenClaudeTools>> | undefined;
  let skillsDir: string | undefined;
  let lastActivity = Date.now();
  let releaseResident: (() => void) | undefined;
  let run: Run | undefined;
  /** Steps taken in each run on a recruiter's own message; -1 once something is visible. */
  let openingRun: Promise<void> | undefined;
  let admittingPeer: Promise<void> | undefined;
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
  const start = async (r: Run, configureEffort = true) => {
    pendingDraft = undefined;
    predictionController?.abort();
    r.id = await openableRunId(r.id);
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
      model: { provider: "anthropic", id: RECRUITING_CLAUDE_MODEL },
    });
    const screenRead = peer?.recruiting
      ? recruiterScreenLanguage(db, key).catch(() => undefined)
      : Promise.resolve(undefined);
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
    const screen = await screenRead;
    const nextLanguage = responseLanguage(screen);
    if (nextLanguage !== language) {
      if (client) await client.applyFlagSettings({ language: nextLanguage ?? null });
      language = nextLanguage;
    }
    return r;
  };
  const finish = async (
    error?: Error,
    settledReturn?: PeerReturn,
    settledInputs?: { receipts: Input[]; resumeCheckpoint?: string },
  ) => {
    if (!run) return;
    const { id, input, stopKind } = run;
    // A limit is terminal for this input. A replacement worker must not start the expired
    // request again. Inputs submitted later retain their own delivery records.
    await projection.finishRun(
      id,
      error && new Error(redactSecrets(error.message, secrets)),
      async (tx) => {
        if (stopKind) {
          await tx.run.update({ where: { id }, data: { stopKind } });
          if (input) await recordDelivery(tx, input, id);
        }
        // Persist observed SDK consumption with the terminal run, including failed material
        // checks and recovered cards: a crash after this commit must not repeat a paid turn.
        if (settledInputs) {
          for (const receipt of settledInputs.receipts) await recordDelivery(tx, receipt, id);
          if (settledInputs.resumeCheckpoint)
            await tx.sessionValue.deleteMany({
              where: {
                ...getKey("deferred"),
                session: { leaseFence: lease.fence, leaseOwner: lease.workerId },
                value: { path: ["id"], equals: settledInputs.resumeCheckpoint },
              },
            });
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
        "claude",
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
    peer = await openClaudePeer({
      ...key,
      prisma: db,
      nativeSessionId:
        typeof savedNativeSession === "string"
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
    if (!savedNativeSession) await setValue("nativeSessionId", peer.nativeSessionId);
    const savedCard = card as ClaudeCardCheckpoint | null;
    const deferred =
      hasTranscript || savedNativeSession ? await currentClaudeCard(db, key, savedCard) : savedCard;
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
    let turnEndFollowups: Promise<void> = Promise.resolve();
    const choiceLeftInText = async (): Promise<string | undefined> => {
      // Every turn that ends with a reply is checked, an incoming email's turn too (stage 12-16:
      // a booking from a candidate's reply ended with "say if you want one" and no card).
      if (replyOutput === undefined || replyChoices(replyOutput).length || askedThisTurn) return undefined;
      const reply = replyMessage(replyOutput);
      if (!reply?.trim() || isExactNoResponse(reply)) return undefined;
      const judge = await deps.load.judge?.resolve().catch(() => undefined);
      if (judge) await endpoint.stageGateway?.reserveReplyCheck?.(key.spaceId);
      // The questions already on cards the recruiter sees: a reply that points back to them leaves
      // no new choice (prod 12-19: "four questions are still open above" re-posted each as a card).
      const openCards = (await heldOpenQuestions(db, key.threadId).catch(() => [])).map(
        (question) => question.text,
      );
      const p = await judge
        ?.yes(CHOICE_IN_TEXT_QUESTION, { reply, openCards })
        .catch(() => undefined);
      getLogger().info("recruiting.reply_choice.checked", { runId: run?.id, p });
      if (p === undefined || p < CHOICE_IN_TEXT_THRESHOLD) return undefined;
      choiceSentBack = p;
      return choiceInTextFact(Boolean(closingText?.text === reply && shownLive.has(closingText.uuid)));
    };
    const beforeRoleStops = async (event: StopHookInput) => {
      await admittingPeer;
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
      if (owed && owed.runId === run?.id && !currentReturnReceipt(owed)) {
        for (const send of peerSends(owed).filter((send) => !send.receipt)) {
          const receipt = await originalReceipt(send.callId);
          if (receipt && owed) await confirmReturn(owed, send.callId, receipt);
        }
        if (owed && !currentReturnReceipt(owed))
          reasons.push("This turn came from Kruit. No SendMessage to kruit is recorded for it.");
      }
      // People found after the target are posted by the system, not the role (user card 12-10
      // 17:09), under this run while it is still open: one read and one save, so it stays before
      // the turn ends (round CD 12-12: run beside the run's settling, it posted none of 42).
      const listedAtStop = roleAgent
        ? await postPeopleBeyondTarget(
            { prisma: db, notify: (threadId, seq) => deps.projection.events.notify(threadId, seq) },
            key,
          )
        : 0;
      // Lists posted here land after the reply the role just wrote, whose counts came from earlier
      // reads (stage 12-19: "only 23 shown in chat" under 551 people just posted). The fact goes
      // back once as the Stop hook's reason, so the reply the recruiter sees is written after them.
      if (listedAtStop && !event.stop_hook_active)
        reasons.push(
          `After your reply was written, ${listedAtStop} people found beyond the request's target were posted in this chat as lists; request_state has the current counts.`,
        );
      // The paid follow-ups run beside the turn's end, not before it: the role's answer is
      // published when this hook returns (round BW 12-12: a card answer's reply, written at once,
      // waited 5.5 s here behind two re-check dispatches).
      if (roleAgent)
        // One at a time, in turn order, so two stops never dispatch the same work twice.
        turnEndFollowups = turnEndFollowups.then(async () => {
          // Shown people whose findings predate the current hard requirements are re-checked by
          // the system, not the role (user card 12-11 12:52), after any search the turn started.
          await recheckShownPeople(
            db,
            key,
            (candidateKeys) => tools.system("recruiting_candidates", { operation: "recheck", candidateKeys }),
            (candidateKeys) =>
              tools.system("recruiting_candidates", { operation: "recheck", candidateKeys, preferencesOnly: true }),
          );
        }).catch((error: unknown) =>
          getLogger().warn("recruiting.turn_end_followups_failed", { error: String(error) }),
        );
      // An open find-N request with nothing running keeps this turn going: its facts are the Stop
      // hook's block reason (agent-sdk/hooks), not a separate wake after the turn (P6).
      if (roleAgent && !event.stop_hook_active) {
        const open = await openRequestAtStop(db, key);
        if (open) {
          reasons.push(open);
          // The text the role stopped with is its answer to this turn; the continuation follows it
          // and may end with the silent reply (round DC 12-13: a draft and two questions erased).
          const answer = lastAnswer;
          if (answer && run && !activeMailInput() && !isExactNoResponse(answer.text) && !postedAtStop.has(answer.uuid)) {
            postedAtStop.add(answer.uuid);
            withheld = withheld.filter((frame) => frame.uuid !== answer.uuid);
            await projection.postText(run.id, answer.text, answer.uuid);
          }
        }
      }
      // A reply whose words leave the recruiter a choice while its choices are empty goes back to the
      // agent once, as the Stop hook's fact (agent-sdk/hooks); the judge reads the words (P9).
      if (endpoint.recruiting && !event.stop_hook_active && run) {
        const fact = await choiceLeftInText();
        if (fact) reasons.push(fact);
      }
      // The SDK gets one Stop continuation. Its settled result independently verifies receipts.
      if (event.stop_hook_active || !reasons.length) return {};
      return { decision: "block" as const, reason: reasons.join(" ") };
    };
    let recoveringReturn = false;
    /** Reads the current run's opening facts again from the records. */
    let readFactsAgain: ((afterCompaction?: boolean) => ReturnType<typeof config.runFacts>) | undefined;
    // After a compaction the facts come back in brief (state, decisions, the newest recruiter
    // messages, open cards; details one tool read away), as Claude Code re-adds only its memory
    // files and todos. Each SessionStart hook's additionalContext is capped at 10,000 characters
    // (code.claude.com/docs/en/hooks, hook output); a brief that still runs longer goes in parts.
    let compactRead: { at: number; parts: Promise<string[]> } | undefined;
    const factsAfterCompaction = () => {
      if (!compactRead || Date.now() - compactRead.at > 30_000)
        compactRead = {
          at: Date.now(),
          parts: (readFactsAgain?.(true) ?? Promise.resolve(undefined))
            .catch(() => undefined)
            .then((facts) =>
              contextParts(
                (facts === undefined ? [] : Array.isArray(facts) ? facts : [facts])
                  .flatMap((m) =>
                    m.role !== "user"
                      ? []
                      : typeof m.content === "string"
                        ? [m.content]
                        : m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])),
                  )
                  .join("\n\n"),
              ),
            ),
        };
      return compactRead.parts;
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
    // A receipt created in this worker is already being processed by the SDK. Only
    // redrive receipts left by a previous worker; never send the peer message a second time.
    const interruptedInbox = new Set(queued.filter((i) => i.payload.nativePeer).map((i) => i.id));
    // A crash after persisting a native deferral but before acknowledging the originating
    // input is recoverable: the durable card proves this exact input has already run.
    const parkedOriginal = deferred?.runId && queued.find((i) => i.id === deferred.runId);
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
    let outcomeInputId: string | undefined;
    async function submitCardOutcome(decision: Input, toolCallId: string, answer: ClaudeCardAnswer) {
      const resolution = withdrawn
        ? { unavailable: withdrawn.reason }
        : answer.effectId && answer.approved
          ? await runApprovedCall(
              { prisma: db, services: deps.runner.services, config, signal: allSignals },
              decision.id,
              decision,
              answer.effectId,
            )
          : { text: answer.text, result: answer.result, approved: answer.approved };
      queue.push(
        claudeUserInput(decision, endpoint.nativeSessionId, [
          {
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
          },
        ]),
      );
      humanDecisionSent = true;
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
              typed: true,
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
      if (answer.typed && !answer.effectId && answer.text) {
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
        endpoint.title === "kruit" && !withdrawn && recruiterSource && answer.typed &&
        !answer.effectId && deferred.runId && original === prefix + "ask_user"
          ? await typedRoleQuestion(db, key, recruiterSource.messageId, {
              runId: deferred.runId,
              toolCallId: deferred.id,
            })
          : undefined;
      const resumed = await start({
        mailInputId,
        id: first.id,
        input: first,
        source: resumedQuestion ? { ...recruiterSource!, ...resumedQuestion } : recruiterSource,
        answer,
      });
      if (owed && owed.runId === deferred.runId && !currentReturnReceipt(owed)) {
        await saveReturn({ ...owed, runId: resumed.id });
      }
      if (!withdrawn && answer.typed && deferred.effectId && first.messageId) {
        await offerCardConfirmation(db, key, {
          runId: resumed.id,
          messageId: first.messageId,
          effectIds: [deferred.effectId],
        });
      }
      if (deferred.interruptedBeforeDeferral)
        await submitCardOutcome(first, deferred.id, answer);
    }
    const effective = async (): Promise<ClaudeToolRun> => {
      // SDK hooks execute concurrently with user/peer stream consumption. A published
      // in-memory turn is not writable until its scoped run transaction commits.
      await admittingPeer;
      await openingRun;
      if (!run) throw new Error("A native tool call has no authenticated conversation turn.");
      const current = run;
      return {
        id: current.id,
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
        signal: allSignals,
        earlierMaterial: (currentId, earlierId) => earlierRoleMaterial(db, key, currentId, earlierId),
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
          const answer = current.answer;
          const text = answer.typed
            ? answer.text
            : JSON.stringify({
                source: "recruiter_card",
                approved: answer.approved === true,
                originalToolCallId: answer.toolCallId,
                ...(answer.approvedDraft ? { draft: answer.approvedDraft } : {}),
              });
          if (!text) return;
          humanDecisionSent = true;
          const written = new Promise<void>((resolve) =>
            inputWritten.set(current.input!.id, resolve),
          );
          queue.push({
            type: "user",
            uuid: current.input.id as UUID,
            session_id: endpoint.nativeSessionId,
            parent_tool_use_id: null,
            origin: { kind: "human" },
            // A typed reply reaches the model as the recruiter's own message, read in this turn
            // once the paused tool's result is in (streaming input, priority "next"); the tool
            // result states only that they replied in chat. A card press is the tool's result
            // itself, so its record does not start a query.
            ...(answer.typed ? {} : { shouldQuery: false }),
            client_composed: true,
            message: { role: "user", content: text },
          });
          wake?.();
          await written;
        },
        runApproved: async (effectId) => {
          if (!current.input || current.answer?.effectId !== effectId || !current.answer.approved)
            throw new Error("This approval does not address the original action.");
          return runApprovedCall(
            {
              prisma: db,
              services: deps.runner.services,
              config: { ...config, toolContext: config.toolContext },
              signal: allSignals,
            },
            current.id,
            current.input,
            effectId,
          );
        },
        started: (name, id, args) => {
          if (current.input?.payload.cancellationShownOnCard && id !== current.input.payload.toolCallId)
            current.continuedAfterCancellation = true;
          return projection.startTool(current.id, name, id, args);
        },
        ended: async (name, id, result, isError) => {
          await projection.endTool(current.id, name, id, result, isError);
          if (!roleAgent || isError || config.storedToolName(name) !== "recruiting_candidates") return;
          const subset = RecruitingCandidateSubsetResultSchema.safeParse(result.details);
          if (subset.success && endpoint.title === `role-${subset.data.roleId}`) {
            current.candidateSubsets ??= new Map();
            current.candidateSubsets.set(id, subset.data);
          }
        },
      };
    };
    // A native query can consume several recruiter messages in one model turn. The address
    // identifies the destination, while the authenticated message ID identifies its original.
    const handoffSource = (messageId?: string) =>
      selectRecruiterSource(run?.source, run?.recruiterSources, messageId);
    const tools = createClaudeToolServer(
      config,
      db,
      lease.fence,
      effective,
      endpoint,
      handoffSource,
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
    );
    toolEndpoint = await listenClaudeTools(tools.server);
    skillsDir = await mkdtemp(join(peer.cwd, "skills-"));
    const skillNames = await writeClaudeSkills(skillsDir, config.skills);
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
        if (!run) close();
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
              note: "A verified role result reached this conversation before the worker stopped. The work it reports is complete and recorded.",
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
          await endStoppedSessionRun(deps, key, stoppedId);
          if (owed?.runId === stoppedId) await saveReturn(null);
          if (deferred?.runId === stoppedId) await setValue("deferred", null);
          if (run?.id === stoppedId) await client?.interrupt();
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
      // A native peer can start a run while the pump is loading grants for a mail wake.
      // Mail starts its own turn, so its original can never attach to unrelated native work.
      if (roleAgent && roleMailInputId(i) && run && run.id !== i.id) return;
      // The run's opening and the input's context reads do not depend on each other: run them
      // together so the model starts after the slower of the two, not after both in turn.
      const human = inputMessage(i);
      const reads = Promise.all([
        getValue("seen").then((seen) => roomCatchup(prismaCatchupSource(db), key, {
          messageId: i.messageId,
          seen: typeof seen === "number" ? seen : null,
          skip,
        })),
        // Every run opens with the current facts read from the records (role, count, cards, the
        // recruiter's own words); a compaction inside the run reads them again (SessionStart hook).
        (readFactsAgain = (afterCompaction = false) =>
          config.runFacts(
            [human],
            allSignals,
            async (contextKey) => (await getValue(ROLE_CONTEXT_VALUE)) === contextKey,
            { ...i, messageId: i.messageId ?? null, ...(afterCompaction ? { afterCompaction } : {}) },
          ))(),
        instructions
          ? getValue(INSTRUCTIONS_VALUE).then((held) => held !== instructions?.hash)
          : false,
      ]);
      reads.catch(() => undefined);
      if (!run)
        await start({
          id: i.id,
          input: i,
          source: await source(i),
        });
      else if (i.messageId) {
        await deps.runner.operations?.steered(run.id, i.messageId);
      }
      const recruiterMessageId =
        endpoint.title === "kruit" && i.trigger === "user" && !i.payload.internal && i.messageId
          ? i.messageId
          : undefined;
      if (recruiterMessageId) {
        run!.recruiterSources ??= new Map();
        const sources = run!.recruiterSources;
        if (run!.source) sources.set(run!.source.messageId, run!.source);
        const admitted = run!.source?.messageId === i.messageId ? run!.source : await source(i);
        if (admitted) sources.set(admitted.messageId, admitted);
      }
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
        resolvedCard = await runApprovedCall(
          {
            prisma: db,
            services: deps.runner.services,
            config,
            signal: allSignals,
          },
          run!.id,
          i,
          i.payload.effectId,
        );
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
      submitted.set(i.id, i);
      queue.push(claudeUserInput(i, endpoint.nativeSessionId, context));
      if (roleContextKey) await setValue(ROLE_CONTEXT_VALUE, roleContextKey);
      if (delivered) await setValue(INSTRUCTIONS_VALUE, delivered.hash);
      seenWhenConsumed.set(i.id, caught.seenThrough);
      wake?.();
    };
    const pump = () => {
      if (recoveringReturn || settling || pumping || closing) return;
      pumping = (async () => {
        const rows = await pending();
        const skip = new Set(rows.flatMap((i) => (i.messageId ? [i.messageId] : [])));
        for (const row of rows) {
          if (closing || settling || allSignals.aborted) return;
          // Only a live recruiter message can steer the current turn. A queued follow-up
          // and an independent check-in keep their source and run until this turn settles.
          if (
            run &&
            run.id !== row.id &&
            row.kind !== "stop" &&
            (row.kind === "followUp" || row.trigger !== "user")
          )
            continue;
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
    const idle = () => !run && !submitted.size && Date.now() - lastActivity >= idleMs;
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
            recoveringReturn,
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
    const screen = endpoint.recruiting
      ? await recruiterScreenLanguage(db, key).catch(() => undefined)
      : undefined;
    // The session starts in the recruiter's language: a turn's own read (start) only updates it,
    // and the first turn of a new session would otherwise run without it.
    language ??= responseLanguage(screen);
    const instructionText = [
      config.systemPrompt,
      ...(endpoint.recruiting
        ? ["Search costs, model costs, fees, reservations and spending ceilings are private accounting. Never display their monetary amounts in recruiting messages, cards or progress. Describe any required credit decision without money figures. A new role owns its assignment: Kruit finishes with one short sentence naming the role and confirming transfer; the link is already displayed. Leave criteria, routing rationale, search plans, progress and all questions to the role chat; the role acknowledges a newly transferred assignment in its opening turn. Role questions, progress and calibration results belong in that chat."]
        : []),
      ...(screen
        ? [
            `Address the recruiter in their screen language (${screen === "zh" ? "Chinese" : "English"}) unless they explicitly ask for another, including when a background update resumes it. When a single-person action ends, report only its outcome for that correspondent. A summary across people needs a current request from the recruiter and a fresh role-wide read. Keep internal agent messages and routing out of user-facing replies. Preserve the language of quoted candidate mail.`,
          ]
        : []),
      ...(endpoint.recruiting
        ? [
            `When a message the recruiter typed starts the turn, in a role's conversation or in Kruit's main chat, what you write before your first tool call appears in their chat at once, exactly as written; text you write after a tool result stays in your working notes, which the recruiter does not see; your final answer is shown when you finish. On other turns only your final answer shows; a final answer that is exactly NO_RESPONSE posts nothing. On a run a scheduled routine started: ${ROUTINE_SILENT_REPLY} Write what the recruiter sees in their language and plain recruiting words, without naming tools, agents, records or your next internal step. When a request needs tools, open with one short sentence on what you understood and will do. Put everything the recruiter needs from the work (people found, a count reached, a step that failed and what you did instead) in the final answer. Do not repeat facts or questions the recruiter already has.`,
          ]
        : []),
      ...(endpoint.recruiting ? [
        "An explicit mailbox refresh requires a new Gmail read in this turn for the requested scope. The successful Gmail result's checkedAt timestamps that read. Message dates timestamp the original correspondence. Report the scopes actually checked and leave outstanding checks open.",
        ...(!roleAgent ? [
          "When opening a role, read both the position and hiring company from the recruiter's brief, including attachments and earlier material. Pass the hiring company as new_role.client even if it has no existing client entry or does not appear in the role title. Use null only when the employer is unknown or ambiguous. The returned client is the saved filing.",
        ] : []),
        roleAgent
          ? "Answer questions about this role from its own records and finish once the requested outcome is clear. Keep internal handoffs private. When the recruiter explicitly requests checks across roles from this role, complete this role’s part and use native SendMessage to kruit in this turn for the outstanding roles. Include the recruiter’s exact request, originating role and your checked result. The recruiter can stay in this conversation."
          : "When a role relays the recruiter’s request for a cross-role check, obtain each outstanding role’s result and use native SendMessage to return the combined findings to the originating role. Answer the status the recruiter asked about: role membership from recruiting_candidates directory, completed sends from read_send_receipts. For a requested saved breakdown of a role's slate, publish the reviewed members and remainder together in the role chat with recruiting_candidates operation subset and show:true.",
      ] : []),
      "Use convert_interview_time with the originally stated local date and IANA zone before reporting a different local or UTC date/time. Recruiting operations, questions and approvals are on the recruiting MCP server. When asked which emails were sent or withheld, use read_send_receipts for each exact recipient address. Use scope account when the recruiter requests coverage across roles and follow the returned authorized route with the original request. In Kruit it covers sends approved in this chat and in the account’s active roles. For a confirmed Gmail send, its receipt identifies the outgoing message and thread on provider.sourceId. To show a correspondent’s replies, read that thread, select the incoming original by its author and requested time, and call get_message with its messageId and show true. For a particular outgoing original, select that sent message instead. For exact wording request FULL_CONTENT and show the selected message. The product displays its original text when supplied and links to the source. Refer to that original and label your own interpretation as a summary. Use get_thread or show false for background reconciliation. Use the actual human decisions and provider outcomes to report revised, approved, and discarded drafts. An empty filtered page cannot establish that no card or decision exists. Before attributing a role criterion to the recruiter or questioning who requested it, check their original words in the reporting role conversation. Use the verified recruiter excerpts in its report, or use search_history with scope mine and read_history with the matching threadId and messageId. A condition missing from the main chat can have been requested in the role. If the source is unresolved, describe that uncertainty. Use the native Skill tool with the listed plugin-qualified name to open the current procedure for the task before composing a result. Native ListAgents and SendMessage address persistent peers. new_role delivers the selected recruiter message to the role it opens and returns the role address; when assignmentDispatched is false, send the assignment to that address with native SendMessage. For an existing chat or a different recruiter message, open_recruiting_chat delivers the selected recruiter message the same way. ToolSearch discovers deferred tools. Current peers:",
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
      await start({ id: interrupted.id, input: interrupted, source: await source(interrupted) });
      submitted.set(interrupted.id, interrupted);
    }
    const native = {
      prompt: inputs(config.requiresStageLease, endpoint),
      options: {
        cwd: peer.cwd,
        promptSuggestions: draftGrant !== null,
        env: {
          ...modelEnvironment(peer),
          ...(interrupted
            ? {
                CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
                CLAUDE_CODE_RESUME_REASON: "container_recreated",
                CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: String(RUN_WALL_CLOCK_LIMIT_MS),
              }
            : {}),
        },
        title: peer.title,
        model: RECRUITING_CLAUDE_MODEL,
        ...(effort ? { effort } : {}),
        ...(language ? { settings: { language } } : {}),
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
        // A recruiting turn ends with its structured reply: the choice it leaves for the recruiter.
        ...(endpoint.recruiting
          ? { outputFormat: { type: "json_schema" as const, schema: REPLY_CHOICE_SCHEMA } }
          : {}),
        allowedTools: [
          ...(endpoint.recruiting ? [clockToolName, "StructuredOutput"] : []),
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
          await admittingPeer;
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
        systemPrompt: instructions.text,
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
                if (e.hook_event_name !== "SessionStart" || !readFactsAgain) return {};
                const text = (await factsAfterCompaction())[part];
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
          PostToolUse: [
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
                      additionalContext: "Delivery to the newly opened role is confirmed. Its card and the original assignment are visible. The role handles the request and all follow-up in its own conversation.",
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
                  // The SDK evaluates matching hooks concurrently. Check the queued human
                  // message before a recruiting tool can publish a card or prepare an effect.
                  if (
                    !event.agent_id &&
                    event.session_id === endpoint.nativeSessionId &&
                    resumeInput?.kind === "message" &&
                    !humanDecisionConsumed &&
                    event.tool_use_id !== deferred?.id &&
                    event.prompt_id !== resumeInput.id
                  ) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason:
                          "The recruiter has written a new message. End this automatic continuation so the SDK can deliver that message before another action.",
                      },
                    };
                  }
                  if (!event.tool_name.startsWith("mcp__recruiting__")) return {};
                  if (parked && event.tool_use_id === deferred?.id) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "defer",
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
                  const current =
                    !event.agent_id &&
                    published &&
                    (await config.currentSkills()).find(
                      (skill) => skill.id === published.id && skill.name === published.name,
                    );
                  return current &&
                    current.revision === published.revision &&
                    current.content === published.content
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
                  await admittingPeer;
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
                    if (children.includes(target) && run?.id === intendedRun.id)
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
                    (await endpoint.prepareSend(target, allSignals));
                  const recorded =
                    online &&
                    roleAgent &&
                    target === "kruit" &&
                    (await originalReceipt(event.tool_use_id));
                  let roleBody = raw.message;
                  if (online && !recorded && roleAgent && target === "kruit") {
                    const subsets = intendedRun?.candidateSubsets;
                    if (subsets?.size)
                      roleBody = [
                        roleBody,
                        "Candidate subset results from this role and turn, in completion order, with the members and count returned for each criterion.",
                        JSON.stringify([...subsets.values()]),
                      ].join("\n\n");
                    roleBody = await endpoint.sourceFor(target, roleBody!, handoffSource());
                  }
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
                    !intendedRun || run?.id !== intendedRun.id
                      ? "The originating conversation turn is no longer active."
                      : recorded
                        ? "Kruit's delivery receipt is already recorded for this native tool call."
                        : reservation && "reason" in reservation
                          ? reservation.reason
                          : undefined;
                  const prepared = target && intendedRun?.handoffs?.source(target);
                  const original = prepared || handoffSource();
                  const sourceError =
                    endpoint.title === "kruit" &&
                    !original &&
                    (intendedRun?.recruiterSources?.size ?? 0) > 1
                      ? "Several recruiter messages are active. Use open_recruiting_chat with this address and the recruiterMessageId of the request you intend to forward."
                      : undefined;
                  const ok = online && !reason && !sourceError;
                  if (ok && reservation && !("reason" in reservation))
                    await saveReturn(reservation);
                  const text = ok && !roleAgent
                    ? await endpoint.sourceFor(target!, raw.message!, original)
                    : roleBody;
                  const delivered =
                    ok && !roleAgent && original
                      ? await endpoint.deliverRecruiterMessage(target!, text!, original)
                      : undefined;
                  if (delivered) {
                    intendedRun?.handoffs?.submitting(target!, event.tool_use_id);
                    intendedRun?.handoffs?.acknowledge(event.tool_use_id, delivered);
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason:
                          "Delivered in the role conversation as the recruiter's own message, with your note. The role acts on it there and answers the recruiter in that conversation; if it was waiting on the recruiter's answer to its question, this message is that answer. No native message was sent.",
                      },
                    };
                  }
                  if (ok && target) intendedRun?.handoffs?.submitting(target, event.tool_use_id);
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: ok ? "allow" : "deny",
                      ...(ok
                        ? {
                            updatedInput: { ...raw, to: target, message: text },
                          }
                        : {
                            permissionDecisionReason:
                              reason ??
                              sourceError ??
                              "This recipient is unavailable or outside your assigned conversations.",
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
      if (compacted) await setValue(ROLE_CONTEXT_VALUE, null);
      if (compacted && instructions) await setValue(INSTRUCTIONS_VALUE, instructions.hash);
      await setValue(TOOLS_VALUE, tools.catalogDigest);
    }
    client = query(native);
    const consume = (async () => {
      for await (const m of settledSpecialistResults(client!)) {
        lastActivity = Date.now();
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
        if (heldLive) {
          const sameResponse =
            m.type === "assistant" && !m.parent_tool_use_id && m.message.id === heldLive.responseId;
          if (
            sameResponse &&
            m.message.content.some((b) => b.type === "tool_use" && b.name === "StructuredOutput")
          ) {
            heldLive = undefined;
            closingText = undefined;
          } else if (!sameResponse || m.message.content.some((b) => b.type === "tool_use"))
            await showHeldLive();
        }
        // A compaction summarizes the role context away; the SessionStart hook above reads it
        // again, and the SDK records the current instructions as the system prompt again.
        if (m.type === "system" && m.subtype === "compact_boundary") {
          await setValue(ROLE_CONTEXT_VALUE, null);
          if (instructions) await setValue(INSTRUCTIONS_VALUE, instructions.hash);
          await setValue(TOOLS_VALUE, tools.catalogDigest);
        }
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
          const origin = m.origin;
          const deliveryId = m.uuid;
          admittingPeer = (async () => {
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
            if (sender === "kruit" && roleAgent && !source?.roleOwnsConversation) {
              const request = {
                sourceMessageId: source?.messageId,
                replyAddress: origin.from,
                request: origin.body,
              };
              if (!owed || owed.runId !== id || currentReturnReceipt(owed))
                await saveReturn({ runId: id, ...request });
              else if (owed.callId)
                // This request arrived after the model submitted its earlier answer.
                await saveReturn({ ...owed, following: request });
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
          })();
          await admittingPeer;
          admittingPeer = undefined;
        }
        if (m.type === "assistant" && !m.parent_tool_use_id && run) {
          run.apiFailure = m.error;
          if (activeMailInput()) {
            for (const uuid of m.user_message_uuids ??
              (m.user_message_uuid ? [m.user_message_uuid] : [])) {
              const input = uuid === resumeInput?.id ? resumeInput : submitted.get(uuid);
              if (input) observedMailInputs.set(uuid, input);
            }
          }
        }
        if (m.type === "assistant" && !m.parent_tool_use_id && !m.error && run) {
          for (const block of m.message.content) {
            if (block.type !== "tool_use") continue;
            if (block.name === "StructuredOutput") replyOutput = block.input;
            else if (block.name.endsWith("ask_user")) askedThisTurn = true;
          }
          if (resumeInput?.kind === "message" && humanDecisionSent && !humanDecisionConsumed) {
            humanDecisionConsumed =
              m.user_message_uuid === resumeInput.id ||
              Boolean(m.user_message_uuids?.includes(resumeInput.id));
            if (!humanDecisionConsumed) continue;
          }
          const text = m.message.content
            .flatMap((b) => (b.type === "text" ? [b.text] : []))
            .join("");
          const toolStep = m.message.content.some(
            (b) => b.type === "tool_use" && b.name !== "StructuredOutput",
          );
          if (toolStep) closingText = undefined;
          if (resumeInput?.kind === "cardAnswer" && run.answer?.approved && !humanDecisionSent)
            continue;
          if (text.trim()) {
            lastAnswer = { uuid: m.uuid, text };
            if (!toolStep) closingText = lastAnswer;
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
              !(input?.kind === "cardAnswer" && input.payload.effectId)
            ) {
              // The silent reply shows nothing here too, as at the turn's result (stage 12-13:
              // after a Stop-hook continuation the recruiter saw a message reading "NO_RESPONSE").
              if ([...submitted.values()].some((i) => i.payload.nativePeer))
                withheld.push(lastAnswer);
              else if (!isExactNoResponse(text)) {
                await showHeldLive();
                heldLive = { runId: run.id, uuid: m.uuid, text, responseId: m.message.id };
              }
            }
          }
          if (toolStep) workedThisTurn = true;
        }
        if (m.type !== "result") continue;
        const resultAt = lastActivity;
        await showHeldLive();
        if (!run) continue;
        // The SDK's validated structured output carries the final answer. Earlier prose may be
        // only an acknowledgement; substituting it drops deliverables returned in the message.
        // Reuse the earlier message identity only when its text is the same final answer.
        const structured = m.subtype === "success" ? replyMessage(m.structured_output) : undefined;
        if (structured !== undefined && m.subtype === "success") {
          if (closingText?.text === structured) lastAnswer = closingText;
          m.result = structured;
        }
        if (choiceSentBack !== undefined)
          getLogger().info("recruiting.reply_choice.sent_back", {
            runId: run.id,
            p: choiceSentBack,
            choiceAdded: m.subtype === "success" && replyChoices(m.structured_output).length > 0,
          });
        closingText = undefined;
        replyOutput = undefined;
        askedThisTurn = false;
        choiceSentBack = undefined;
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
          ...(m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : [])),
          // Claude Code's re-run of a turn a restart cut off answers the interrupted message even
          // when a message folded into it takes over the echo (big-AY pause play 12-11: the
          // folded stop was acknowledged, the interrupted notice was not, and the role waited).
          ...(m.resume_reason && interrupted && submitted.has(interrupted.id) ? [interrupted.id] : []),
        ];
        // An independent peer turn echoes its native envelope ID. A folded peer can instead
        // appear only in the assistant's persisted parent chain, inside an echoed human turn.
        const originId =
          m.origin?.kind === "peer" && "msg_id" in m.origin ? m.origin.msg_id : undefined;
        const incoming: Input[] = [];
        const pending: Input[] = [];
        for (const [uuid, i] of submitted) {
          const peer = i.payload.nativePeer;
          if (!peer) continue;
          if (consumed.includes(uuid) || peer.id === originId) incoming.push(i);
          else pending.push(i);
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
        // Some SDK restores finish without replaying the paused tool. Settle the
        // recruiter's exact approved effect and let the SDK consume its real outcome.
        if (!held && !error && deferred && resumeInput?.kind === "cardAnswer" &&
          run.answer?.approved && run.answer.effectId === deferred.effectId && !humanDecisionSent) {
          await submitCardOutcome(resumeInput, deferred.id, run.answer);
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
        const mailSettled =
          mailInputId && !held && !error && !awaitingBackground && !waitingForHumanEcho;
        const mailProgress = mailSettled ? await checkMailDisposition(mailInputId) : undefined;
        // A missing filing is a fact the Stop hook already gave the role; the answer still goes out.
        if (mailProgress?.error)
          getLogger().warn("recruiting.mail.disposition_missing", { runId: id, error: mailProgress.error.message });
        if (incoming.length && !held && !error && m.subtype === "success" && m.result.trim()) {
          // Bind the true final SDK answer before exposing it. A worker that dies after
          // publication can acknowledge this exact message without asking the model again.
          const answerId = lastAnswer?.text === m.result ? lastAnswer.uuid : m.uuid;
          await db.sessionInput.updateMany({
            where: {
              sessionId: key.sessionId,
              id: { in: incoming.map((i) => i.id) },
              deliveredAt: null,
            },
            data: { piEntryId: answerId, operationId: id },
          });
          await projection.postText(id, m.result, answerId);
        }
        if (!incoming.length && !held && !error) {
          const answeredSteer = consumed.some((uuid) => {
            const input = submitted.get(uuid);
            return (
              input?.kind === "message" &&
              input.trigger === "user" &&
              input.messageId &&
              !input.payload.internal &&
              input.id !== resumeInput?.id
            );
          });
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
          const publicAnswer = !cardOnlyCancellation && !silentReply && (resolvedMail ||
            (!mailInputId && (answeredCard || (endpoint.recruiting && !awaitingBackground))));
          if (publicAnswer && m.subtype === "success" && m.result.trim() &&
            !postedAtStop.has(lastAnswer?.text === m.result ? lastAnswer.uuid : m.uuid)) {
            const answerId = lastAnswer?.text === m.result ? lastAnswer.uuid : m.uuid;
            // An approved card's send result is the paused tool call's result; the agent reports
            // it in its own words (Agent SDK, "Handle approvals and user input").
            await projection.postText(id, m.result, answerId);
          } else if (silentReply) {
            // Rounds BF: without a reply the tool steps stood alone as an empty-looking message.
            projection.dropSteps(id);
          } else if (!mailInputId) {
            for (const frame of withheld) await projection.postText(id, frame.text, frame.uuid);
          }
        }
        // Each choice the reply states goes under it as a held-open question card (ask_user
        // keepWorking), the same card and answer path as a question the agent asks mid-turn;
        // several page as one stack (core stackQuestions).
        const choices =
          !held && !error && m.subtype === "success" ? replyChoices(m.structured_output) : [];
        for (const choice of choices)
          await tools.system("ask_user", { ...choice, keepWorking: true });
        // The open questions the agent says the person's message answered close with their words;
        // the agent reads the message and names the cards, code only records it.
        const answeredBy = [run.input, ...consumed.map((uuid) => submitted.get(uuid))]
          .filter(
            (input) => input?.kind === "message" && !!input.messageId && !input.payload.internal,
          )
          .at(-1)?.messageId;
        const answered =
          !held && !error && m.subtype === "success" ? replyAnswered(m.structured_output) : [];
        const superseded =
          !held && !error && m.subtype === "success" ? replySuperseded(m.structured_output) : [];
        if ((answered.length || superseded.length) && answeredBy) {
          const seq = await answerHeldOpenQuestions(db, key, {
            cardIds: answered,
            messageId: answeredBy,
            superseded,
          }).catch((error) => {
            getLogger().error("recruiting.held_open_answer", error, { runId: run?.id });
            return null;
          });
          if (seq !== null) await deps.projection.events.notify(key.threadId, seq);
        }
        // Only the visible result of one human exchange can own a suggestion.
        const prediction =
          draftGrant !== null &&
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
                entryId: lastAnswer?.text === m.result ? lastAnswer.uuid : m.uuid,
              }
            : undefined;
        withheld = [];
        lastAnswer = undefined;
        if (!held && !error && awaitingBackground) {
          // Native tasks wake this same live query. Their current result is an idle boundary.
          settling = false;
          continue;
        }
        if (!held && !error && owed?.runId === id && !currentReturnReceipt(owed))
          getLogger().warn("recruiting.peer_return.missing", { runId: id });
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
            cursor,
          });
        }
        // A native replay can finish before the following keyboard message runs. Both belong
        // to the same human decision; keep its product run open until the SDK consumes it.
        if (!held && !error && waitingForHumanEcho) {
          settling = false;
          continue;
        }
        const checkpointReceipt = mailInputId || outcomeInputId || deferred?.interruptedBeforeDeferral;
        if (!held && deferred && resumeInput && !checkpointReceipt)
          await setValue("deferred", null);
        const acknowledgements = consumed.flatMap((uuid) =>
          submitted.has(uuid) ? [submitted.get(uuid)!] : [],
        );
        if (resumeInput) acknowledgements.push(resumeInput);
        for (const i of [...incoming, ...observedMailInputs.values()])
          if (!acknowledgements.some((a) => a.id === i.id)) acknowledgements.push(i);
        // Older error/deferral frames omit the UUID. Match only an unambiguous active original.
        if (!acknowledgements.length && (held || error) && run.input && submitted.has(run.input.id))
          acknowledgements.push(run.input);
        const settledReturn =
          owed?.runId === id && currentReturnReceipt(owed) && !held ? owed : undefined;
        await finish(
          error,
          settledReturn,
          checkpointReceipt && !held
            ? {
                receipts: acknowledgements,
                resumeCheckpoint: resumeInput && deferred ? deferred.id : undefined,
              }
            : undefined,
        );
        recoveringReturn = false;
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
        if (next) await start({ id: next.id, input: next, source: await source(next) });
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
            observedMailInputs.size ? { receipts: [...observedMailInputs.values()] } : undefined,
          );
          if (settledReturn === owed) owed = null;
        } else {
          recoveringReturn = true;
          queue.push({
            type: "user",
            uuid: randomUUID(),
            session_id: endpoint.nativeSessionId,
            parent_tool_use_id: null,
            origin: { kind: "coordinator" },
            client_composed: true,
            message: {
              role: "user",
              content: [
                "Kruit's request to this role session has no returned result yet. Completed work and tool receipts from this session are in its history.",
                JSON.stringify({ originalPeerRequest: owed.request }),
              ].join("\n"),
            },
          });
          wake?.();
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
