// The agent runtime boundary: the fixed list of operations product code may ask of the agent
// SDK. Product code (session-driver, run projection, cards, receipts, tools, the API) talks to
// these types only; each SDK is one implementation behind them. The Claude Agent SDK is the
// current one; the OpenAI Agents SDK is the documented second (mapping and design:
// docs/superpowers/plans/2026-12-13-agent-runtime-boundary.md).
//
// Every operation below names the documented mechanism that carries it in each SDK. An
// implementation uses that mechanism as shipped. A need this list does not cover is a change to
// this file, which needs the maintainer's approval (AGENTS.md, "Agent runtime boundary";
// `pnpm check:standard` rule `runtime-contract`). Hooks and events carry facts only: never words
// that tell the agent what to do or say, and never a rewrite of the agent's own reply.
//
// Claude: https://code.claude.com/docs/en/agent-sdk/overview
// OpenAI: https://openai.github.io/openai-agents-js/

/** One conversation = one session = one role (or the account's main chat). Ids only. */
export interface RuntimeSessionKey {
  /** The `conversation_sessions` row; also the SDK's own session id. */
  sessionId: string;
  spaceId: string;
  threadId: string;
  botId: string;
}

/**
 * Where a conversation's transcript is kept between processes.
 * Claude: `SessionStore` passed as `sessionStore` (agent-sdk/session-storage).
 * OpenAI: the `Session` interface passed to `run(..., { session })` (guides/sessions).
 */
export interface TranscriptStore {
  key: RuntimeSessionKey;
}

/** A capability the agent may call. Built from our tool definitions (tools/contract.ts). */
export interface RuntimeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * `send` reaches a person outside the product and stops for the recruiter's confirmation.
   * Claude: `canUseTool` / PreToolUse `permissionDecision` (agent-sdk/permissions).
   * OpenAI: `needsApproval` on the function tool (guides/human-in-the-loop).
   */
  effect: "read" | "internal" | "send";
}

/**
 * A specialist the session can hand a bounded task to, inside the same session.
 * Claude: `agents` option + the Agent tool (agent-sdk/subagents).
 * OpenAI: `agent.asTool()` (guides/tools, agents as tools).
 */
export interface RuntimeSpecialist {
  name: string;
  description: string;
  instructions: string;
  tools: readonly string[];
}

/** What a conversation runs with. Read from stored product data, never derived from words. */
export interface RuntimeSessionSpec {
  key: RuntimeSessionKey;
  /**
   * Current instructions. A resumed session keeps the ones it started with until compaction
   * unless the implementation delivers a change.
   * Claude: the system prompt is recorded on a session's first request; changed instructions go
   * in the next user message (agent-sdk/modifying-system-prompts, "Update Claude's instructions
   * mid-session"). OpenAI: `instructions` are read on every run (guides/agents).
   */
  instructions: string;
  /**
   * Agent Skills (SKILL.md with name and description); the model picks one by its description.
   * Claude: plugin skills + the Skill tool (agent-sdk/skills, agent-sdk/plugins).
   * OpenAI: sandbox `skills()` capability or local `shellTool` skills (guides/sandbox-agents).
   */
  skills: readonly { name: string; description: string; body: string }[];
  tools: readonly RuntimeTool[];
  specialists: readonly RuntimeSpecialist[];
  /**
   * Other persistent conversations of this account this one may message (role ↔ main chat).
   * Claude: SendMessage / ListAgents across sessions (cross-session-messaging).
   * OpenAI: no persistent peer messaging; carried by our own coordination tool.
   */
  peers: readonly { address: string; title: string }[];
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /**
   * Model spend ceiling for one run. Claude: `maxBudgetUsd` (agent-sdk/cost-tracking).
   * OpenAI: none; the implementation stops the run from `result.state.usage`.
   */
  budgetUsd: number;
  /**
   * The structured end of every turn: the choice the reply leaves for the person, which the
   * product shows as a question card (user card 2026-12-16). Claude: `outputFormat` json_schema
   * and the result's `structured_output` (agent-sdk/structured-outputs). OpenAI: the agent's
   * `outputType` and `finalOutput` (guides/results).
   */
  replySchema?: Record<string, unknown>;
  store: TranscriptStore;
}

/** A message into the conversation: the recruiter's words, or a fact the product reports. */
export interface RuntimeInput {
  /** Our input row id; echoed on the events it produces. */
  id: string;
  kind: "recruiter" | "background" | "peer";
  text: string;
  attachments?: readonly { name: string; uri: string; mimeType: string }[];
  /**
   * When a message sent during a running turn reaches the agent.
   * Claude: `SDKUserMessage.priority` now | next | later (agent-sdk/streaming-vs-single-mode).
   * OpenAI: `RunState.addInput()` before the next model call; `now` aborts and re-runs.
   */
  priority?: "now" | "next" | "later";
}

/**
 * The answer to a tool call that waits for a person (send confirmation or a question card).
 * The answer becomes that call's result; the agent writes its own reply from it.
 * Claude: `canUseTool` result, or a PreToolUse `defer` resumed later (agent-sdk/user-input,
 * agent-sdk/hooks). OpenAI: `state.approve()` / `state.reject({ message })` on the paused
 * `RunState` (guides/human-in-the-loop); answer text goes as the tool's output.
 */
export type RuntimeDecision =
  | { kind: "approve"; input?: Record<string, unknown> }
  | { kind: "reject"; reason: string }
  | { kind: "answer"; answers: Record<string, string> };

/** Facts the product decides on a call before it runs; structured, never read from words. */
export type BeforeToolResult =
  | { kind: "allow" }
  | { kind: "deny"; fact: string }
  /** Hold the call for a person; the conversation pauses until `decide`. */
  | { kind: "wait" };

/**
 * The product's checkpoints. Each returns facts or a decision; none writes the agent's reply.
 * Claude: `hooks` PreToolUse / PostToolUse / Stop (agent-sdk/hooks), `canUseTool`.
 * OpenAI: `needsApproval` + tool input/output guardrails (guides/guardrails); no turn-end hook,
 * so `beforeStop` continuing is a new `run()` on the same session.
 */
export interface RuntimePolicy {
  beforeTool(call: { id: string; tool: string; input: Record<string, unknown> }): Promise<BeforeToolResult>;
  /** Facts to add beside a tool's result (Claude `additionalContext`). */
  afterTool?(call: { id: string; tool: string; output: unknown }): Promise<string | undefined>;
  /** Unfinished work the product can prove from its records: keep going in the same turn. */
  beforeStop?(): Promise<{ kind: "stop" } | { kind: "continue"; fact: string }>;
}

/**
 * What the conversation produces, as it happens. Text the agent writes is shown as written.
 * Claude: `SDKMessage` stream (agent-sdk/streaming-output).
 * OpenAI: `run(..., { stream: true })` events (guides/streaming).
 */
export type RuntimeEvent =
  | { type: "text"; inputId?: string; text: string; final: boolean; specialist?: string }
  | { type: "tool_call"; id: string; tool: string; input: Record<string, unknown> }
  | { type: "tool_result"; id: string; output: unknown; error?: boolean }
  /** A call waits for `decide` (send card or question card). */
  | { type: "waiting"; id: string; tool: string; input: Record<string, unknown> }
  /**
   * A background job the agent started finished; its result arrives as input.
   * Claude: background tasks / task notifications (agent-sdk/typescript `backgroundTasks()`).
   * OpenAI: none; the product sends the result as a `background` input.
   */
  | { type: "background"; id: string; state: "started" | "finished" }
  /** Context was summarized. Claude: `compact_boundary`; OpenAI: compaction session. */
  | { type: "compacted" }
  | {
      type: "turn_end";
      inputIds: readonly string[];
      stop: "done" | "waiting" | "interrupted" | "budget" | "error";
      /** The turn's structured reply when `replySchema` is set. */
      output?: unknown;
      usage: { inputTokens: number; outputTokens: number; costUsd?: number };
    };

/** One open conversation. */
export interface RuntimeSession {
  /** Deliver a message (streaming input). */
  send(input: RuntimeInput): void;
  /** Answer a waiting call; the paused call resumes with this result. */
  decide(callId: string, decision: RuntimeDecision): Promise<void>;
  /** Stop the current turn. Claude: `Query.interrupt()`; OpenAI: abort the run's `signal`. */
  interrupt(): Promise<void>;
  /** Change effort or reply language between turns. Claude: `applyFlagSettings()`; OpenAI: `modelSettings`. */
  configure(change: { effort?: RuntimeSessionSpec["effort"]; language?: string }): Promise<void>;
  events(): AsyncIterable<RuntimeEvent>;
  close(): Promise<void>;
}

/**
 * One agent SDK. `open` starts a conversation or resumes it from its transcript, including a
 * turn a restart cut off. Claude: `query({ resume | sessionId, sessionStore })` with
 * `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` (agent-sdk/sessions). OpenAI: `run()` with the same
 * `Session`, or `RunState.fromString()` for a paused run (guides/running-agents).
 */
export interface AgentSessionRuntime {
  readonly name: "claude-agent-sdk" | "openai-agents";
  open(spec: RuntimeSessionSpec, policy: RuntimePolicy, signal: AbortSignal): Promise<RuntimeSession>;
}
