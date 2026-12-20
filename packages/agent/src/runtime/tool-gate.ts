import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  BLOCKED_TOOL_REFUSAL,
  blockedToolEffect,
  connectorKindFromToolName,
  toolReadsExternalText,
  unattendedMemoryWrite,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import type { ToolBlock, ToolCallFacts } from "./guardrails.js";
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
