import { AsyncResource } from "node:async_hooks";
import type {
  AgentHarness as AgentHarnessInstance,
  AgentLane,
  AgentMessage,
  Context,
  HarnessEvent,
  HarnessEventType,
  OpenOperation,
  Session,
  ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  AgentHarness,
  BACKGROUND_CONTEXT,
  HarnessClosed,
  HarnessFault,
  uuidv7,
} from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { SessionInputPayload } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { pausedApprovalEffectId } from "@rakazo/adapters/modules/approval-effect";
import type { RakazoToolContext } from "./harness-tools.js";
import type { SessionConfig, SessionModelPin } from "./session-config.js";

/** The one lane each agent has in each conversation. */
export const SESSION_LANE = "main";

export const SESSION_HOST_TIMING = {
  /** Renewal of the 30 s session lease. */
  renewMs: 10_000,
  /**
   * An idle lane with no pending input releases its lease, and with it the worker's job slot,
   * after this long. Short: a later message reopens the session from storage in a second or two.
   */
  idleEvictMs: 30_000,
  /**
   * Deploy drain: how long a live turn may take to finish before the lease is released; an
   * unfinished run resumes from storage on the next owner. Fits Modal's documented 30 s for exit
   * handlers with room to release, as Workloop's drain quiesces, then stops in-flight work and
   * keeps 5 s for the hand-off (PRD §1.11).
   */
  quiesceMs: 20_000,
};

export type SessionInputKind = "message" | "followUp" | "stop" | "cardAnswer";

/** One row of the durable input outbox, as the session's owner reads it. */
export interface SessionInputRow {
  id: string;
  seq: number;
  kind: SessionInputKind;
  messageId?: string | null;
  /** `{ text }` for message, followUp and cardAnswer; unused for stop. */
  payload: unknown;
  trigger: string;
  createdAt?: Date;
}

export interface SessionInputDelivery {
  piEntryId?: string;
  operationId?: string;
}

export interface SessionInputSource {
  /** Undelivered inputs in seq order. */
  pending(): Promise<SessionInputRow[]>;
  markDelivered(inputId: string, delivery: SessionInputDelivery): Promise<void>;
}

export interface SessionLeaseKeeper {
  /**
   * How the lease before this one ended. An unfinished run resumes only after a hand-back; after
   * an expiry (its owner crashed) it ends, so a run that crashes the machine does not crash every
   * next owner too (Workloop PRD §1.11).
   */
  previous: "handed_back" | "expired";
  /** False once another worker owns the session. */
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

export interface SessionEventContext {
  lane: AgentLane;
  /** The input whose delivery started this event's run, when this owner started it. */
  input?: SessionInputRow;
}

export interface SessionHostDeps {
  /** Acquires the session lease; null when a live owner holds it. */
  acquireLease(): Promise<SessionLeaseKeeper | null>;
  inputs: SessionInputSource;
  /** Realtime notify for new input on this session. */
  subscribe(onNotify: () => void): () => void;
  /** Opens the Pi session over fenced storage for the lease just acquired. */
  openSession(): Promise<Session>;
  buildConfig(): Promise<SessionConfig>;
  /**
   * The agent's configuration read again (instructions, tools, skills, guards), for a run that
   * starts on an idle lane; the held session otherwise keeps what it opened with.
   */
  reloadConfig?(): Promise<SessionConfig>;
  /**
   * Projection of harness events. Pi awaits it before the next event, so it must never await a
   * lane command (that command would wait behind this delivery).
   */
  onEvent?(event: HarnessEvent, context: SessionEventContext): void | Promise<void>;
  /** Stop named a run this lane is not running: its row outlived its operation. */
  endStaleRun?(runId: string): Promise<void>;
  /**
   * An unfinished run this owner restored from storage, before the lane continues it. Pi emits
   * no run_start for it (the run started under the previous owner), so its bookkeeping is set up here.
   */
  resumeRun?(runId: string): Promise<void>;
  /** Runs an allowed approval's tool for the answer's run, before the run starts. */
  runApproved?: RunApprovedCall;
  /** Records which run may confirm a send card answered by words (send-confirmation.ts). */
  offerConfirmation?: OfferConfirmation;
  /** Records a typed message as the answer of the cards it answered (`messageAnswersCards`). */
  answeredInChat?: AnsweredInChat;
  /** A routine's check command, before its prompt starts a run (`RoutineCheck`). */
  routineCheck?: RoutineCheck;
  /**
   * The thread messages the session has not seen, for a message input; `skip` holds the
   * messages that reach the session as inputs of their own (`roomCatchup`).
   */
  catchUp?(input: SessionInputRow, skip: ReadonlySet<string>): Promise<CatchUp | undefined>;
  /**
   * Stop named a run whose approved tool is still running before the run starts: its tools hear
   * the stop now, as a live operation's do through Pi's abort.
   */
  abortRun?(runId: string): void;
  timing?: Partial<typeof SESSION_HOST_TIMING>;
}

export type SessionHostOutcome = "released" | "not_owner" | "lease_lost";

/** A Pi user message that remembers which outbox input it came from. */
export type SessionInputMessage = UserMessage & {
  rakazoInputId: string;
  rakazoMessageId?: string;
  rakazoRoutine?: true;
  rakazoSkillSelection?: SessionInputPayload["skillSelection"];
};

const HARNESS_EVENT_TYPES: readonly HarnessEventType[] = [
  "run_start",
  "run_resume",
  "run_suspend",
  "operation_abort",
  "run_end",
  "fault",
  "handler_error",
  "turn_start",
  "turn_end",
  "retry_scheduled",
  "retry_start",
  "retry_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_start",
  "tool_update",
  "tool_end",
  "entry_added",
  "queue_update",
  "value_update",
  "config_update",
  "compaction_start",
  "compaction_end",
  "navigation_start",
  "navigation_end",
  "lane_created",
  "usage",
];

/**
 * What the model reads after a stop, as Claude Code writes an interrupt into the transcript: the
 * stopped answer is dropped from its context (pi-ai transform-messages), so without it the next
 * turn has no sign that the person stopped it. A fact only; what to do next is the instructions'.
 */
export const STOPPED_FACT = "[The person stopped your previous run here.]";

/** Recent branch entries searched for inputs already handed to Pi before a crash. */
const DELIVERED_SCAN_ENTRIES = 50;

function stopRunId(payload: unknown): string | undefined {
  if (payload && typeof payload === "object" && "runId" in payload) {
    const { runId } = payload as { runId: unknown };
    if (typeof runId === "string" && runId) return runId;
  }
  return undefined;
}

function inputText(payload: unknown): string {
  if (payload && typeof payload === "object" && "text" in payload) {
    const { text } = payload as { text: unknown };
    if (typeof text === "string") return text;
  }
  return "";
}

/**
 * Each input carries the moment it arrived, as Claude Code's environment context carries today's
 * date: the model has no clock (branch play 11-29, candidate-conversation: "Tuesday" became 11-30,
 * a Monday, after the move to Pi left the agent without the date).
 */
/** The person's words only; the date and every other code-written fact are the run's facts (run-facts.ts). */
export function inputMessage(input: SessionInputRow): SessionInputMessage {
  const skillSelection = (input.payload as SessionInputPayload | null)?.skillSelection;
  return {
    role: "user",
    content: [{ type: "text", text: inputText(input.payload) }],
    timestamp: Date.now(),
    rakazoInputId: input.id,
    ...(skillSelection ? { rakazoSkillSelection: skillSelection } : {}),
    ...(input.trigger === "routine" ? { rakazoRoutine: true as const } : {}),
    ...(input.messageId ? { rakazoMessageId: input.messageId } : {}),
  };
}

function inputIdOf(message: AgentMessage | undefined): string | undefined {
  const id = (message as { rakazoInputId?: unknown } | undefined)?.rakazoInputId;
  return typeof id === "string" ? id : undefined;
}

/** Input ids already in the lane's transcript tail or inbox. */
async function deliveredInputIds(lane: AgentLane, context: Context): Promise<Set<string>> {
  const ids = new Set<string>();
  const watch = await lane.watch(context);
  try {
    for (const item of watch.snapshot.queues) {
      const id = item.type === "message" ? inputIdOf(item.message) : undefined;
      if (id) ids.add(id);
    }
  } finally {
    watch.unsubscribe();
  }
  for (const entry of await lane.findEntries(
    { type: "message", limit: DELIVERED_SCAN_ENTRIES },
    context,
  )) {
    const id = entry.type === "message" ? inputIdOf(entry.message) : undefined;
    if (id) ids.add(id);
  }
  return ids;
}

type LaneEntry = Awaited<ReturnType<AgentLane["findEntries"]>>[number];
type ToolResult = Extract<AgentMessage, { role: "toolResult" }>;

/** A card answer's input payload (`CardAnswerResult` in the db package, plus the words). */
interface CardAnswerPayload {
  toolCallId?: string;
  result?: Record<string, unknown>;
  effectId?: string;
  approved?: boolean;
  text?: string;
  /** The hand-back of a takeover (computer-control.ts `enqueueTakeoverContinuation`). */
  takeover?: boolean;
  /** The run whose card this answers. */
  runId?: string;
}

/** What an allowed approval's own tool returned, run before its result is placed. */
export interface ApprovedCallOutcome {
  content: ToolResult["content"];
  isError: boolean;
}

/**
 * Runs an allowed approval's tool in the answer's run before that run starts, so its outcome can
 * be the card call's result (OpenAI Agents SDK `state.approve`: the tool runs on resume).
 */
export type RunApprovedCall = (
  operationId: string,
  input: SessionInputRow,
  effectId: string,
) => Promise<ApprovedCallOutcome>;

type PausedCall = LaneEntry & { type: "message"; message: ToolResult };

/** A call that ended its run to wait for the person. */
function isPausedCall(entry: LaneEntry): entry is PausedCall {
  return (
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    "terminate" in entry &&
    entry.terminate === true
  );
}

/** A card's paused call: its answer, or the person's typed words, is its result. */
function isCardPlaceholder(entry: LaneEntry): entry is PausedCall {
  return isPausedCall(entry) && entry.message.toolName !== "request_takeover";
}

/** A takeover's paused call: the hand-back is its result, never typed words. */
function isTakeoverPlaceholder(entry: LaneEntry): entry is PausedCall {
  return isPausedCall(entry) && entry.message.toolName === "request_takeover";
}

function approvalPlaceholder(message: ToolResult): boolean {
  const details = message.details as { approval?: unknown } | undefined;
  return details?.approval === "paused";
}

/**
 * Which run may confirm a send card whose paused call was answered by the recruiter's words, or
 * whose press reached the agent as words (the card id is a fact beside them).
 */
export type OfferConfirmation = (offer: {
  runId: string;
  /** Absent for a message steered into a live run: that run's own waiting cards. */
  effectIds?: string[];
  messageId?: string;
  press?: boolean;
}) => Promise<void>;

/** A press the paused call can no longer take: the recruiter's words, and which card it was. */
function pressMessage(input: SessionInputRow): SessionInputMessage {
  const payload = (input.payload ?? {}) as CardAnswerPayload;
  const message = inputMessage(input);
  if (typeof payload.effectId !== "string") return message;
  const [words, ...rest] = message.content as { type: "text"; text: string }[];
  return {
    ...message,
    content: [
      words!,
      {
        type: "text",
        text: JSON.stringify({ card: payload.effectId, approved: payload.approved === true }),
      },
      ...rest,
    ],
  };
}

/**
 * The tool results at the lane's tip, oldest first, and the assistant entry whose calls they
 * answer. A card ends its run, so its paused call's result is in this batch until the
 * conversation moves on.
 */
async function tipResults(lane: AgentLane, context: Context) {
  const recent = await lane.findEntries({ order: "newestFirst", limit: 64 }, context);
  const results: (LaneEntry & { type: "message"; message: ToolResult })[] = [];
  for (const entry of recent) {
    if (entry.type === "message" && entry.message.role === "toolResult") {
      results.unshift(entry as LaneEntry & { type: "message"; message: ToolResult });
      continue;
    }
    if (entry.type === "message" && entry.message.role === "assistant" && results.length)
      return { parentId: entry.id, results };
    return undefined;
  }
  return undefined;
}

function jsonResult(value: unknown): ToolResult["content"] {
  return [{ type: "text", text: JSON.stringify(value) }];
}

/**
 * A card answer as the result of the tool call that showed the card (Claude Code
 * AskUserQuestion and permission prompts; OpenAI Agents SDK approve/reject then resume): the
 * lane's tip moves back to that call's assistant message (Pi session tree), and the run starts
 * from the batch's results with the card's placeholder replaced. When the conversation already
 * moved past the card, the answer is the recruiter's words, as if typed.
 */
async function cardAnswerPrompt(
  lane: AgentLane,
  input: SessionInputRow,
  context: Context,
  operationId: string,
  hooks: DeliveryHooks,
): Promise<AgentMessage[]> {
  const { runApproved } = hooks;
  const payload = (input.payload ?? {}) as CardAnswerPayload;
  const tip = await tipResults(lane, context);
  const approval = typeof payload.effectId === "string";
  const takeover = payload.takeover === true;
  const matching = tip?.results.filter((entry) => {
    if (takeover) return isTakeoverPlaceholder(entry);
    if (!isCardPlaceholder(entry) || approvalPlaceholder(entry.message) !== approval) return false;
    if (payload.toolCallId && entry.message.toolCallId !== payload.toolCallId) return false;
    // Older question cards have no call identity. Preserve their words as a message below.
    if (!approval) return Boolean(payload.toolCallId);
    return pausedApprovalEffectId(entry.message.details) === payload.effectId;
  });
  const target = matching?.length === 1 ? matching[0] : undefined;
  if (!tip || !target) {
    // The conversation moved on past the card (another run started while it waited): the
    // answer is the recruiter's words with the card's id. An allowed send is not run here; this
    // run may repeat the card's call naming it (OpenAI Agents SDK: an approval resumes as the
    // call it approved, never as text beside another turn).
    if (approval && payload.approved)
      await hooks.offerConfirmation?.({
        runId: operationId,
        effectIds: [payload.effectId!],
        press: true,
      });
    return [pressMessage(input)];
  }
  const placeholder = target.message;
  if (approval && payload.approved && !runApproved)
    throw new Error("An allowed approval needs its tool run before its result is placed");
  const answered: ToolResult = approval
    ? payload.approved && runApproved
      ? {
          ...placeholder,
          ...(await runApproved(operationId, input, payload.effectId!)),
          details: { approval: "approved" },
          timestamp: Date.now(),
        }
      : {
          ...placeholder,
          content: jsonResult({ approved: false, answer: payload.text ?? "", ran: false }),
          details: { approval: "denied" },
          isError: false,
          timestamp: Date.now(),
        }
    : {
        ...placeholder,
        content: jsonResult(payload.result ?? { answer: payload.text ?? "" }),
        details: { card: "answered" },
        isError: false,
        timestamp: Date.now(),
      };
  const moved = await lane.navigateTree(tip.parentId, undefined, context);
  if (!moved.ok) throw moved.error;
  const source = {
    rakazoInputId: input.id,
    ...(input.messageId ? { rakazoMessageId: input.messageId } : {}),
  };
  return tip.results.map((entry) =>
    entry === target ? ({ ...answered, ...source } as AgentMessage) : entry.message,
  );
}

/**
 * The recruiter's message typed while the agent's cards wait answers them (Claude Code: a reply
 * typed at a permission prompt rejects the call with those words; AskUserQuestion takes typed
 * text as the answer): each waiting call's result is the message, an approval's as not approved
 * and not run. Undefined when no card waits or a run is live.
 */
async function messageAnswersCards(
  lane: AgentLane,
  input: SessionInputRow,
  context: Context,
): Promise<{ prompt: AgentMessage[]; cards: string[]; toolCallIds: string[] } | undefined> {
  if (input.trigger !== "user") return undefined;
  if ((await lane.inspectExecution(context)).current) return undefined;
  const tip = await tipResults(lane, context);
  if (!tip?.results.some(isCardPlaceholder)) return undefined;
  const text = inputText(input.payload);
  const moved = await lane.navigateTree(tip.parentId, undefined, context);
  if (!moved.ok) throw moved.error;
  const source = {
    rakazoInputId: input.id,
    ...(input.messageId ? { rakazoMessageId: input.messageId } : {}),
  };
  const cards: string[] = [];
  const toolCallIds: string[] = [];
  const prompt = tip.results.map((entry) => {
    if (!isCardPlaceholder(entry)) return (entry as LaneEntry & { message: AgentMessage }).message;
    const approval = approvalPlaceholder(entry.message);
    if (!approval) toolCallIds.push(entry.message.toolCallId);
    const card = approval ? pausedApprovalEffectId(entry.message.details) : undefined;
    if (card) cards.push(card);
    return {
      ...entry.message,
      // The card still waits for its press; the facts name it and the message, so the run this
      // message starts can repeat the call confirmed by it.
      content: jsonResult(
        approval
          ? {
              approved: false,
              answer: text,
              ran: false,
              ...(card ? { card, ...(input.messageId ? { message: input.messageId } : {}) } : {}),
            }
          : { answer: text },
      ),
      details: approval
        ? { approval: "denied", ...(card ? { effectId: card } : {}) }
        : { card: "answered" },
      isError: false,
      timestamp: Date.now(),
      ...source,
    } as AgentMessage;
  });
  return { prompt, cards, toolCallIds };
}

export interface InputDelivery extends SessionInputDelivery {
  /** An operation this delivery admitted; the caller drives it. */
  started?: string;
  /** Stop named a run that is not this lane's live operation. */
  stale?: string;
  /** Not delivered: it waits, with every input after it, for the live run to end. */
  waiting?: true;
}

/**
 * Hands one input to the lane. A message starts a run when the lane is idle and is steered into
 * the live run otherwise; Stop aborts only the live operation it names, records the stop for the
 * model, and the unread messages it pulls out of the inbox start the next run once the stopped
 * one ends (Claude Agent SDK interrupt(): messages sent before it still reach Claude).
 */
export interface DeliveryHooks {
  runApproved?: RunApprovedCall;
  offerConfirmation?: OfferConfirmation;
  answeredInChat?: AnsweredInChat;
  routineCheck?: RoutineCheck;
  catchUp?(input: SessionInputRow): Promise<CatchUp | undefined>;
}

/**
 * Context-only messages that go before a message input (Workloop room catch-up, PRD §2.10), and
 * the write that records them as seen once they are delivered.
 */
export interface CatchUp {
  messages: UserMessage[];
  seen(): Promise<void>;
}

/**
 * Before a routine's prompt starts a run in `operationId`: its check command's outcome. Quiet
 * means nothing changed, so no run starts (Claude Code UserPromptSubmit hook `decision: "block"`);
 * a note is the command's output, read by the run as data beside the prompt (the hook's
 * `additionalContext`). Undefined when the routine has no check.
 */
export type RoutineCheck = (
  operationId: string,
  input: SessionInputRow,
) => Promise<{ quiet: true } | { note: string } | undefined>;

/** The person's words that answered the agent's waiting cards, before the run they start. */
export type AnsweredInChat = (answer: { text: string; toolCallIds: string[]; messageId?: string }) => Promise<void>;

export async function deliverInput(
  lane: AgentLane,
  input: SessionInputRow,
  context: Context,
  operationId: string = uuidv7(),
  hooks: DeliveryHooks = {},
): Promise<InputDelivery> {
  switch (input.kind) {
    case "cardAnswer": {
      // A live run means the conversation moved on: the answer is the recruiter's words with the
      // card's id, steered into that run, which alone may confirm the send with it.
      const live = (await lane.inspectExecution(context)).current;
      const payload = (input.payload ?? {}) as CardAnswerPayload;
      // The card's own run is still ending (its card call terminated it): the answer waits for
      // that run's end and is then the paused call's result (OpenAI Agents SDK: an interruption
      // resumes once its run has stopped).
      if (live && live.id === payload.runId) return { waiting: true };
      if (live) {
        if (typeof payload.effectId === "string" && payload.approved)
          await hooks.offerConfirmation?.({
            runId: live.id,
            effectIds: [payload.effectId],
            press: true,
          });
        const steered = await lane.steer(pressMessage(input), undefined, context);
        if (!steered.ok) throw steered.error;
        return { piEntryId: steered.value.entryId, operationId: live.id };
      }
      const prompt = await cardAnswerPrompt(lane, input, context, operationId, hooks);
      const accepted = await lane.accept({ kind: "prompt", operationId, prompt }, context);
      if (!accepted.ok) throw accepted.error;
      return { operationId, started: operationId };
    }
    case "message": {
      let message = inputMessage(input);
      const routineId = (input.payload as { routineId?: unknown } | null)?.routineId;
      if (
        hooks.routineCheck &&
        typeof routineId === "string" &&
        !(await lane.inspectExecution(context)).current
      ) {
        const checked = await hooks.routineCheck(operationId, input);
        if (checked && "quiet" in checked) return { operationId };
        if (checked)
          message = {
            ...message,
            content: [
              ...(message.content as Exclude<typeof message.content, string>),
              { type: "text", text: checked.note },
            ],
          };
      }
      const caught = await hooks.catchUp?.(input);
      const before = caught?.messages ?? [];
      const answered = await messageAnswersCards(lane, input, context);
      if (answered?.toolCallIds.length)
        await hooks.answeredInChat?.({
          text: inputText(input.payload),
          toolCallIds: answered.toolCallIds,
          ...(input.messageId ? { messageId: input.messageId } : {}),
        });
      if (answered?.cards.length && input.messageId)
        await hooks.offerConfirmation?.({
          runId: operationId,
          effectIds: answered.cards,
          messageId: input.messageId,
        });
      // Card results follow their calls, so the catch-up comes after them.
      const prompt = answered ? [...answered.prompt, ...before] : [...before, message];
      const accepted = await lane.accept({ kind: "prompt", operationId, prompt }, context);
      if (accepted.ok) {
        await caught?.seen();
        return { operationId, started: operationId };
      }
      if (accepted.error._tag !== "LaneBusy") throw accepted.error;
      const busyOperation = accepted.error.operationId;
      // Steered into the live run: its own waiting send cards may be confirmed by this message.
      if (input.trigger === "user" && input.messageId)
        await hooks.offerConfirmation?.({ runId: busyOperation, messageId: input.messageId });
      for (const note of before) {
        const steeredContext = await lane.steer(note, undefined, context);
        if (!steeredContext.ok) throw steeredContext.error;
      }
      const steered = await lane.steer(message, undefined, context);
      if (!steered.ok) throw steered.error;
      await caught?.seen();
      return { piEntryId: steered.value.entryId, operationId: busyOperation };
    }
    case "followUp": {
      const queued = await lane.followUp(inputMessage(input), undefined, context);
      if (!queued.ok) throw queued.error;
      return { piEntryId: queued.value.entryId };
    }
    case "stop": {
      const current = (await lane.inspectExecution(context)).current;
      const named = stopRunId(input.payload);
      if (!current || (named && current.id !== named)) return named ? { stale: named } : {};
      const requested = await lane.requestAbort(current.id, context);
      if (!requested.ok) {
        if (requested.error._tag === "OperationMismatch") return {};
        throw requested.error;
      }
      if (!requested.value.newlyRequested) return { operationId: current.id };
      // A write, not a prompt: it joins the transcript at the next run and starts none itself.
      await lane.appendMessage(
        { role: "user", content: [{ type: "text", text: STOPPED_FACT }], timestamp: Date.now() },
        context,
      );
      for (const message of [...requested.value.steer, ...requested.value.followUp]) {
        const kept = await lane.nextRun(message, undefined, context);
        if (!kept.ok) throw kept.error;
      }
      return { operationId: current.id };
    }
  }
}

/** The routine's model choice an input carries (`routine-input.ts`, `session-cutover.ts`). */
function modelPinOf(payload: unknown): SessionModelPin | undefined {
  const pin = (payload as { modelPin?: Partial<SessionModelPin> } | null)?.modelPin;
  if (typeof pin?.modelProvider !== "string" || typeof pin.modelId !== "string") return undefined;
  return {
    modelProvider: pin.modelProvider,
    modelId: pin.modelId,
    thinkingLevel: typeof pin.thinkingLevel === "string" ? pin.thinkingLevel : null,
  };
}

/** Pi `lane.setModel` applies from the lane's next generation, as Claude SDK `setModel()` does. */
async function syncLaneModel(
  lane: AgentLane,
  model: SessionConfig["model"],
  thinkingLevel: ThinkingLevel,
  context: Context,
) {
  const configured = (await lane.inspectExecution(context)).configuredModel;
  if (configured.provider !== model.provider || configured.modelId !== model.id) {
    await lane.setModel({ provider: model.provider, modelId: model.id }, context);
  }
  if ((await lane.getThinkingLevel(context)) !== thinkingLevel) {
    await lane.setThinkingLevel(thinkingLevel, context);
  }
}

async function syncLaneConfiguration(lane: AgentLane, config: SessionConfig, context: Context) {
  await syncLaneModel(lane, config.model, config.thinkingLevel ?? "off", context);
  await syncLaneTools(lane, config, context);
}

async function syncLaneTools(lane: AgentLane, config: SessionConfig, context: Context) {
  // The tools offered from the start, then those an earlier search found that still exist. A
  // lane that offers every tool has never been narrowed (Pi starts a lane with all of them).
  const offered = new Set(config.tools.map((tool) => tool.name));
  const start = new Set(config.activeTools);
  const active = await lane.getActiveTools(context);
  const found =
    active.length >= offered.size && [...offered].every((name) => active.includes(name))
      ? []
      : active.filter((name) => offered.has(name) && !start.has(name));
  const names = [...config.activeTools, ...found];
  if (active.length !== names.length || active.some((name, index) => name !== names[index])) {
    await lane.setActiveTools(names, context);
  }
}

/**
 * Owns one conversation session while this worker holds its lease: restores the lane, resumes
 * open operations, turns outbox inputs into Pi accept/steer/followUp/abort, and releases on idle
 * or quiesce. Returns when ownership ends.
 */
export async function runSessionHost(
  deps: SessionHostDeps,
  signal: AbortSignal,
): Promise<SessionHostOutcome> {
  const lease = await deps.acquireLease();
  if (!lease) return "not_owner";
  const timing = { ...SESSION_HOST_TIMING, ...deps.timing };
  const context = BACKGROUND_CONTEXT;
  const logger = getLogger();

  let harness: AgentHarnessInstance<RakazoToolContext> | undefined;
  try {
    const session = await deps.openSession();
    const config = await deps.buildConfig();
    // Read through the owner's current configuration, which a new run may replace.
    const current = { config };
    const { toolContext } = config;
    const created = await AgentHarness.create<RakazoToolContext>(
      {
        session,
        models: config.models,
        model: config.model,
        ...(config.thinkingLevel === undefined ? {} : { thinkingLevel: config.thinkingLevel }),
        tools: config.tools,
        ...(toolContext === undefined
          ? {}
          : {
              toolContext: (context: Context) => {
                const scope = current.config.toolContext ?? toolContext;
                return typeof scope === "function" ? scope(context) : scope;
              },
            }),
        systemPrompt: (scope: RakazoToolContext, context: Context) => {
          const prompt = current.config.systemPrompt;
          return typeof prompt === "function" ? prompt(scope, context) : prompt;
        },
        compaction: config.compaction,
        retry: config.retry,
        streamOptions: config.streamOptions,
      },
      context,
    );
    harness = created.harness;
    const lane = await harness.lane(SESSION_LANE, context);
    await syncLaneConfiguration(lane, config, context);
    return await ownSession({
      deps,
      signal,
      lease,
      timing,
      harness,
      lane,
      config: current,
      resumeOpen: created.open.find((operation) => operation.lane === SESSION_LANE),
    });
  } catch (error) {
    logger.error("Session host failed to open its session", { error });
    await harness?.close(context).catch(() => undefined);
    await lease.release().catch(() => undefined);
    throw error;
  }
}

interface Ownership {
  deps: SessionHostDeps;
  signal: AbortSignal;
  lease: SessionLeaseKeeper;
  timing: typeof SESSION_HOST_TIMING;
  harness: AgentHarnessInstance<RakazoToolContext>;
  lane: AgentLane;
  /** The configuration in use; a run that starts on an idle lane may replace it. */
  config: { config: SessionConfig };
  resumeOpen: OpenOperation | undefined;
}

async function ownSession(own: Ownership): Promise<SessionHostOutcome> {
  const { deps, lease, timing, harness, lane } = own;
  const context = BACKGROUND_CONTEXT;
  const logger = getLogger();
  const runInputs = new Map<string, SessionInputRow>();
  const delivered = await deliveredInputIds(lane, context);
  const disposers: Array<() => void> = [];
  let lastActivity = Date.now();
  let finished = false;
  let quiescing = false;
  let resolveOutcome!: (outcome: SessionHostOutcome) => void;
  const outcome = new Promise<SessionHostOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const finish = async (result: SessionHostOutcome) => {
    if (finished) return;
    finished = true;
    for (const dispose of disposers.splice(0)) dispose();
    await harness.close(context).catch(() => undefined);
    if (result === "released") await lease.release().catch(() => undefined);
    resolveOutcome(result);
  };

  const failed = (error: unknown) => {
    if (finished || error instanceof HarnessClosed) return;
    if (error instanceof HarnessFault) {
      // A fenced commit lost to a newer owner, or storage broke: stop writing at once.
      void finish("lease_lost");
      return;
    }
    logger.error("Session host delivery failed", { error });
  };

  // The answer's run whose approved tool is running, before the run starts. Deliveries go one
  // at a time, so a stop for it waits behind it in the outbox; it is heard here instead.
  let settingUp: string | undefined;
  const runApproved: RunApprovedCall | undefined = deps.runApproved
    ? async (operationId, input, effectId) => {
        settingUp = operationId;
        try {
          return await deps.runApproved!(operationId, input, effectId);
        } finally {
          settingUp = undefined;
        }
      }
    : undefined;
  const stopsSetup = async () => {
    const runId = settingUp;
    if (!runId || !deps.abortRun) return;
    const pending = await deps.inputs.pending();
    if (pending.some((input) => input.kind === "stop" && stopRunId(input.payload) === runId))
      deps.abortRun(runId);
  };

  const drive = (operationId: string) => {
    void lane.drive({ operationId, waitForRetry: true }, context).then(() => {
      runInputs.delete(operationId);
      schedule();
    }, failed);
  };

  // A run that starts on an idle lane starts on the agent's configuration as it is now (Claude
  // Code reads CLAUDE.md, skills and settings per session start; Pi `setTools`, a system prompt
  // resolved per turn). One steered into a live run keeps that run's configuration.
  // The session's first run starts on the configuration it just opened with.
  let opened = true;
  const reloadConfig = async () => {
    if (!deps.reloadConfig || (await lane.inspectExecution(context)).current) return;
    if (opened) {
      opened = false;
      return;
    }
    const next = await deps.reloadConfig();
    await harness.setTools(next.tools, context);
    uninstall();
    uninstall = next.install?.(harness, lane) ?? (() => undefined);
    // The run's model is chosen next (`chooseRunModel`), from the models the session opened with:
    // the lane reads that registry, so the opening `modelFor`, which adds to it, is kept.
    await syncLaneTools(lane, next, context);
    const { modelFor } = own.config.config;
    own.config.config = modelFor ? { ...next, modelFor } : next;
  };

  // An input that starts a run sets its model first: a routine's pin, else the agent's current
  // setting. One steered into a live run leaves that run's model alone.
  const chooseRunModel = async (input: SessionInputRow) => {
    const { modelFor } = own.config.config;
    if (!modelFor || (await lane.inspectExecution(context)).current) return;
    const pin = modelPinOf(input.payload);
    const chosen = await modelFor(pin, input.trigger).catch((error: unknown) => {
      logger.warn("session.run_model.unavailable", {
        error,
        ...(pin ? { provider: pin.modelProvider, modelId: pin.modelId } : {}),
      });
      return undefined;
    });
    if (chosen) await syncLaneModel(lane, chosen.model, chosen.thinkingLevel ?? "off", context);
  };

  const deliverPending = async () => {
    const pending = await deps.inputs.pending();
    const inputMessages = new Set(pending.flatMap((input) => input.messageId ?? []));
    for (const input of pending) {
      if (finished || quiescing) return;
      lastActivity = Date.now();
      if (delivered.has(input.id)) {
        await deps.inputs.markDelivered(input.id, {});
        continue;
      }
      if (input.kind !== "stop") {
        await reloadConfig();
        await chooseRunModel(input);
      }
      const operationId = uuidv7();
      runInputs.set(operationId, input);
      const result = await deliverInput(lane, input, context, operationId, {
        ...(runApproved ? { runApproved } : {}),
        ...(deps.offerConfirmation ? { offerConfirmation: deps.offerConfirmation } : {}),
        ...(deps.answeredInChat ? { answeredInChat: deps.answeredInChat } : {}),
        ...(deps.routineCheck ? { routineCheck: deps.routineCheck } : {}),
        ...(deps.catchUp
          ? { catchUp: (row: SessionInputRow) => deps.catchUp!(row, inputMessages) }
          : {}),
      });
      if (result.started !== operationId) runInputs.delete(operationId);
      // That run's run_end schedules the next pass, which delivers it.
      if (result.waiting) return;
      delivered.add(input.id);
      if (result.stale) await deps.endStaleRun?.(result.stale);
      await deps.inputs.markDelivered(input.id, {
        ...(result.piEntryId === undefined ? {} : { piEntryId: result.piEntryId }),
        ...(result.operationId === undefined ? {} : { operationId: result.operationId }),
      });
      if (result.started) drive(result.started);
    }
  };

  // Input that reached Pi's inbox after its run's last boundary, or that a stop kept, waits there;
  // an idle lane takes it into a new run (lane.js:420-430).
  const drainInbox = async () => {
    if (finished || quiescing) return;
    const operationId = uuidv7();
    const accepted = await lane.accept({ kind: "prompt", operationId, prompt: [] }, context);
    if (accepted.ok) drive(operationId);
  };

  let wanted = false;
  let pumping: Promise<void> | undefined;
  const pump = async () => {
    while (wanted && !finished) {
      wanted = false;
      await deliverPending();
      await drainInbox();
    }
  };
  const schedule = () => {
    wanted = true;
    if (finished) return;
    if (settingUp) void stopsSetup().catch(failed);
    if (pumping) return;
    pumping = pump()
      .catch(failed)
      .finally(() => {
        pumping = undefined;
        if (wanted && !finished) schedule();
      });
  };

  for (const type of HARNESS_EVENT_TYPES) {
    disposers.push(
      harness.events.on(type, async (event: HarnessEvent) => {
        lastActivity = Date.now();
        const runId = "runId" in event ? event.runId : undefined;
        const input = runId === undefined ? undefined : runInputs.get(runId);
        // Pi isolates a failed listener as a handler_error event (events.js deliver); it is logged
        // here, or a run whose end was never written would leave no trace (stop-mid-search 11-29).
        if (event.type === "handler_error")
          logger.error("session.handler_error", {
            kind: event.kind,
            ...("event" in event ? { event: event.event } : {}),
            error: event.error,
            ...(event.stack === undefined ? {} : { stack: event.stack.slice(0, 2000) }),
          });
        try {
          await deps.onEvent?.(event, { lane, ...(input ? { input } : {}) });
        } finally {
          if (event.type === "fault") void finish("lease_lost");
          if (event.type === "run_end" || event.type === "queue_update") schedule();
        }
      }),
    );
  }
  // The configuration's hooks, replaced with it.
  let uninstall = own.config.config.install?.(harness, lane) ?? (() => undefined);
  disposers.push(() => uninstall());
  // The realtime listener calls back from its own async context; bound here, a notified input
  // runs inside this drive's context (the account's database identity), as the first one does
  // (Node docs: AsyncResource.bind for callbacks queued outside the caller).
  disposers.push(deps.subscribe(AsyncResource.bind(schedule)));

  // The heartbeat waits on nothing but the lease write (BullMQ's lock extender and Temporal's
  // heartbeat run apart from the work): a slow delivery pass must not let the lease lapse mid-run.
  let renewing = false;
  const renewal = setInterval(async () => {
    if (renewing || finished) return;
    renewing = true;
    try {
      if (!(await lease.renew().catch(() => false))) {
        await finish("lease_lost");
        return;
      }
      // An input whose notify was lost is delivered within one renewal.
      schedule();
      void checkIdle();
    } catch (error) {
      failed(error);
    } finally {
      renewing = false;
    }
  }, timing.renewMs);
  let checkingIdle = false;
  const checkIdle = async () => {
    if (checkingIdle || finished) return;
    checkingIdle = true;
    try {
      // Idle is judged after that delivery pass, never while it is still pending.
      await pumping;
      if (
        !quiescing &&
        !pumping &&
        Date.now() - lastActivity >= timing.idleEvictMs &&
        (await lane.inspectExecution(context)).current === null &&
        (await deps.inputs.pending()).length === 0
      ) {
        await finish("released");
      }
    } catch (error) {
      failed(error);
    } finally {
      checkingIdle = false;
    }
  };
  disposers.push(() => clearInterval(renewal));

  const quiesce = async () => {
    if (finished) return;
    quiescing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      lane.waitForIdle(context).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timing.quiesceMs);
      }),
    ]);
    clearTimeout(timer);
    await finish("released");
  };
  if (own.signal.aborted) void quiesce();
  else own.signal.addEventListener("abort", () => void quiesce(), { once: true });

  // Pi `lane.abort` drives the restored operation to its end: a tool call it left in flight gets
  // Pi's "external outcome unknown" result. Messages it pulls from the inbox start the next run.
  const endCrashedOperation = async () => {
    const aborted = await lane.abort(context);
    if (!aborted.ok) return;
    for (const message of [...aborted.value.steer, ...aborted.value.followUp]) {
      const kept = await lane.nextRun(message, undefined, context);
      if (!kept.ok) throw kept.error;
    }
  };
  const open = own.resumeOpen;
  if (open) {
    void (
      open.kind === "run"
        ? (deps.resumeRun?.(open.operationId) ?? Promise.resolve())
        : Promise.resolve()
    )
      .then(async () => {
        if (lease.previous === "expired") await endCrashedOperation();
        else await lane.resume(context);
      })
      .then(() => schedule(), failed);
  }
  schedule();
  return outcome;
}
