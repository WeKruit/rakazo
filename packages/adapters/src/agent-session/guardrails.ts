import type { AgentHarness, AgentLane, JsonValue } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-agent-core";
import type { RunBudgetLimit } from "@rakazo/core";
import { RUN_COST_LIMIT_USD, RUN_WALL_CLOCK_LIMIT_MS, runBudgetExceeded } from "@rakazo/core";
import type { RakazoToolContext } from "./harness-tools.js";
import { toolResultError } from "./run-projection.js";

export interface ToolCallFacts {
  runId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, JsonValue>;
}

/** A refused call. `reason` becomes the tool result the model reads, so it states facts only. */
export interface ToolBlock {
  reason: string;
}

export interface RunLimitFact {
  runId: string;
  limit: RunBudgetLimit;
  costUsd: number;
  elapsedMs: number;
  toolCalls: number;
  /** The run was aborted: it kept calling tools a whole turn after its calls were refused. */
  aborted: boolean;
}

export interface GuardrailDeps {
  /** Send confirmation and approvals, paid-spend limits and the unattended memory guard. */
  checkTool?(call: ToolCallFacts): ToolBlock | undefined | Promise<ToolBlock | undefined>;
  /** Ask and approval cards: a successful call ends the run; the answer arrives as a new input. */
  cardTools?: ReadonlySet<string>;
  runLimits?: { costUsd: number; wallClockMs: number };
  /** Called when a run crosses a limit, and again if it is then aborted. */
  onRunLimit?(fact: RunLimitFact): void;
}

/** The tool result of every call a run makes after it crossed a limit. Facts only. */
export function runLimitRefusal(limit: RunBudgetLimit): string {
  return `Not run: this run reached its ${limit === "cost" ? "spending" : "time"} limit, so no tool runs in it any more. Work done before this stays done. A later message or search result starts a new run.`;
}

interface ActiveRun {
  runId: string;
  startedAt: number;
  costUsd: number;
  toolCalls: number;
  turns: number;
  /** The limit crossed and the turn it was crossed in; later tool calls are refused. */
  limited?: { limit: RunBudgetLimit; turn: number };
  aborted: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Registers the product guardrails as Pi hooks on one lane. Event listeners never await a lane
 * command: Pi delivers events in order and a command waits for its own delivery.
 */
export function installGuardrails(
  harness: AgentHarness<RakazoToolContext>,
  lane: AgentLane,
  deps: GuardrailDeps,
): () => void {
  const limits = deps.runLimits ?? {
    costUsd: RUN_COST_LIMIT_USD,
    wallClockMs: RUN_WALL_CLOCK_LIMIT_MS,
  };
  let active: ActiveRun | undefined;

  const fact = (run: ActiveRun, limit: RunBudgetLimit): RunLimitFact => ({
    runId: run.runId,
    limit,
    costUsd: run.costUsd,
    elapsedMs: Date.now() - run.startedAt,
    toolCalls: run.toolCalls,
    aborted: run.aborted,
  });

  // A run past a limit starts no more tools (Pi `before_tool` block, as Claude Code's PreToolUse
  // deny), so its next answer is its last and the model says where it stopped in its own words.
  // A run that keeps calling tools a whole turn after that is aborted (Claude Agent SDK
  // `maxBudgetUsd` ends the query).
  const limit = (run: ActiveRun) => {
    if (run.limited) return;
    const crossed = runBudgetExceeded(
      { costUsd: run.costUsd, elapsedMs: Date.now() - run.startedAt },
      limits,
    );
    if (!crossed) return;
    run.limited = { limit: crossed, turn: run.turns };
    deps.onRunLimit?.(fact(run, crossed));
  };

  const abort = (run: ActiveRun) => {
    if (run.aborted || !run.limited) return;
    run.aborted = true;
    deps.onRunLimit?.(fact(run, run.limited.limit));
    void lane.requestAbort(run.runId, BACKGROUND_CONTEXT).catch(() => undefined);
  };

  const track = (runId: string, startedAt: number) => {
    if (active) clearTimeout(active.timer);
    const run: ActiveRun = {
      runId,
      startedAt,
      costUsd: 0,
      toolCalls: 0,
      turns: 0,
      aborted: false,
      timer: setTimeout(() => limit(run), Math.max(0, startedAt + limits.wallClockMs - Date.now())),
    };
    active = run;
  };

  const disposers = [
    harness.hooks.on("before_tool", async (event) => {
      const run = active?.runId === event.runId ? active : undefined;
      if (run?.limited) {
        if (run.turns >= run.limited.turn + 2) abort(run);
        return { block: { reason: runLimitRefusal(run.limited.limit) } };
      }
      const block = await deps.checkTool?.({
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
      return block ? { block: { reason: block.reason } } : undefined;
    }),
    // A tool that returns `{error}` or an MCP `isError: true` result failed: Pi marks only thrown
    // errors, so the flag is set here for every tool (Pi `after_tool` may patch `isError`).
    harness.hooks.on("after_tool", (event) => {
      if (!event.isError && toolResultError({ details: event.details }) !== undefined)
        return { isError: true };
      return !event.isError && deps.cardTools?.has(event.toolName)
        ? { terminate: true }
        : undefined;
    }),
    harness.events.on("run_start", (event) => {
      if (event.lane === lane.name) track(event.runId, event.startedAt);
    }),
    // A run recovered by a new owner has no run_start here; it is limited from its first turn.
    harness.events.on("turn_start", (event) => {
      if (event.lane !== lane.name) return;
      if (active?.runId !== event.runId) track(event.runId, Date.now());
      if (active) active.turns += 1;
    }),
    harness.events.on("run_end", (event) => {
      if (active?.runId !== event.runId) return;
      clearTimeout(active.timer);
      active = undefined;
    }),
    harness.events.on("tool_start", (event) => {
      if (event.lane === lane.name && active?.runId === event.runId) active.toolCalls += 1;
    }),
    harness.events.on("usage", (event) => {
      if (event.lane !== lane.name || !active) return;
      active.costUsd += event.row.usage.cost.total;
      limit(active);
    }),
  ];
  return () => {
    if (active) clearTimeout(active.timer);
    for (const dispose of disposers) dispose();
  };
}
