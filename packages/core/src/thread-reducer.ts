import type { MessageBlock, ReplyPreview, RunStatus } from "@rakazo/contracts";
import { RUN_TRIGGERS } from "@rakazo/contracts";
import { isOpenAskBlock } from "./answerable-ask.js";
import {
  appendToolCallSegment,
  completeToolStep,
  isRunTerminalEvent,
  progressMessageId,
  reduceLiveMessageBlocks,
  runFailureError,
  subagentBlockFromPayload,
  toolCallStepFields,
} from "./events.js";
import { upsertMessageById } from "./message-pages.js";
import { replyMetadata } from "./message-replies.js";
import { isActive, isAutomationRunTrigger, isBackgroundRunTrigger } from "./run-state.js";
import { takeLiveMessage, updateCloudAgentMessages } from "./thread-message-updates.js";

/**
 * One reducer over the thread event log for every client. Web and mobile keep their
 * own snapshot types; both are structurally this shape, so they share the fold.
 */
export type LiveThreadRun = {
  id: string;
  botId?: string;
  status: string;
  updatedAt?: string;
  error?: string | null;
};

export type LiveThreadMessage = {
  id: string;
  threadId?: string;
  seq?: number;
  role: "user" | "bot" | "system";
  blocks: MessageBlock[];
  botId?: string;
  runId?: string;
  callId?: string;
  forwardedFromKruit?: true;
  replyToMessageId?: string;
  replyQuote?: string;
  replyPreview?: ReplyPreview | null;
  createdAt?: string;
  /** Harness-authored turn (e.g. an auto-continue prompt): never shown as conversation. */
  internal?: boolean;
};

export type LiveThread = {
  threadId: string;
  cursor?: number;
  groupId?: string;
  messages: readonly LiveThreadMessage[];
  olderCursor: number | null;
  run: LiveThreadRun | null;
  activeRuns?: readonly LiveThreadRun[];
  members?: ReadonlyArray<{ botId: string; status?: string }>;
  computer?: { busyBotName: string | null } | null;
  /** Tool calls by execution id, so a start and its completion close as a pair in any order. */
  toolExecutions?: { open: string[]; done: Record<string, Record<string, unknown>> };
  /** User messages a working reply has not read yet; they stay editable until it does. */
  queuedMessageIds?: readonly string[];
  /** Guessed next user message after a run's reply; shown only while that reply is the latest. */
  suggestion?: { runId: string; messageId?: string; text: string; card?: true };
};

export type LiveThreadEvent = {
  type: string;
  id?: string;
  threadId?: string;
  seq?: number;
  botId?: string;
  runId?: string | null;
  createdAt?: string;
  payload?: Record<string, unknown>;
};

const runTriggers = new Set<string>(RUN_TRIGGERS);

const SNAPSHOT_EVENT_TYPES = new Set([
  "thread.cleared",
  "thread.progress",
  "thread.suggestion",
  "thread.subagent",
  "thread.cloud_agent",
  "agent.tool.called",
  "agent.tool.completed",
  "thread.message.created",
  "thread.message.updated",
  "thread.message.deleted",
  "thread.message.reaction",
  "run.started",
  "run.steering.claimed",
  "run.requeued",
  "run.waiting_input",
  "computer.takeover.requested",
  "run.completed",
  "run.failed",
  "run.cancelled",
]);

/** Events that feed the thread snapshot reducer (the rest drive other panels). */
export function isThreadSnapshotEvent(event: { type: string }): boolean {
  return SNAPSHOT_EVENT_TYPES.has(event.type);
}

/**
 * Event types the reducer folds completely, or that never change what threads.get
 * returns. A run boundary after only these events needs no full snapshot read:
 * the event log already produced the same state. Anything else (routines, skills,
 * reactions, choices, stuck-work notes, unknown future types) falls back to a read.
 */
const SELF_CONTAINED_EVENT_TYPES = new Set([
  ...SNAPSHOT_EVENT_TYPES,
  "heartbeat",
  "usage.recorded",
  "run.checkpointed",
  "effect.recorded",
  "effect.reconciled",
  "memory.revised",
  "computer.status",
  "computer.command",
  "computer.takeover.granted",
  "computer.takeover.released",
  "bot.updated",
  "recruiting.changed",
  "recruiting.context.adopted",
  "recruiting.action.transitioned",
  "recruiting.read",
  "recruiting.candidates.saved",
  "recruiting.material.read",
  "recruiting.assessment.saved",
  "recruiting.question.asked",
  "recruiting.searches.planned",
]);
// The reducer does not fold reactions yet; a read keeps them correct.
SELF_CONTAINED_EVENT_TYPES.delete("thread.message.reaction");

export function eventNeedsSnapshotRead(event: { type: string }): boolean {
  return !SELF_CONTAINED_EVENT_TYPES.has(event.type);
}

/**
 * The suggestion to show, when the thread's newest message is still the reply it follows and no
 * reply is being written. Background work (a running search), its live progress and a card waiting
 * for the answer don't hide it.
 */
export function currentSuggestion(
  thread: Pick<LiveThread, "messages" | "suggestion">,
  activeRuns: ReadonlyArray<{ status: string; trigger?: string | null }> = [],
) {
  return currentReplyDraft(thread, activeRuns)?.text ?? null;
}

/** A question carries its own prediction. Option position is never a prediction. */
export function currentReplyDraft(
  thread: Pick<LiveThread, "messages" | "suggestion">,
  activeRuns: ReadonlyArray<{ status: string; trigger?: string | null }>,
  answerableId?: string | null,
) {
  const suggestion = thread.suggestion;
  if (!suggestion && !answerableId) return null;
  if (
    activeRuns.some(
      (run) =>
        isActive(run.status as RunStatus) &&
        // A card waiting on the person keeps its suggested answer.
        run.status !== "waiting_input" &&
        !isAutomationRunTrigger(run.trigger),
    )
  )
    return null;
  const last = latestDraftExchange(thread.messages);
  if (last?.role !== "bot" || !last.runId) return null;
  const asks = last.blocks.filter((block) => block.kind === "ask");
  const ask = asks[0];
  if (
    ask &&
    (asks.length !== 1 ||
      !isOpenAskBlock(ask) ||
      (answerableId !== undefined && last.id !== answerableId) ||
      ask.multiple ||
      ask.input === "secret" ||
      ask.requestedSchema ||
      ask.approvalEffectId ||
      ask.reviewedEmails ||
      ask.mailReply ||
      ask.standingSend ||
      ask.connection ||
      ask.answerTarget ||
      ask.candidateMailInboxId ||
      ask.actions?.some((action) => action.outcome))
  )
    return null;

  if (ask) {
    const text = ask.suggestedReply?.trim();
    if (
      text &&
      last.id === answerableId &&
      ask.actions?.length &&
      ask.actions.every((action) => action.id.startsWith("choice-"))
    ) {
      return { messageId: last.id, text };
    }
    // Legacy card events only identify a run. Do not guess between two questions.
    if (
      !suggestion?.card ||
      thread.messages.some(
        (other) =>
          other.id !== last.id &&
          other.runId === last.runId &&
          other.blocks.some((block) => block.kind === "ask"),
      )
    )
      return null;
  } else if (answerableId || suggestion?.card) return null;

  if (
    !suggestion ||
    suggestion.runId !== last.runId ||
    !suggestion.text.trim() ||
    (suggestion.messageId && suggestion.messageId !== last.id)
  )
    return null;
  return { messageId: last.id, text: suggestion.text };
}

type DraftMessage = {
  id: string;
  role: string;
  botId?: string | null;
  runId?: string | null;
  internal?: boolean;
  blocks?: unknown;
  piEntryId?: string | null;
};

/** finishRun may append a work summary without an SDK answer after the actual reply. */
export function isDraftWorkSummary(message: DraftMessage) {
  return message.role === "bot" && !!message.runId && !!message.botId && !message.piEntryId &&
    Array.isArray(message.blocks) && message.blocks.length > 0 &&
    message.blocks.every((block) => block?.kind === "steps" && Array.isArray(block.steps));
}

/** Only pass a trailing tool summary belonging to this exact bot and run. */
export function latestDraftExchange<T extends DraftMessage>(messages: readonly T[]): T | undefined {
  let summary: T | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.internal || message.id.startsWith("progress:") ||
      (message.role !== "user" && message.role !== "bot")) continue;
    if (summary && (message.runId !== summary.runId || message.botId !== summary.botId)) return;
    if (!isDraftWorkSummary(message)) return message;
    summary = message;
  }
}

/** Run ends and input pauses: the points where clients used to re-read the whole thread. */
export function isRunBoundaryEvent(event: { type: string }): boolean {
  return isRunTerminalEvent(event) || event.type === "run.waiting_input";
}

/** Transient events (seq 0) never move the durable cursor. */
function nextCursor(prev: LiveThread, event: LiveThreadEvent): number | undefined {
  const seq = event.seq;
  if (typeof seq !== "number" || seq <= 0) return prev.cursor;
  return Math.max(prev.cursor ?? -1, seq);
}

function runsOf(prev: LiveThread): readonly LiveThreadRun[] {
  return prev.activeRuns ?? (prev.run ? [prev.run] : []);
}

function updateMemberStatus<Members extends LiveThread["members"]>(
  members: Members,
  botId: string | undefined,
  status: string,
): Members {
  const member = members?.find((candidate) => candidate.botId === botId);
  if (!member || member.status === status) return members;
  return members?.map((candidate) =>
    candidate.botId === botId ? { ...candidate, status } : candidate,
  ) as Members;
}

/** A full Run record; clients with a narrower run type simply ignore the extra fields. */
function newRun(
  event: LiveThreadEvent,
  status: string,
  trigger: string,
  previous?: LiveThreadRun & Record<string, unknown>,
): LiveThreadRun {
  const createdAt = event.createdAt ?? new Date().toISOString();
  const runId = event.runId ?? previous?.id ?? event.id ?? "";
  return {
    id: runId,
    botId: event.botId,
    threadId: event.threadId,
    status,
    trigger,
    routineId: previous?.routineId ?? null,
    modelProvider: previous?.modelProvider ?? null,
    modelId: previous?.modelId ?? null,
    error: null,
    startedAt: previous?.startedAt ?? createdAt,
    completedAt: null,
    createdAt: previous?.createdAt ?? createdAt,
    updatedAt: createdAt,
  } as LiveThreadRun;
}

function liveMessage(
  event: LiveThreadEvent,
  id: string,
  blocks: MessageBlock[],
  extra: Partial<LiveThreadMessage> = {},
): LiveThreadMessage {
  return {
    id,
    threadId: event.threadId,
    seq: event.seq,
    role: "bot",
    blocks,
    botId: event.botId,
    runId: event.runId ?? undefined,
    createdAt: event.createdAt,
    ...extra,
  };
}

function replacedSubagent(message: LiveThreadMessage, agentIds: ReadonlySet<string>) {
  if (agentIds.size === 0) return false;
  return message.blocks.some((block) => block.kind === "subagent" && agentIds.has(block.agentId));
}

function toolExecutionId(payload: Record<string, unknown>): string | undefined {
  return typeof payload.executionId === "string" && payload.executionId
    ? payload.executionId
    : undefined;
}

/** Ends every pending call: used when completions carry no execution id. */
function closeAllToolCalls(message: LiveThreadMessage): LiveThreadMessage {
  if (!message.blocks.some((block) => block.kind === "progress" && block.activity === true))
    return message;
  let blocks: MessageBlock[] = [];
  for (const block of message.blocks) {
    if (block.kind === "progress" && block.activity === true) {
      for (const call of block.pendingToolCalls ??
        block.pendingToolNames?.map((name) => ({ name })) ??
        [])
        blocks = appendToolCallSegment(blocks, call.name, call);
    } else blocks.push(block);
  }
  return { ...message, blocks };
}

/** Ends one call; the activity marker stays while another call is still open. */
function closeToolExecution(
  message: LiveThreadMessage,
  executions: { open: string[]; done: Record<string, Record<string, unknown>> },
  executionId: string,
  name: string,
): {
  message: LiveThreadMessage;
  toolExecutions: { open: string[]; done: Record<string, Record<string, unknown>> };
} {
  const toolExecutions = {
    open: executions.open.filter((id) => id !== executionId),
    done: Object.fromEntries(Object.entries(executions.done).filter(([id]) => id !== executionId)),
  };
  if (!toolExecutions.open.length) return { message: closeAllToolCalls(message), toolExecutions };
  let blocks: MessageBlock[] = [];
  for (const block of message.blocks) {
    if (block.kind === "progress" && block.activity === true) {
      const pending = [...(block.pendingToolNames ?? [])];
      const calls = [...(block.pendingToolCalls ?? pending.map((name) => ({ name })))];
      const matchedCall = calls.findIndex(
        (call) => "executionId" in call && call.executionId === executionId,
      );
      const index = matchedCall >= 0 ? matchedCall : pending.indexOf(name);
      if (index >= 0) {
        pending.splice(index, 1);
        const [call] = calls.splice(index, 1);
        blocks = appendToolCallSegment(blocks, name, call);
      }
      const { pendingToolNames: _settled, pendingToolCalls: _calls, ...marker } = block;
      blocks.push(
        pending.length ? { ...marker, pendingToolNames: pending, pendingToolCalls: calls } : marker,
      );
    } else blocks.push(block);
  }
  return { message: { ...message, blocks }, toolExecutions };
}

export function reduceThreadEvent<S extends LiveThread>(prev: S, event: LiveThreadEvent): S {
  if (event.threadId !== undefined && event.threadId !== prev.threadId) return prev;
  const next = reduce(prev, event);
  return next as S;
}

function withoutQueued(prev: LiveThread, ids: readonly unknown[]): LiveThread {
  const queued = prev.queuedMessageIds;
  if (!queued?.some((id) => ids.includes(id))) return prev;
  return { ...prev, queuedMessageIds: queued.filter((id) => !ids.includes(id)) };
}

function reduce(prev: LiveThread, event: LiveThreadEvent): LiveThread {
  const payload = event.payload ?? {};
  const cursor = nextCursor(prev, event);
  if (event.type === "run.steering.claimed") {
    const ids = Array.isArray(payload.messageIds) ? payload.messageIds : [];
    return { ...withoutQueued(prev, ids), cursor };
  }
  if (event.type === "thread.message.deleted") {
    const id = payload.messageId;
    return {
      ...withoutQueued(prev, [id]),
      cursor,
      messages: prev.messages.filter((message) => message.id !== id),
    };
  }
  if (event.type === "run.requeued") {
    const status = payload.status;
    const run = runsOf(prev).find((candidate) => candidate.id === event.runId);
    if (
      event.threadId !== prev.threadId ||
      (event.seq ?? 0) <= (prev.cursor ?? -1) ||
      (status !== "queued" && status !== "waiting_takeover") ||
      !run ||
      run.botId !== event.botId ||
      !["queued", "leased", "running"].includes(run.status)
    )
      return prev;
    return {
      ...prev,
      cursor,
      members: updateMemberStatus(prev.members, event.botId, status),
      run: prev.run?.id === run.id ? { ...prev.run, status } : prev.run,
      activeRuns: prev.activeRuns?.map((candidate) =>
        candidate.id === run.id ? { ...candidate, status } : candidate,
      ),
      messages: prev.messages.filter((message) => message.id !== progressMessageId(event)),
    };
  }
  if (event.type === "thread.suggestion") {
    const text = typeof payload.text === "string" ? payload.text : "";
    if (event.threadId !== prev.threadId || !event.runId || !text) return prev;
    const messageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
    if (messageId) {
      const latest = latestDraftExchange(prev.messages);
      if (latest?.id !== messageId || latest.runId !== event.runId || latest.role !== "bot")
        return { ...prev, cursor };
    }
    return {
      ...prev,
      cursor,
      suggestion: {
        runId: event.runId,
        text,
        ...(messageId ? { messageId } : {}),
        ...(payload.card === true ? { card: true } : {}),
      },
    };
  }
  if (event.type === "thread.cleared") {
    return {
      ...prev,
      cursor,
      messages: [],
      olderCursor: null,
      run: null,
      activeRuns: [],
      queuedMessageIds: [],
    };
  }
  if (event.type === "run.started") {
    // A replayed start older than the snapshot must not revive a run that already ended.
    if (typeof event.seq === "number" && event.seq > 0 && event.seq < (prev.cursor ?? -1))
      return prev;
    const trigger = typeof payload.trigger === "string" ? payload.trigger : undefined;
    // Background runs (ticket work) stay invisible in the transcript; the server
    // already filters their events and snapshots, this guards a late arrival.
    if (isBackgroundRunTrigger(trigger)) return { ...prev, cursor };
    if (!event.runId) {
      const members = updateMemberStatus(prev.members, event.botId, "running");
      return members === prev.members && cursor === prev.cursor
        ? prev
        : { ...prev, cursor, members };
    }
    const previousRun = (prev.activeRuns?.find((candidate) => candidate.id === event.runId) ??
      (prev.run?.id === event.runId ? prev.run : undefined)) as
      | (LiveThreadRun & Record<string, unknown>)
      | undefined;
    const run = newRun(
      event,
      "running",
      trigger && runTriggers.has(trigger)
        ? trigger
        : typeof previousRun?.trigger === "string"
          ? previousRun.trigger
          : "user",
      previousRun,
    );
    if (typeof payload.routineId === "string")
      (run as Record<string, unknown>).routineId = payload.routineId;
    const without = runsOf(prev).filter((candidate) => candidate.id !== run.id);
    // A person's new turn can run beside background work in bot and group conversations.
    const activeRuns = [...without, run];
    return {
      ...withoutQueued(prev, [payload.sourceMessageId]),
      cursor,
      members: updateMemberStatus(prev.members, event.botId, "running"),
      // A group failure lives only in run; keep it until dismiss so a late member start
      // cannot wipe the banner (activeRuns still tracks the new work).
      run: prev.groupId && prev.run?.status === "failed" && prev.run.id !== run.id ? prev.run : run,
      activeRuns,
    };
  }
  if (event.type === "run.waiting_input" || event.type === "computer.takeover.requested") {
    const status = event.type === "run.waiting_input" ? "waiting_input" : "waiting_takeover";
    const updatedAt = typeof payload.updatedAt === "string" ? payload.updatedAt : undefined;
    const runId = event.runId;
    const knownInRun = Boolean(runId && prev.run?.id === runId);
    const knownInActive = Boolean(
      runId && prev.activeRuns?.some((candidate) => candidate.id === runId),
    );
    // Peer bot_message runs are omitted from snapshots while busy; the first wait
    // event is how an open thread learns they need ask/takeover UI.
    const needsInsert = Boolean(runId) && !knownInRun && !knownInActive;
    const runChanged = Boolean(
      knownInRun &&
        prev.run &&
        (prev.run.status !== status || (updatedAt && prev.run.updatedAt !== updatedAt)),
    );
    const activeRunChanged = Boolean(
      knownInActive &&
        prev.activeRuns?.some(
          (candidate) =>
            candidate.id === runId &&
            (candidate.status !== status || (updatedAt && candidate.updatedAt !== updatedAt)),
        ),
    );
    const members = updateMemberStatus(prev.members, event.botId, status);
    // Waiting pauses delete progress server-side; drop the live bubble so a missed
    // message.created cannot leave "working…" stuck next to the waiting UI.
    const liveId = progressMessageId(event);
    const messages = prev.messages.some((message) => message.id === liveId)
      ? prev.messages.filter((message) => message.id !== liveId)
      : prev.messages;
    // The bot asked for the computer, so it no longer holds it.
    const computer =
      status === "waiting_takeover" && prev.computer?.busyBotName
        ? { ...prev.computer, busyBotName: null }
        : prev.computer;
    if (
      !runChanged &&
      !activeRunChanged &&
      !needsInsert &&
      members === prev.members &&
      messages === prev.messages &&
      computer === prev.computer
    ) {
      return prev;
    }
    if (needsInsert && runId) {
      const waitingRun = { ...newRun(event, status, "bot_message"), updatedAt };
      const activeRuns = [
        ...runsOf(prev).filter((candidate) => candidate.id !== runId),
        waitingRun,
      ];
      const promoteWaiting =
        !prev.run ||
        (prev.run.status !== "waiting_input" && prev.run.status !== "waiting_takeover");
      return {
        ...prev,
        cursor,
        members,
        messages,
        computer,
        run: promoteWaiting ? waitingRun : prev.run,
        activeRuns,
      };
    }
    return {
      ...prev,
      cursor,
      members,
      messages,
      computer,
      run: runChanged && prev.run ? { ...prev.run, status, updatedAt } : prev.run,
      activeRuns: activeRunChanged
        ? prev.activeRuns?.map((candidate) =>
            candidate.id === runId ? { ...candidate, status, updatedAt } : candidate,
          )
        : prev.activeRuns,
    };
  }
  if (isRunTerminalEvent(event)) {
    const activeRuns = prev.activeRuns?.filter((candidate) => candidate.id !== event.runId);
    const nextMemberRun = activeRuns?.find((candidate) => candidate.botId === event.botId);
    const failure = runFailureError({ type: event.type, payload });
    const primaryEnded = prev.run?.id === event.runId ? prev.run : null;
    // In a group the failing run may be a member run rather than the displayed one, so look
    // it up in activeRuns as well or its error would be dropped with it.
    const endedRun =
      primaryEnded ?? prev.activeRuns?.find((candidate) => candidate.id === event.runId) ?? null;
    // The server closes the cards the ended run still showed open and sends them with the end.
    const closedCards = new Map(
      (Array.isArray(payload.closedCards) ? payload.closedCards : []).flatMap((card) =>
        card && typeof card.messageId === "string" && Array.isArray(card.blocks)
          ? [[card.messageId, card.blocks as MessageBlock[]] as const]
          : [],
      ),
    );
    return {
      ...prev,
      cursor,
      messages: prev.messages.flatMap((message) => {
        const closed = closedCards.get(message.id);
        if (closed) return [{ ...message, blocks: closed }];
        if (message.id !== progressMessageId(event)) return [message];
        const marker = message.blocks.at(-1);
        let blocks = closeAllToolCalls(message).blocks.filter((block) => block.kind === "steps");
        if (marker?.kind === "progress" && marker.activity && !marker.phase) {
          const names = marker.pendingToolNames?.length
            ? marker.pendingToolNames
            : marker.text === "" && blocks.at(-1)?.kind === "steps"
              ? [blocks.at(-1)!.steps.at(-1)?.label ?? ""]
              : [];
          for (const name of names)
            blocks = completeToolStep(blocks, { name, outcome: "paused" }).filter(
              (block) => block.kind === "steps",
            );
        }
        return blocks.length
          ? [
              {
                ...message,
                id: `work:${event.runId ?? event.id}`,
                blocks,
                createdAt: event.createdAt ?? message.createdAt,
              },
            ]
          : [];
      }),
      members: updateMemberStatus(prev.members, event.botId, nextMemberRun?.status ?? "idle"),
      // Execution ids only pair calls within live runs.
      toolExecutions: activeRuns?.length ? prev.toolExecutions : undefined,
      // A failed run stays in run (activeRuns already excludes it) so the transcript can say
      // why it stopped, matching what threads.get returns on the next load.
      run:
        endedRun && failure
          ? { ...endedRun, status: "failed", error: failure }
          : primaryEnded
            ? (activeRuns?.[0] ?? null)
            : prev.run,
      activeRuns,
    };
  }
  if (event.type === "thread.progress" || event.type === "agent.tool.called") {
    // Push frames can follow a terminal event in the same batch at its durable cursor.
    if (
      event.type === "thread.progress" &&
      payload.streaming === true &&
      (event.seq ?? 0) <= (prev.cursor ?? -1) &&
      !runsOf(prev).some((run) => run.id === event.runId && run.status === "running")
    )
      return prev;
    const liveId = progressMessageId(event);
    const { previous, remaining } = takeLiveMessage(prev.messages, liveId);
    const name = String(payload.name ?? "");
    const blocks = reduceLiveMessageBlocks(
      previous?.blocks ?? [],
      event.type === "thread.progress"
        ? { type: "progress", payload }
        : {
            type: "tool",
            name,
            startedAt: typeof payload.startedAt === "string" ? payload.startedAt : event.createdAt,
            executionId: toolExecutionId(payload),
            ...toolCallStepFields(payload),
          },
    );
    if (!blocks.length) return { ...prev, cursor, messages: remaining };
    // The hidden marker keeps a current call distinct from historical developer steps.
    if (event.type === "agent.tool.called" && blocks.at(-1)?.kind === "steps")
      blocks.push({ kind: "progress", activity: true, text: "" });
    const message = liveMessage(event, liveId, blocks);
    const executionId = toolExecutionId(payload);
    if (event.type !== "agent.tool.called" || !executionId)
      return { ...prev, cursor, messages: [...remaining, message] };
    const open = [...(prev.toolExecutions?.open ?? []), executionId];
    const done = prev.toolExecutions?.done ?? {};
    // Its completion was stored first, so the call is already over.
    const completion = Object.hasOwn(done, executionId) ? done[executionId] : undefined;
    const closed = completion
      ? closeToolExecution(message, { open, done }, executionId, name)
      : { message, toolExecutions: { open, done } };
    if (completion)
      closed.message = {
        ...closed.message,
        blocks: completeToolStep(closed.message.blocks, completion),
      };
    return {
      ...prev,
      cursor,
      messages: [...remaining, closed.message],
      toolExecutions: closed.toolExecutions,
    };
  }
  if (event.type === "agent.tool.completed") {
    const liveId = progressMessageId(event);
    const executionId = toolExecutionId(payload);
    if (executionId && !prev.toolExecutions?.open.includes(executionId)) {
      const open = prev.toolExecutions?.open ?? [];
      const found = (payload.lookup as { found?: unknown } | undefined)?.found;
      const done = {
        ...prev.toolExecutions?.done,
        [executionId]: {
          name: typeof payload.name === "string" ? payload.name : "",
          outcome: ["succeeded", "error", "paused"].includes(String(payload.outcome))
            ? payload.outcome
            : undefined,
          lookup: Number.isSafeInteger(found) && Number(found) >= 0 ? { found } : undefined,
          durationMs: payload.durationMs,
          executionId,
        },
      };
      return { ...prev, cursor, toolExecutions: { open, done } };
    }
    let toolExecutions = prev.toolExecutions;
    const messages = prev.messages.map((message) => {
      if (message.id !== liveId) return message;
      if (!executionId || !prev.toolExecutions) {
        const closed = closeAllToolCalls(message);
        return { ...closed, blocks: completeToolStep(closed.blocks, payload) };
      }
      const closed = closeToolExecution(
        message,
        prev.toolExecutions,
        executionId,
        String(payload.name ?? ""),
      );
      toolExecutions = closed.toolExecutions;
      return { ...closed.message, blocks: completeToolStep(closed.message.blocks, payload) };
    });
    return { ...prev, cursor, messages, toolExecutions };
  }
  if (event.type === "thread.subagent") {
    const block = subagentBlockFromPayload(payload);
    const next = liveMessage(event, `subagent:${block.agentId}`, [block]);
    const without: LiveThreadMessage[] = [];
    const kept: LiveThreadMessage[] = [];
    for (const message of prev.messages) {
      if (message.id === next.id) continue;
      if (message.id.startsWith("progress:")) {
        if (message.runId) kept.push(message);
      } else {
        without.push(message);
      }
    }
    return { ...prev, cursor, messages: [...without, next, ...kept] };
  }
  if (event.type === "thread.cloud_agent") {
    return { ...prev, cursor, messages: updateCloudAgentMessages(prev.messages, payload) };
  }
  if (event.type === "thread.message.created" || event.type === "thread.message.updated") {
    const blocks = (payload.blocks as MessageBlock[] | undefined) ?? [];
    const base =
      event.type === "thread.message.created" && payload.role === "user"
        ? settlePendingUserMessage(prev, payload.clientNonce)
        : prev;
    const id = String(payload.messageId ?? event.id ?? `msg:${event.seq ?? 0}`);
    const known = base.messages.find((message) => message.id === id);
    const next = liveMessage(event, id, blocks, {
      role: (payload.role as LiveThreadMessage["role"] | undefined) ?? "bot",
      botId: event.botId ?? (typeof payload.botId === "string" ? payload.botId : undefined),
      // An update can leave the call id out (the end_call marker does), so keep the one
      // the message already carries instead of dropping it out of its call.
      callId: typeof payload.callId === "string" ? payload.callId : known?.callId,
      ...(payload.forwardedFromKruit === true || known?.forwardedFromKruit ? { forwardedFromKruit: true } : {}),
      ...replyMetadata(payload, known),
      createdAt: known?.createdAt ?? event.createdAt,
      ...(payload.internal === true || known?.internal ? { internal: true } : {}),
    });
    const replacedSubagentIds = new Set(
      blocks.filter((block) => block.kind === "subagent").map((block) => block.agentId),
    );
    // A steer belongs to the running turn but does not replace its streamed answer.
    const remaining = next.role === "user"
      ? base.messages
      : takeLiveMessage(base.messages, progressMessageId(event)).remaining;
    const without = remaining.filter((message) => !replacedSubagent(message, replacedSubagentIds));
    const queued = base.queuedMessageIds ?? [];
    // A replay older than the snapshot must not requeue a message the run already read.
    const queues =
      event.type === "thread.message.created" &&
      payload.queued === true &&
      (event.seq ?? 0) > (prev.cursor ?? -1) &&
      !queued.includes(id);
    return {
      ...base,
      cursor,
      messages: upsertMessageById(without, next),
      ...(queues ? { queuedMessageIds: [...queued, id] } : {}),
    };
  }
  return prev;
}

/**
 * Local echo of a message the user just sent, shown before the server confirms it.
 * Ids use the client nonce so a failed send can take exactly that bubble back.
 */
export const PENDING_MESSAGE_PREFIX = "pending:";

export function pendingUserMessageId(clientNonce: string): string {
  return `${PENDING_MESSAGE_PREFIX}${clientNonce}`;
}

export function isPendingUserMessage(message: { id: string }): boolean {
  return message.id.startsWith(PENDING_MESSAGE_PREFIX);
}

export function addPendingUserMessage<S extends LiveThread>(
  thread: S,
  input: {
    clientNonce: string;
    text: string;
    files?: Array<{ id: string; name: string; mimeType: string; size: number }>;
    createdAt: string;
    replyToMessageId?: string;
    replyQuote?: string;
  },
): S {
  const id = pendingUserMessageId(input.clientNonce);
  if ((!input.text.trim() && !input.files?.length) || thread.messages.some((message) => message.id === id)) return thread;
  const message: LiveThreadMessage = {
    id,
    threadId: thread.threadId,
    // Sorts with the newest durable message until the server assigns the real seq.
    seq: thread.messages.at(-1)?.seq ?? 0,
    role: "user",
    blocks: [
      ...(input.text.trim() ? [{ kind: "text" as const, text: input.text }] : []),
      ...(input.files ?? []).map(file => ({
        kind: "file" as const, artifactId: file.id, name: file.name, mimeType: file.mimeType, size: file.size,
      })),
    ],
    createdAt: input.createdAt,
    ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
    ...(input.replyQuote ? { replyQuote: input.replyQuote } : {}),
  };
  return { ...thread, messages: [...thread.messages, message] };
}

export function removePendingUserMessage<S extends LiveThread>(thread: S, clientNonce: string): S {
  const id = pendingUserMessageId(clientNonce);
  if (!thread.messages.some((message) => message.id === id)) return thread;
  return { ...thread, messages: thread.messages.filter((message) => message.id !== id) };
}

export function hasPendingUserMessage(thread: Pick<LiveThread, "messages"> | null): boolean {
  return Boolean(thread?.messages.some(isPendingUserMessage));
}

/** The durable user message replaces the echo the same send made, matched by its nonce. */
function settlePendingUserMessage(thread: LiveThread, clientNonce: unknown): LiveThread {
  return typeof clientNonce === "string" ? removePendingUserMessage(thread, clientNonce) : thread;
}
