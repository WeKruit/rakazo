// The agent runtime boundary: what the session driver asks of the agent SDK that runs a
// recruiting conversation. `session-driver.ts` calls only these two operations; the Claude Agent
// SDK implementation (`claude-driver.ts`) is the one production uses, bound in
// `session-runner.ts`. Ordinary and scripted sessions stay on the Pi session host.
//
// An implementation uses the SDK's documented mechanism as shipped. A need this file does not
// cover is a change to this file, which needs the maintainer's approval (AGENTS.md;
// `pnpm check:standard` rule `runtime-contract`). Hooks and events carry facts only: never words
// that tell the agent what to do or say, and never a rewrite of the agent's own reply.
//
// Claude: https://code.claude.com/docs/en/agent-sdk/overview

import type { ConversationSessionKey } from "@rakazo/domain/conversations";
import type { ToolScope } from "../../tools/_kit/contract.js";
import type { SessionConfig } from "./session-config.js";
import type { SessionHostOutcome } from "./session-host.js";

/** One conversation: the persisted `conversation_sessions` row and its owner. */
export type RuntimeSessionKey = ConversationSessionKey & { sessionId: string };

/** One agent SDK running recruiting conversations, given the session driver's dependencies. */
export interface AgentSessionRuntime<Deps> {
  /**
   * Own the session while it has work: deliver its pending inputs, run turns, resume a turn a
   * restart cut off, and stop when `signal` aborts. Claude: `query({ resume, sessionStore })`
   * (agent-sdk/sessions), `Query.interrupt()`.
   */
  drive(
    deps: Deps,
    key: RuntimeSessionKey,
    signal: AbortSignal,
  ): Promise<SessionHostOutcome>;
  /**
   * The tools and scope a deferred approval re-checks and runs with, read from stored data, so an
   * approved call runs after a restart without a live query (agent-sdk/permissions, `defer`).
   */
  approvalContext(
    deps: Deps,
    key: RuntimeSessionKey,
  ): Promise<{
    config: Pick<SessionConfig, "toolSet" | "checkTool">;
    scope: ToolScope;
  }>;
}

/**
 * When a message sent during a running turn reaches the agent.
 * Claude: `SDKUserMessage.priority` now | next | later (agent-sdk/streaming-vs-single-mode).
 */
export interface RuntimeInput {
  priority?: "now" | "next" | "later";
}

/** Reasoning effort for a run. Claude: `effort` (`EffortLevel`). */
export interface RuntimeSessionSpec {
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
}
