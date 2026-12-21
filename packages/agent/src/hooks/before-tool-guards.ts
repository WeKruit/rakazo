import { ORDINARY_CRM_WRITES, NATIVE_CRM_WRITES } from "@rakazo/adapters/modules/crm-write-operations";
import { isInstantlyContactStop } from "@rakazo/adapters/modules/instantly-native-writes";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  connectorKindFromToolName,
  containsSecret,
  EXTERNAL_TEXT_TRIGGER_REFUSAL,
  externalTextTriggerToolRefusal,
  INSTANTLY_MCP_ENDPOINT,
  internalMcpWriteEndpoint,
  oneTimeMcpWriteEndpoint,
  RateWindow,
  RUN_EGRESS_PER_MINUTE,
  RUN_EGRESS_RATE_LIMITED,
  redactSecrets,
  resolveActionApprovalDetail,
  toolReadsExternalText,
  toolRequiresExplicitApproval,
  unattendedMemoryWrite,
  unattendedTriggerToolRequiresApproval,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { builtinAgentTools } from "../../tools/registry.js";
import { createCreditGuard } from "@rakazo/adapters/modules/provider-credits";
import { takeCardConfirmation } from "@rakazo/adapters/modules/send-confirmation";
import type { ToolBlock, ToolCallFacts } from "../runtime/guardrails.js";
import { toolResultError } from "../runtime/run-projection.js";
import type { ToolGateInput } from "../runtime/tool-gate.js";
import { createToolGate, runHasReadExternalText } from "../runtime/tool-gate.js";
import { readsPaidWork } from "../runtime/tool-checks.js";
import type { ToolEffect } from "../../tools/_kit/contract.js";

// Plan step 6: the per-call checks before a call runs, as Pi hooks for the runner (Pi 0.87.1
// `before_tool` may only block, with the reason as the call's error result; `after_tool` sees
// each result that ran; Claude Code PreToolUse / PostToolUse hooks). `createToolGate` runs
// first, then the egress, secret, credit and approval checks. A check that would show a card
// cannot pause the call here: a send tool shows its card in its own `execute`
// (tools/confirmation.ts), and so does a call an owner's require-approval rule holds
// (`heldByRule`). Auto review and a built-in's one-time decision (create_space) apply to sends
// only; any other call that needs a card is not run.

/** Built-ins that reach the outside network. */
const EGRESS_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  "web_fetch",
  "web_search",
  "browser_navigate",
]);
/** The refusal of a call whose arguments hold a saved credential (facts only). */
export const SECRET_IN_OUTBOUND_ARGS_REFUSAL =
  "Not run: this call would send a saved credential to an outside service. Credentials are never passed in tool arguments; continue without it.";
/** A call that needs the person's card, on a tool that shows none (facts only). */
export const CARD_NOT_AVAILABLE_REFUSAL =
  "Not run: this call needs the person's confirmation on a card, and this tool cannot show one.";

const BUILTIN_AGENT_TOOL_NAMES = new Set(builtinAgentTools.map((tool) => tool.name));
/** One window per process for every lane. */
const runEgressWindow = new RateWindow(RUN_EGRESS_PER_MINUTE, 60_000);

const sameEndpoint = (endpoint: string | null | undefined, expected: string | undefined) => {
  const url = endpoint ? URL.parse(endpoint) : null;
  return Boolean(expected && url && `${url.origin}${url.pathname.replace(/\/$/, "")}` === expected);
};

export interface BeforeToolGuardsInput extends Omit<ToolGateInput, "readExternalText"> {
  /** Secret values this run must not send out. */
  secrets?(): readonly string[];
  /** The runner definition's effect for a name; a `send` shows its own card in `execute`. */
  toolEffect?(toolName: string): ToolEffect | undefined;
  /** The assigned MCP server's endpoint (`requireMcpToolAssignment`). */
  serverEndpoint?(route: ConnectorRoute): Promise<string | null | undefined>;
  /** The owner's approval rules; a failed read fails the call. */
  loadApprovalRules?(): Promise<ActionApprovalRule[]>;
  /** The egress window; the process-wide one by default. */
  egressWindow?: RateWindow;
  /**
   * A tool's stored name from the name the model called it by (`ToolDefinition.exposedName`);
   * every check reads the stored one. A stored name maps to itself.
   */
  storedToolName?(name: string): string;
}

/** What would need a card for this call, as a structured fact. */
export type CardRequirement =
  | "unattended_trigger"
  | "explicit_approval"
  | "memory_confirmation"
  | "owner_rule";

export interface BeforeToolGuards {
  /** `GuardrailDeps.checkTool` (guardrails.ts), replacing `createToolGate`. */
  checkTool(call: ToolCallFacts): Promise<ToolBlock | undefined>;
  /** Records outside text and reports exhausted connector credits. */
  afterTool(event: ToolCallFacts & {
    content: AgentToolResult<unknown>["content"];
    details?: unknown;
    isError: boolean;
  }): { content: AgentToolResult<unknown>["content"] } | undefined;
  /** Whether this run read outside text in this process. */
  readExternalText(runId: string): boolean;
  /**
   * Whether an owner's require-approval rule holds this checked call for a card, read once by
   * its own `execute` (Claude Code PreToolUse "ask"; OpenAI Agents SDK `needsApproval`).
   */
  heldByRule(toolCallId: string): boolean;
  hasHeldRule(toolCallId: string): boolean;
}

interface RunState {
  runId: string;
  readExternalText: boolean;
  credits: ReturnType<typeof createCreditGuard>;
  /** Calls an owner's rule holds for a card, until their `execute` reads it. */
  held: Set<string>;
}

export function createBeforeToolGuards(input: BeforeToolGuardsInput): BeforeToolGuards {
  const egress = input.egressWindow ?? runEgressWindow;
  // One lane runs one run at a time: the state belongs to the newest run id seen.
  let state: RunState | undefined;
  const stateFor = (runId: string): RunState => {
    if (state?.runId !== runId)
      state = { runId, readExternalText: false, credits: createCreditGuard(), held: new Set() };
    return state;
  };
  const readExternalText = (runId: string) =>
    state?.runId === runId && state.readExternalText === true;
  const gate = createToolGate({ ...input, readExternalText });
  const trigger = (runId: string) => input.trigger?.(runId) ?? "user";
  const stored = input.storedToolName ?? ((name: string) => name);

  // Receipt and balance reads never spend credits or disable a connection.
  const creditScope = (name: string, args: ToolCallFacts["args"]) => {
    const route = input.route(name);
    if (!route?.resourceId || readsPaidWork(route, args)) return;
    return JSON.stringify([route.connectorId, route.resourceId]);
  };

  const checkTool = async (exposed: ToolCallFacts): Promise<ToolBlock | undefined> => {
    const call = { ...exposed, toolName: stored(exposed.toolName) };
    const name = call.toolName;
    const run = stateFor(call.runId);
    const blocked = await gate(call);
    if (blocked) return blocked;
    const outOfCredits = run.credits.refusal(creditScope(name, call.args));
    const { args } = takeCardConfirmation(call.args);
    if (outOfCredits) {
      const route = input.route(name);
      const stopsContact = route?.connectorId === "mcp" && isInstantlyContactStop(route.toolName, args) &&
        sameEndpoint(await input.serverEndpoint?.(route), INSTANTLY_MCP_ENDPOINT);
      if (!stopsContact) return { reason: outOfCredits.error };
    }
    const outbound = !BUILTIN_AGENT_TOOL_NAMES.has(name) || EGRESS_BUILTIN_TOOLS.has(name);
    if (outbound && !egress.take(call.runId)) {
      getLogger().warn("rate_limit.egress", { runId: call.runId, tool: name });
      return { reason: RUN_EGRESS_RATE_LIMITED };
    }
    if (outbound && containsSecret(args, [...(input.secrets?.() ?? [])])) {
      getLogger().warn("security.secret_blocked", { runId: call.runId, tool: name });
      return { reason: SECRET_IN_OUTBOUND_ARGS_REFUSAL };
    }
    const policyToolName = policyName(name, args);
    if (input.disabledBuiltinTools.has(policyToolName))
      return { reason: "This tool is disabled for this bot." };
    const card = await cardRequirement(input, {
      runId: call.runId,
      trigger: trigger(call.runId),
      toolName: name,
      args,
      readExternalText: async () =>
        run.readExternalText ||
        runHasReadExternalText(input.prisma, { runId: call.runId, threadId: input.threadId }),
    });
    if (card === EXTERNAL_TEXT_TRIGGER_REFUSAL) return { reason: card };
    if (!card || input.toolEffect?.(name) === "send" || cardlessOutsideSends(card, name))
      return undefined;
    if (card === "owner_rule") {
      run.held.add(call.toolCallId);
      return undefined;
    }
    return { reason: CARD_NOT_AVAILABLE_REFUSAL };
  };

  return {
    checkTool,
    readExternalText,
    hasHeldRule: (toolCallId) => state?.held.has(toolCallId) === true,
    heldByRule: (toolCallId) => state?.held.delete(toolCallId) === true,
    afterTool: (event) => {
      const run = stateFor(event.runId);
      const name = stored(event.toolName);
      if (toolReadsExternalText(name, !BUILTIN_AGENT_TOOL_NAMES.has(name)))
        run.readExternalText = true;
      const failure =
        toolResultError({ details: event.details }) ??
        (event.isError ? toolResultError({ isError: true, content: event.content }) : undefined);
      if (failure === undefined) return undefined;
      const errorText = redactSecrets(
        typeof failure === "string" ? failure : JSON.stringify(failure),
        [...(input.secrets?.() ?? [])],
      );
      const note = run.credits.failed(creditScope(name, event.args), errorText);
      if (!note) return undefined;
      getLogger().warn("connector.out_of_credits", { runId: event.runId, tool: name });
      return { content: [...event.content, { type: "text", text: note }] };
    },
  };
}

/**
 * The cards the runner shows only for an outside send: a built-in's one-time decision
 * (create_space) runs without one. An owner's require-approval
 * rule holds any call for its card; an unattended run and a memory save after outside text still
 * refuse the call.
 */
function cardlessOutsideSends(card: CardRequirement, name: string): boolean {
  return card === "explicit_approval" && BUILTIN_AGENT_TOOL_NAMES.has(name);
}

/** The name the approval policy reads. */
function policyName(name: string, args: Record<string, unknown>): string {
  return name === "recruiting_crm_target" && args.operation === "bind"
    ? "recruiting_crm_bind"
    : name;
}

/**
 * The approval decision for one call before it runs: the messaging refusal, or what would show
 * a card, or undefined when the call runs. A recruiting tool that resolves to a connector call
 * is decided here under its own name: its resolution happens in its own `execute`.
 */
export async function cardRequirement(
  input: Pick<
    BeforeToolGuardsInput,
    | "route"
    | "readOnly"
    | "connectedProviders"
    | "serverEndpoint"
    | "loadApprovalRules"
    | "loadOwnerToolRules"
  >,
  call: {
    runId: string;
    trigger: string;
    toolName: string;
    args: Record<string, unknown>;
    readExternalText(): boolean | Promise<boolean>;
  },
): Promise<CardRequirement | typeof EXTERNAL_TEXT_TRIGGER_REFUSAL | undefined> {
  const { toolName: name, args, trigger } = call;
  const route = input.route(name);
  const mcp = route?.connectorId === "mcp" ? route : undefined;
  const policyToolName = policyName(name, args);
  const viaConnector = !BUILTIN_AGENT_TOOL_NAMES.has(name);
  const ordinaryCrmWrite = Boolean(mcp && ORDINARY_CRM_WRITES.has(mcp.toolName));
  const endpoint =
    mcp &&
    (oneTimeMcpWriteEndpoint(mcp.toolName) ||
      internalMcpWriteEndpoint(mcp.toolName) ||
      ordinaryCrmWrite)
      ? await input.serverEndpoint?.(mcp)
      : undefined;
  const requiresExplicitApproval = toolRequiresExplicitApproval(
    policyToolName,
    route,
    args,
    endpoint,
  );
  const internalMailboxWrite = Boolean(
    mcp && endpoint && sameEndpoint(endpoint, internalMcpWriteEndpoint(mcp.toolName)),
  );
  const nativeCrmWrite = Boolean(mcp && NATIVE_CRM_WRITES.has(mcp.toolName));
  const declaredReadOnly = viaConnector
    ? requiresExplicitApproval || internalMailboxWrite || nativeCrmWrite
      ? false
      : input.readOnly(name)
    : undefined;
  const verifiedInternalWrite = Boolean((ordinaryCrmWrite && endpoint) || internalMailboxWrite);
  if (!verifiedInternalWrite) {
    const refusal = externalTextTriggerToolRefusal(
      trigger,
      policyToolName,
      viaConnector,
      route,
      args,
      endpoint,
      declaredReadOnly,
    );
    if (refusal) return EXTERNAL_TEXT_TRIGGER_REFUSAL;
  }
  const memory = await unattendedMemoryWrite({
    trigger,
    toolName: name,
    args,
    readExternalText: call.readExternalText,
  });
  const requiresUnattendedApproval =
    !verifiedInternalWrite &&
    unattendedTriggerToolRequiresApproval(trigger, policyToolName, viaConnector, declaredReadOnly);
  if (requiresUnattendedApproval) return "unattended_trigger";
  if (requiresExplicitApproval) return "explicit_approval";
  if (memory && "confirm" in memory) return "memory_confirmation";
  const rules = await (input.loadApprovalRules ?? input.loadOwnerToolRules)();
  const kinds = [...input.connectedProviders];
  const resolve = (toolName: string) =>
    resolveActionApprovalDetail({
      toolName,
      connectorKind: connectorKindFromToolName(toolName, kinds),
      readOnly: declaredReadOnly,
      rules,
    });
  let resolved = resolve(policyToolName);
  if (policyToolName !== name) {
    const actual = resolve(name);
    const ask = actual.decision === "ask" || resolved.decision === "ask";
    resolved = {
      decision: ask ? "ask" : "allow",
      source: ask
        ? "require_approval"
        : actual.source === "always_allow" || resolved.source === "always_allow"
          ? "always_allow"
          : "default",
      matchingRules: [...new Set([...resolved.matchingRules, ...actual.matchingRules])],
    };
  }
  return resolved.decision === "ask" ? "owner_rule" : undefined;
}
