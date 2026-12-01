import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { ActionApprovalRule, RunBudgetLimit } from "@rakazo/core";
import {
  BLOCKED_TOOL_REFUSAL,
  blockedToolEffect,
  connectorKindFromToolName,
  RUN_LIMIT_ABORT_TEXT,
  toolReadsExternalText,
  unattendedMemoryWrite,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { builtinAgentTools } from "../builtin-tools.js";
import type { RunLimitFact, ToolBlock, ToolCallFacts } from "./guardrails.js";
import type { RunProjectionDeps } from "./run-projection.js";
import { publishMessage } from "./run-projection.js";
import { runToolChecks, type ToolCheckCall } from "./tool-checks.js";

const BUILTIN_AGENT_TOOL_NAMES = new Set(builtinAgentTools.map((tool) => tool.name));

/** Whether this run has called a tool that reads outside text (web pages, mail, files). */
export async function runHasReadExternalText(
  prisma: Pick<PrismaClient, "event">,
  run: { runId: string; threadId: string },
): Promise<boolean> {
  const called = await prisma.event.findMany({
    where: { runId: run.runId, threadId: run.threadId, type: "agent.tool.called" },
    select: { payload: true },
  });
  return called.some((event) => {
    const tool = (event.payload as { name?: unknown } | null)?.name;
    return (
      typeof tool === "string" && toolReadsExternalText(tool, !BUILTIN_AGENT_TOOL_NAMES.has(tool))
    );
  });
}

export interface ToolGateInput {
  readAccountSpend?: ToolCheckCall["readAccountSpend"];
  prisma: PrismaClient;
  spaceId: string;
  userId: string;
  threadId: string;
  /** The bot's computer has a desktop and browser that keep running. */
  graphical: boolean;
  /** The connector route a tool's exposed name stands for. */
  route(toolName: string): ConnectorRoute | undefined;
  /** Built-in names this bot turned off. */
  disabledBuiltinTools: ReadonlySet<string>;
  /** The owner's block and hide rules. */
  loadOwnerToolRules(): Promise<ActionApprovalRule[]>;
  connectedProviders: readonly string[];
  /** A connector tool's declared read-only flag, by its exposed name. */
  readOnly(toolName: string): boolean | undefined;
  /** What started the run: a person's message unless the caller knows otherwise. */
  trigger?(runId: string): string;
  /** This run read outside text earlier in this process (set by an `after_tool` hook). */
  readExternalText?(runId: string): boolean;
}

/**
 * The checks a call meets before it runs (Pi `before_tool` returning `block`, as Claude Code's
 * PreToolUse hooks and permission rules): a tool the bot turned off, an owner's block rule,
 * memory saved by a run no person started after it read outside text, then the call checks in
 * tool-checks.ts. A pressed card's approved call meets the same checks. Approval and send cards
 * are not decided here (hooks/before-tool-guards.ts, tools/confirmation.ts). The reason states
 * facts only.
 */
export function createToolGate(
  input: ToolGateInput,
): (call: ToolCallFacts) => Promise<ToolBlock | undefined> {
  return async (call) => {
    const name = call.toolName;
    if (input.disabledBuiltinTools.has(name))
      return { reason: "This tool is disabled for this bot." };
    const readOnly = input.readOnly(name);
    const rules = await input.loadOwnerToolRules();
    if (
      blockedToolEffect({
        toolName: name,
        connectorKind: connectorKindFromToolName(name, [...input.connectedProviders]),
        readOnly,
        rules,
      })
    )
      return { reason: BLOCKED_TOOL_REFUSAL };
    const unattended = await unattendedMemoryWrite({
      trigger: input.trigger?.(call.runId) ?? "user",
      toolName: name,
      args: call.args,
      readExternalText: async () =>
        input.readExternalText?.(call.runId) === true ||
        runHasReadExternalText(input.prisma, { runId: call.runId, threadId: input.threadId }),
    });
    if (unattended && "refusal" in unattended) return { reason: unattended.refusal };
    const refusal = await runToolChecks({
      readAccountSpend: input.readAccountSpend,
      prisma: input.prisma,
      spaceId: input.spaceId,
      userId: input.userId,
      threadId: input.threadId,
      runId: call.runId,
      toolName: name,
      args: call.args,
      route: input.route(name),
      graphical: input.graphical,
    });
    return refusal ? { reason: refusal } : undefined;
  };
}

/**
 * Records a run that crossed its cost or time limit on its run row. The model writes the run's
 * last answer itself; only a run aborted after that gets the plain stop reply in the conversation.
 */
export function recordRunLimit(
  deps: Pick<RunProjectionDeps, "prisma" | "events">,
  key: { spaceId: string; threadId: string; botId: string },
): (fact: RunLimitFact) => void {
  return (fact) => {
    void (async () => {
      const run = await deps.prisma.run.findFirst({
        where: { id: fact.runId, threadId: key.threadId, botId: key.botId },
        select: { trigger: true },
      });
      if (!run) return;
      await deps.prisma.run.updateMany({
        where: { id: fact.runId, threadId: key.threadId, botId: key.botId },
        data: { stopKind: fact.limit satisfies RunBudgetLimit },
      });
      if (!fact.aborted) return;
      await publishMessage(deps, { ...key, id: fact.runId, trigger: run.trigger }, "bot", [
        { kind: "text", text: RUN_LIMIT_ABORT_TEXT },
      ]);
    })().catch((error) =>
      getLogger().warn("run limit not recorded", { runId: fact.runId, error: String(error) }),
    );
  };
}
