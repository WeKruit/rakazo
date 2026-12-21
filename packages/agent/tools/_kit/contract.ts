import type {
  AgentHarnessToolInvocation,
  AgentToolResult,
  JsonValue,
} from "@earendil-works/pi-agent-core";
import type { TSchema } from "@earendil-works/pi-ai";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { SendCardDisplay } from "@rakazo/adapters/modules/approval-ask";
import type { MailReply, MessageBlock } from "@rakazo/contracts";
import type { StandingSendKind } from "@rakazo/core";

// The runner's tool contract (plan step 5, maintainer 11-29 16:16): every tool a session offers is
// a Pi `AgentHarnessTool` built by one factory (./factory.ts) from a definition below; its
// `execute` calls the business service directly, with no executor bridge in between.
// References: Pi 0.87.1 `harness/types.d.ts` (AgentHarnessTool, AgentHarnessToolInvocation),
// `dist/types.d.ts` (AgentTool: throw on failure, replay, executionMode), `harness/agent-harness.d.ts`
// (toolContext resolved per turn; before_tool / after_tool hooks); Claude Code's per-agent `tools`
// list; OpenAI Agents SDK `needsApproval` for the send step.

/**
 * Who and where a call runs for, resolved by Pi's `toolContext` provider once per turn snapshot
 * (`AgentHarnessOptions.toolContext`). Ids only: never words.
 */
export interface ToolScope {
  /** True only on calls dispatched by the server at turn end. */
  system?: true;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  /** The `conversation_sessions` row the lane belongs to. */
  sessionId: string;
  /** The role this conversation belongs to, as the thread records it at the turn's start. */
  roleId: string | null;
  /** Supplier names never reach this recruiter (P8 guardrail). */
  hideVendors: boolean;
}

/**
 * What a call does to the world, as a structured fact (P9: a list, never a word match).
 * - `read`: reads only; Pi may replay it after a crash.
 * - `internal`: changes our own records (saves, memory, drafts, role links); no confirmation (P17).
 * - `send`: reaches a person outside the product (mail, campaign, invitation); runs only with the
 *   recruiter's confirmation of exactly this request, through `SendConfirmation`.
 * A connector write the catalog cannot classify is `send` (the conservative default of
 * `connectorToolRequiresApproval`, plan step 6).
 */
export type ToolEffect = "read" | "internal" | "send";

/** Which workstream's catalog a definition comes from; also its folder under ./. */
export type ToolFamily = "builtin" | "recruiting" | "connector" | "coordination";

/** One call as a tool's `run` sees it. Built by the factory from Pi's invocation. */
export interface ToolCall {
  scope: ToolScope;
  /** The original tool-use id in the model transcript, distinct from an effect invocation. */
  toolCallId?: string;
  /** Server-owned route on a deferred, already-approved send. */
  approvalVerification?: import("@rakazo/adapters/modules/approval-verification").ApprovalDispatchBinding;
  /**
   * Pi's invocation id: unique in the session and unchanged when a safe call is replayed, so it
   * is the idempotency key of every effect the call records (`ExternalEffect.idempotencyKey`).
   */
  invocationId: string;
  /** The Pi operation, which is the run row's id (run-projection writes the row at run_start). */
  operationId: string;
  /** Stops the call: Pi's abort signal for this operation (one stop path, plan step R2). */
  signal: AbortSignal;
  /** Progress for the recruiter's screen; `checkpoint` stores it as Pi's recovery checkpoint. */
  progress(partial: AgentToolResult<unknown>, options?: { checkpoint?: true }): void;
  /** Small durable per-invocation record (Pi `getMemo` / `setMemo`), kept across a replay. */
  memo: Pick<AgentHarnessToolInvocation, "getMemo" | "setMemo">;
  services: ToolServices;
}

/**
 * The business services a tool may call. Each workstream adds the members its tools need (the
 * existing domain modules, moved out of the executor closure, not rewritten). The composition
 * root fills one instance per worker; it holds no per-session state, so any worker can run any
 * session (horizontal scale: all state is in Postgres).
 */
export interface ToolServices {
  effects: EffectLedger;
  confirmation: SendConfirmation;
}

/** A tool's own result. Failure is a thrown Error whose message states facts only (Pi). */
export type ToolOutput = AgentToolResult<unknown> | JsonValue | Record<string, unknown>;

interface ToolDefinitionBase<TArgs> {
  /**
   * The stored name: `ExternalEffect.kind`, `agent.tool.*` events and open cards key on it, so it
   * never changes in the move. The name the model sees may differ (plan step 14f, `exposedName`).
   */
  name: string;
  exposedName?: string;
  /** The source the tool search lists an exposed name under, when it differs from the stored one. */
  exposedGroup?: string;
  description: string;
  parameters: TSchema;
  family: ToolFamily;
  /** Operations that only read product records on an otherwise mixed tool. */
  readOperations?: readonly string[];
  /** Repairs a model's slip before the schema check (moved from session-tools.ts per tool). */
  prepareArguments?(raw: unknown): TArgs;
  executionMode?: "sequential" | "parallel";
  /** Offered only once the tool search finds it (`lane.setActiveTools`, tool-search.ts). */
  deferred?: boolean;
  /**
   * May pause on a card of its own (a missing connection's Connect card), so the runtime runs it
   * where a card can hold the step (Claude Code PreToolUse "defer").
   */
  pauses?: true;
}

/** A tool that reads, or writes only our own records. */
export interface ActionToolDefinition<TArgs = Record<string, unknown>>
  extends ToolDefinitionBase<TArgs> {
  effect: "read" | "internal";
  run(args: TArgs, call: ToolCall): Promise<ToolOutput>;
}

/** What a send card shows and the recruiter confirms: recipient, content and time (P17). */
export interface SendRequest {
  /** The exact persisted request the effect stores and the approval hash covers. */
  request: JsonValue;
  /** Card text, already in the recruiter's screen language and free of supplier names. */
  card: {
    title: string;
    recipients: string[];
    reviewedEmails?: Extract<MessageBlock, { kind: "ask" }>["reviewedEmails"];
    content: string;
    /** Exact saved versions the recruiter can preview on the same approval message. */
    files?: Extract<MessageBlock, { kind: "file" }>[];
    /** A reply to an email: the original and the exact reply, editable on its card. */
    mailReply?: MailReply;
  };
  /**
   * The kind the effect row and its card are stored under; the tool's stored name by default. A
   * recruiting send resolved to a connector call keeps the connector tool's name, as cards already
   * open in production do.
   */
  kind?: string;
  /**
   * The card's structured body when the send has one (a campaign's recipients and emails, the
   * sending address being chosen): the card shows it and its buttons, not `card` above.
   */
  display?: SendCardDisplay;
  /**
   * Saved in the intended effect's `result` when the card is shown (a scheduling plan's approval
   * evidence, a reply's draft state), for the tool's `dispatch` and `dispatches` to read back.
   */
  evidence?: JsonValue;
  /**
   * Not a send: a call an owner's require-approval rule holds. Its card is the tool's own
   * approval card (allow once, always allow, deny), not a send card.
   */
  ownerRule?: true;
  /**
   * A recruiting email kind the recruiter may let this role send without a card from now on
   * (standing-send-approval.ts); its card offers that choice.
   */
  standing?: StandingSendKind;
}

/** A call that sends nothing (a read, a preparation, a draft kept unsent): its result as is. */
export interface SettledSend {
  settled: ToolOutput;
}

/** A send's outcome as the model reads it; `unknown` when it may have landed (W1b, #1946). */
export type SendOutcome =
  | { status: "sent" | "queued"; result: ToolOutput }
  | { status: "unknown"; result: ToolOutput };

/** A tool that reaches a person outside the product. */
export interface SendToolDefinition<TArgs = Record<string, unknown>>
  extends ToolDefinitionBase<TArgs> {
  effect: "send";
  /**
   * The request the card shows, from the call's own arguments; or, for an operation of the tool
   * that sends nothing, that call's result.
   */
  prepareSend(args: TArgs, call: ToolCall): Promise<SendRequest | SettledSend>;
  /**
   * Whether a card stored under another kind is this tool's (a structured key in the effect's
   * `result`, never words). `dispatchApproved` asks it before the lookup by stored name.
   */
  dispatches?(effect: { kind: string; request: JsonValue; result: JsonValue | null }): boolean;
  /**
   * Whether this call is an outside send (OpenAI Agents SDK `needsApproval`, decided per call);
   * true by default. A call it says is not one runs `run` as an internal action, with no card.
   */
  confirms?(args: TArgs): boolean;
  /** An operation of the tool that is not an outside send (e.g. a sender's setup or read). */
  run?(args: TArgs, call: ToolCall): Promise<ToolOutput>;
  /**
   * Sends one confirmed request, once. Called by the factory in this call's `execute`, or by the
   * runner for a card answered with a press (`SessionRunner.runApproved`): either way its result
   * is the card call's result.
   */
  dispatch(request: JsonValue, call: ToolCall, effectId: string): Promise<SendOutcome>;
}

export type ToolDefinition<TArgs = Record<string, unknown>> =
  | ActionToolDefinition<TArgs>
  | SendToolDefinition<TArgs>;

/**
 * The effect ledger (`external_effects`, existing `recordEffect` / `completeEffect`, moved out of
 * executor.ts): one row per idempotency key, so a call that runs twice never acts twice
 * (Stripe / Nylas `Idempotency-Key`).
 */
export interface EffectLedger {
  claim(input: {
    scope: ToolScope;
    runId: string;
    kind: string;
    idempotencyKey: string;
    request: JsonValue;
  }): Promise<{ effectId: string; duplicate?: { status: string; result: JsonValue } }>;
  complete(
    effectId: string,
    status: "succeeded" | "failed" | "unknown",
    result: JsonValue,
  ): Promise<void>;
}

/**
 * The model's structured claim that a waiting card was confirmed by the recruiter's typed message
 * or by a press that reached the run as words (`confirmed_by`, R1 send-confirmation.ts).
 */
export interface CardConfirmation {
  card: string;
  message?: string;
}

/** What the send-confirmation module decided for one send call. */
export type ConfirmationDecision =
  /** Confirmed for exactly this request in this run: dispatch it once under this effect. */
  | { kind: "confirmed"; effectId: string; request: JsonValue }
  /** A card is shown; the call pauses (`terminate: true`) and its answer replaces this result. */
  | { kind: "card"; effectId: string; result: AgentToolResult<unknown> }
  /** Never sent: e.g. the same idempotency key already sent; facts only. */
  | { kind: "settled"; result: ToolOutput };

/**
 * The R1 send-confirmation module (packages/adapters/src/send-confirmation.ts) seen from a send
 * tool's `execute`. It owns cards, the one-use confirmation checks (author, order, lane, request
 * hash, run) and closing unused confirmations at run end. The runner never decides a send itself.
 */
export interface SendConfirmation {
  /** The JSON schema of the `confirmed_by` argument every send tool is offered. */
  readonly parameter: Record<string, unknown>;
  /** The tool's own arguments, and the confirmation the model named, if any. */
  split(args: Record<string, unknown>): {
    args: Record<string, unknown>;
    confirmation?: CardConfirmation;
  };
  decide(input: {
    call: ToolCall;
    toolName: string;
    send: SendRequest;
    confirmation?: CardConfirmation;
  }): Promise<ConfirmationDecision>;
}

/**
 * One family's tools for a session (each workstream implements one). Loaded when the session host
 * builds its config (`SessionConfig.tools`), from records only; the per-agent assignment is the
 * bot's own list (Claude Code subagent `tools`), not one shared set of every tool.
 */
export interface ToolCatalog {
  family: ToolFamily;
  load(
    scope: Omit<ToolScope, "roleId">,
    discovered: readonly ConnectorTool[],
  ): Promise<ToolDefinition[]>;
}
