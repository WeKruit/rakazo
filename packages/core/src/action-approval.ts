import type { ActionApprovalRule as StoredActionApprovalRule } from "@rakazo/contracts";
import { isSkillFilePath } from "./agent-skill.js";
import { isAutomationRunTrigger } from "./run-state.js";

const APPROVAL_EXEMPT_TOOLS = new Set([
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "list_files",
  "read_file",
  "artifact_read",
  "read_history",
  "search_history",
  "write_file",
  "shell",
  "open_path",
  "launch_app",
  "memory",
  "request_takeover",
  "request_secret",
  "spawn_bot",
  "schedule_create",
  "schedule_list",
  "schedule_cancel",
]);

const APPROVAL_REQUIRED_BUILTIN_TOOLS = new Set([
  "destination.write",
  "delete_bot",
  "archive_bot",
  "secret_request",
  "forget_secret",
  "allow_computer_site",
  "cloud_agent_launch",
  "cloud_agent_reply",
  "cloud_agent_cancel",
]);
const EXPLICIT_APPROVAL_BUILTIN_TOOLS = new Set(["create_space"]);
/**
 * Tools that no longer exist. Older conversations still hold their approval cards: one still
 * waiting can only be declined, and one already approved is closed instead of replayed.
 */
export const RETIRED_APPROVAL_KINDS: ReadonlySet<string> = new Set(["recruiting_request_approval"]);
// Lead enrollment may start an already-active campaign; it needs the same
// one-time human decision as a direct reply or campaign activation.
const EXPLICIT_APPROVAL_MCP_OPERATIONS = new Set([
  "reply_to_email",
  "create_lead",
  "add_leads_to_campaign_or_list_bulk",
  "activate_campaign",
  "native_instantly_activate_campaign",
  "native_instantly_reply_to_email",
]);
// Canonical actions in Composio's Gmail and Google Calendar toolkit catalogs.
const EXPLICIT_APPROVAL_COMPOSIO_OPERATIONS = new Set([
  "GMAIL_SEND_EMAIL",
  "GMAIL_SEND_DRAFT",
  "GMAIL_FORWARD_MESSAGE",
  "GMAIL_REPLY_TO_THREAD",
  "GOOGLECALENDAR_CREATE_EVENT",
  "GOOGLECALENDAR_UPDATE_EVENT",
  "GOOGLECALENDAR_PATCH_EVENT",
  "GOOGLECALENDAR_DELETE_EVENT",
  "GOOGLECALENDAR_EVENTS_MOVE",
  "GOOGLECALENDAR_QUICK_ADD",
  "GOOGLECALENDAR_REMOVE_ATTENDEE",
  "GOOGLECALENDAR_EVENTS_IMPORT",
]);

const GOOGLE_MCP_GMAIL_WRITES = new Set([
  "create_draft",
  "label_message",
  "label_thread",
  "unlabel_message",
  "unlabel_thread",
]);
export const GMAIL_MCP_ENDPOINT = "https://gmailmcp.googleapis.com/mcp/v1";
/** Mail the recruiting agents read. */
export const GMAIL_READ_TOOLS = ["get_message", "get_thread", "search_threads"];
/** Outreach and Scheduling also keep drafts, and Outreach sends each email after its card. */
export const GMAIL_DRAFT_TOOLS = [...GMAIL_READ_TOOLS, "list_drafts", "get_draft", "create_draft"];
/** Gmail sends from the recruiter's own mailbox: each one is confirmed on its own card. */
export const GMAIL_SEND_TOOLS = ["send_message", "reply", "forward"] as const;
const GOOGLE_MCP_GMAIL_SENDS = new Set<string>(GMAIL_SEND_TOOLS);
const GOOGLE_MCP_CALENDAR_WRITES = new Set([
  "create_event",
  "update_event",
  "delete_event",
  "respond_to_event",
]);
const CAL_MCP_BOOKING_WRITES = new Set([
  "create_booking",
  "reschedule_booking",
  "cancel_booking",
  "confirm_booking",
  "add_booking_attendee",
]);

/** Native non-sending mailbox writes; the executor must verify the assigned official endpoint. */
export const INSTANTLY_MCP_ENDPOINT = "https://mcp.instantly.ai/mcp";

/** Instantly writes that never send: draft campaigns, enrolling leads into draft/paused campaigns, interest, pause. */
const INSTANTLY_NATIVE_INTERNAL_WRITES = new Set([
  "native_instantly_ensure_sender",
  "native_instantly_create_campaign",
  "native_instantly_create_role_draft",
  "native_instantly_update_role_draft",
  "native_instantly_clone_role_draft",
  "native_instantly_ensure_role_campaign",
  "native_instantly_add_leads",
  "native_instantly_add_shortlist_leads",
  "native_instantly_update_lead_interest",
  "native_instantly_pause_campaign",
]);

export function internalMcpWriteEndpoint(toolName: string): string | undefined {
  if (
    GOOGLE_MCP_GMAIL_WRITES.has(toolName) ||
    (toolName.startsWith("gmail.") && GOOGLE_MCP_GMAIL_WRITES.has(toolName.slice(6)))
  )
    return GMAIL_MCP_ENDPOINT;
  if (INSTANTLY_NATIVE_INTERNAL_WRITES.has(toolName)) return INSTANTLY_MCP_ENDPOINT;
  return undefined;
}

/** Native MCP writes requiring a one-time decision at their exact official endpoint. */
export function oneTimeMcpWriteEndpoint(toolName: string): string | undefined {
  if (
    GOOGLE_MCP_CALENDAR_WRITES.has(toolName) ||
    (toolName.startsWith("calendar.") && GOOGLE_MCP_CALENDAR_WRITES.has(toolName.slice(9)))
  )
    return "https://calendarmcp.googleapis.com/mcp/v1";
  if (CAL_MCP_BOOKING_WRITES.has(toolName)) return "https://mcp.cal.com/mcp";
  if (
    GOOGLE_MCP_GMAIL_SENDS.has(toolName) ||
    (toolName.startsWith("gmail.") && GOOGLE_MCP_GMAIL_SENDS.has(toolName.slice(6)))
  )
    return GMAIL_MCP_ENDPOINT;
  return undefined;
}

const UNATTENDED_SAFE_BUILTIN_TOOLS = new Set([
  "recruiting_candidates",
  "recruiting_crm_target",
  "recruiting_crm_bind",
  "recruiting_crm_import",
  "recruiting_role",
  "recruiting_feedback",
  "recruiting_reminders",
  "recruiting_notes",
  "recruiting_profiles",
  "recruiting_shortlist",
  "recruiting_research",
  "memory",
  "write_file",
  "browser_snapshot",
  "cloud_agent_status",
  "computer_observe",
  "list_files",
  "list_secrets",
  "read_file",
  "artifact_read",
  "recall_memory",
  "request_takeover",
  "task_catalog",
  "wait_for_work",
  "schedule_list",
  "web_fetch",
  "web_search",
]);

const READ_ONLY_CONNECTOR_PATTERN = /(^|_)(get|list|search|find|read)(_|$)/i;
const MUTATING_CONNECTOR_PATTERN =
  /(^|_)(accept|add|approve|archive|assign|buy|cancel|charge|checkout|close|commit|copy|create|delete|deploy|disable|enable|execute|forward|grant|invite|link|mark|merge|modify|move|patch|pay|post|publish|purchase|put|register|reject|remove|rename|replace|reply|reset|revoke|run|schedule|send|set|share|start|stop|submit|subscribe|trigger|unassign|unlink|unsubscribe|update|upload|upsert|write)(_|$)/i;
const COMPOUND_CONNECTOR_ACTION_PATTERN = /_(and|or|then)_/i;

const EMAIL_CONNECTOR_SLUGS = new Set(["gmail", "outlook", "microsoft_outlook"]);
const PURCHASE_CONNECTOR_SLUGS = new Set(["stripe", "shopify", "paypal", "square"]);

export type ActionApprovalRule = Pick<
  StoredActionApprovalRule,
  "effect" | "matchKind" | "matchValue"
>;

export function connectorKindFromToolName(toolName: string, connectorKinds: string[] = []): string {
  const normalizedTool = toolName.toLowerCase();
  const matched = connectorKinds
    .map((kind) => kind.toLowerCase())
    .filter((kind) => normalizedTool === kind || normalizedTool.startsWith(`${kind}_`))
    .sort((left, right) => right.length - left.length)[0];
  if (matched) return matched;
  const [segment] = toolName.split("_");
  return (segment ?? toolName).toLowerCase();
}

/**
 * `readOnly` is the connector tool's declared effect (for installed APIs, derived from the stored
 * HTTP method and read-only flag). A declared write always needs approval. A declared read never
 * relaxes the name check: the provider chooses both the name and the hint.
 */
export function connectorToolRequiresApproval(toolName: string, readOnly?: boolean): boolean {
  if (readOnly === false) return true;
  if (MUTATING_CONNECTOR_PATTERN.test(toolName)) return true;
  if (COMPOUND_CONNECTOR_ACTION_PATTERN.test(toolName)) return true;
  return !READ_ONLY_CONNECTOR_PATTERN.test(toolName);
}

export function toolRequiresApproval(
  toolName: string,
  viaConnector: boolean,
  readOnly?: boolean,
): boolean {
  if (APPROVAL_EXEMPT_TOOLS.has(toolName)) return false;
  if (toolRequiresExplicitApproval(toolName)) return true;
  if (APPROVAL_REQUIRED_BUILTIN_TOOLS.has(toolName)) return true;
  if (viaConnector) return connectorToolRequiresApproval(toolName, readOnly);
  return false;
}

/**
 * The recruiter's typed answer to an open-role card is that card's answer: the agent quotes the
 * words that say to open it (recruiter_asked), and the quote must be in their message. The agent
 * reads the words; this checks only that the quote is theirs (OpenAI Agents SDK: needsApproval
 * decided from the call's arguments and context). The caller also checks that a card was shown.
 */
export function recruiterAskedToOpenRole(
  args: Record<string, unknown>,
  messageText: string | undefined,
): boolean {
  const squash = (text: string) => text.replace(/\s+/g, " ").trim();
  const quote = typeof args.recruiter_asked === "string" ? squash(args.recruiter_asked) : "";
  return (
    typeof args.new_role === "string" &&
    quote.length > 0 &&
    Boolean(messageText && squash(messageText).includes(quote))
  );
}

/** These actions require a one-time human decision, without auto-review or permanent allowance. */
export function toolRequiresExplicitApproval(
  toolName: string,
  route?: { connectorId: string; toolName: string },
  args?: Record<string, unknown>,
  serverEndpoint?: string | null,
): boolean {
  if (
    route?.connectorId === "mcp" &&
    route.toolName === "native_instantly_ensure_sender" &&
    (args?.operation === "confirm" || args?.operation === "select")
  )
    return true;
  // Opening a role is the recruiter's decision: the card pauses the call and their tap is its result.
  if (toolName === "delegate_work" && typeof args?.new_role === "string" && args.new_role.trim())
    return true;
  if (
    EXPLICIT_APPROVAL_BUILTIN_TOOLS.has(toolName) ||
    (route?.connectorId === "mcp" && EXPLICIT_APPROVAL_MCP_OPERATIONS.has(route.toolName))
  )
    return true;
  if (route?.connectorId === "mcp" && serverEndpoint) {
    try {
      const url = new URL(serverEndpoint);
      if (
        `${url.origin}${url.pathname.replace(/\/$/, "")}` ===
        oneTimeMcpWriteEndpoint(route.toolName)
      )
        return true;
    } catch {
      /* A malformed endpoint cannot identify the official service. */
    }
  }
  if (route?.connectorId !== "composio") return false;
  const operation = route.toolName.toUpperCase();
  if (EXPLICIT_APPROVAL_COMPOSIO_OPERATIONS.has(operation)) return true;
  if (operation !== "COMPOSIO_MULTI_EXECUTE_TOOL" || !Array.isArray(args?.tools)) return false;
  return args.tools.some((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const call = item as Record<string, unknown>;
    return (
      typeof call.tool_slug === "string" &&
      toolRequiresExplicitApproval(
        toolName,
        { ...route, toolName: call.tool_slug },
        call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
          ? (call.arguments as Record<string, unknown>)
          : undefined,
      )
    );
  });
}

/** Webhooks may inspect and save native internal state; other side effects still need the owner. */
export function unattendedTriggerToolRequiresApproval(
  trigger: string,
  toolName: string,
  viaConnector: boolean,
  readOnly?: boolean,
): boolean {
  if (trigger !== "webhook") return false;
  return viaConnector
    ? connectorToolRequiresApproval(toolName, readOnly)
    : !UNATTENDED_SAFE_BUILTIN_TOOLS.has(toolName);
}

/** Runs opened by external text: a messaging channel or inbound conversation, not a person here. */
const EXTERNAL_TEXT_TRIGGERS = new Set(["messaging"]);
// Outbound sends and record mutations with no undo. Reads and drafts stay available.
const IRREVERSIBLE_CONNECTOR_PATTERN =
  /(^|_)(send|reply|forward|post|publish|delete|cancel|pay|charge|purchase|buy|invite|submit|activate|enroll|unsubscribe)(_|$)|send.*mail|gmail_send|outlook_send/i;

export const EXTERNAL_TEXT_TRIGGER_REFUSAL =
  "This conversation was opened by an external message, so sending or changing records is not allowed from it. The draft was prepared; a human must review and send it from an attended conversation.";

/**
 * A run triggered by external text (a messaging channel, an inbound email) may read and draft, but
 * must not send or irreversibly change records, even through an approval card: the only person who
 * could answer that card is not the one who wrote the triggering text. Returns the refusal to show
 * the model, or undefined when the tool stays available (possibly behind the usual approval).
 */
export function externalTextTriggerToolRefusal(
  trigger: string,
  toolName: string,
  viaConnector: boolean,
  route?: { connectorId: string; toolName: string },
  args?: Record<string, unknown>,
  serverEndpoint?: string | null,
  readOnly?: boolean,
): string | undefined {
  if (!EXTERNAL_TEXT_TRIGGERS.has(trigger)) return undefined;
  if (toolRequiresExplicitApproval(toolName, route, args, serverEndpoint))
    return EXTERNAL_TEXT_TRIGGER_REFUSAL;
  if (!viaConnector || readOnly === true) return undefined;
  const operation = route?.toolName ?? toolName;
  return IRREVERSIBLE_CONNECTOR_PATTERN.test(operation) ||
    IRREVERSIBLE_CONNECTOR_PATTERN.test(toolName)
    ? EXTERNAL_TEXT_TRIGGER_REFUSAL
    : undefined;
}

/** Triggers whose prompt itself carries external text: a webhook payload or an inbound message. */
const EXTERNAL_PROMPT_TRIGGERS = new Set(["webhook", "messaging"]);
// Runs that answer in the recruiter's own conversation, where a card is seen: a candidate's reply
// woke it there. Background work (research, routines) has nobody at its card, so it is refused.
const CONVERSATION_TRIGGERS = new Set(["recruiting_checkin"]);
// Built-ins whose results can carry email, page, file, provider or screen text. Every connector
// tool counts as well, since its results come from outside.
const EXTERNAL_TEXT_BUILTIN_TOOLS = new Set([
  "web_fetch",
  "web_search",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "computer_observe",
  "computer_act",
  "shell",
  "read_file",
  "artifact_read",
  "read_history",
  "search_history",
  "recruiting_candidates",
  "recruiting_profiles",
  "recruiting_scheduling",
  "cloud_agent_status",
]);

export const UNATTENDED_MEMORY_WRITE_REFUSAL =
  "Nothing was saved. This run was started by an outside message or webhook, so it cannot change memory, preferences or skills.";

/**
 * Whether a call writes durable memory or a skill, which a later run follows: any memory command
 * but view and search, and a SKILL.md written with write_file, which is saved as a skill.
 */
function writesDurableMemory(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName === "memory") return args.command !== "view" && args.command !== "search";
  return (
    toolName === "write_file" &&
    typeof args.path === "string" &&
    typeof args.artifactId !== "string" &&
    isSkillFilePath(args.path)
  );
}

export function toolReadsExternalText(toolName: string, viaConnector: boolean): boolean {
  return viaConnector || EXTERNAL_TEXT_BUILTIN_TOOLS.has(toolName);
}

/**
 * A run no person started (routine, webhook, tickets, research wake, reply check-in, peer message
 * or external message) must not save memory, preferences or skills on its own once it has read
 * external text: that text could otherwise instruct every later run. After such a read a run in the
 * recruiter's conversation saves only on the user's own card (the user's choice, 11-27); any other
 * unattended run, and a run whose very prompt is outside text (webhook, messaging), is refused. Business records stay autonomous.
 * `readExternalText` is only consulted for an unattended durable-memory write.
 */
export async function unattendedMemoryWrite(input: {
  trigger: string;
  toolName: string;
  args: Record<string, unknown>;
  readExternalText: () => boolean | Promise<boolean>;
}): Promise<{ refusal: string } | { confirm: true } | undefined> {
  if (!isAutomationRunTrigger(input.trigger) && !EXTERNAL_TEXT_TRIGGERS.has(input.trigger))
    return undefined;
  // A teammate handoff carries a person's request on (e.g. Sourcer saving the recruiter's
  // stated preference after reading results), so it keeps the attended run's memory rights.
  if (input.trigger === "bot_message") return undefined;
  if (!writesDurableMemory(input.toolName, input.args)) return undefined;
  if (EXTERNAL_PROMPT_TRIGGERS.has(input.trigger))
    return { refusal: UNATTENDED_MEMORY_WRITE_REFUSAL };
  if (!(await input.readExternalText())) return undefined;
  return CONVERSATION_TRIGGERS.has(input.trigger)
    ? { confirm: true }
    : { refusal: UNATTENDED_MEMORY_WRITE_REFUSAL };
}

function categoryMatches(
  category: string,
  toolName: string,
  connectorKind: string,
  readOnly: boolean | undefined,
): boolean {
  const normalized = category.toLowerCase();
  const consequential = connectorToolRequiresApproval(toolName, readOnly);
  if (normalized === "email") {
    if (EMAIL_CONNECTOR_SLUGS.has(connectorKind.toLowerCase())) return consequential;
    return consequential && /send.*mail|gmail_send|outlook_send/i.test(toolName);
  }
  if (normalized === "purchase") {
    if (PURCHASE_CONNECTOR_SLUGS.has(connectorKind.toLowerCase())) return consequential;
    return consequential && /purchase|pay_|charge|checkout|buy_/i.test(toolName);
  }
  return false;
}

function ruleMatches(
  rule: ActionApprovalRule,
  toolName: string,
  connectorKind: string,
  readOnly: boolean | undefined,
): boolean {
  const value = rule.matchValue.toLowerCase();
  switch (rule.matchKind) {
    case "tool":
      return toolName.toLowerCase() === value;
    case "connector":
      return connectorKind.toLowerCase() === value;
    case "category":
      return categoryMatches(rule.matchValue, toolName, connectorKind, readOnly);
    default:
      return false;
  }
}

function ruleSpecificity(rule: ActionApprovalRule): number {
  switch (rule.matchKind) {
    case "tool":
      return 3;
    case "connector":
      return 2;
    case "category":
      return 1;
    default:
      return 0;
  }
}

/** "block" refuses the call; "hide" also leaves the tool out of the list the model sees. */
const TOOL_BLOCK_EFFECTS = new Set(["block", "hide"]);

export const BLOCKED_TOOL_REFUSAL =
  "The owner of this workspace has turned this tool off, so it was not run.";

/**
 * The owner's block or hide rule for this tool, if any. Unlike allow and ask, a block or hide
 * rule wins at every match level: turning a connector off also turns off each of its tools.
 */
export function blockedToolEffect(input: {
  toolName: string;
  connectorKind?: string;
  readOnly?: boolean;
  rules: ActionApprovalRule[];
}): "block" | "hide" | undefined {
  const connectorKind = input.connectorKind ?? connectorKindFromToolName(input.toolName);
  const matching = input.rules.filter(
    (rule) =>
      TOOL_BLOCK_EFFECTS.has(rule.effect) &&
      ruleMatches(rule, input.toolName, connectorKind, input.readOnly),
  );
  if (matching.some((rule) => rule.effect === "hide")) return "hide";
  return matching.length ? "block" : undefined;
}

/** Leave hidden tools out of the list the model is given. */
export function withoutHiddenTools<T extends { name: string }>(
  tools: T[],
  rules: ActionApprovalRule[],
  connectorKinds: string[] = [],
): T[] {
  if (!rules.some((rule) => rule.effect === "hide")) return tools;
  return tools.filter(
    (tool) =>
      blockedToolEffect({
        toolName: tool.name,
        connectorKind: connectorKindFromToolName(tool.name, connectorKinds),
        rules,
      }) !== "hide",
  );
}

export type ActionApprovalSource = "require_approval" | "always_allow" | "default";

export type ActionApprovalResolved = {
  decision: "ask" | "allow";
  source: ActionApprovalSource;
  matchingRules: ActionApprovalRule[];
};

/** Deterministic rule resolution. Always-allow and require-approval both beat the default. */
export function resolveActionApprovalDetail(input: {
  toolName: string;
  connectorKind?: string;
  readOnly?: boolean;
  rules: ActionApprovalRule[];
}): ActionApprovalResolved {
  const connectorKind = input.connectorKind ?? connectorKindFromToolName(input.toolName);
  const matchingRules = input.rules.filter(
    (rule) =>
      !TOOL_BLOCK_EFFECTS.has(rule.effect) &&
      ruleMatches(rule, input.toolName, connectorKind, input.readOnly),
  );
  if (matchingRules.length === 0) {
    return { decision: "allow", source: "default", matchingRules };
  }

  const highestSpecificity = Math.max(...matchingRules.map(ruleSpecificity));
  const winners = matchingRules.filter((rule) => ruleSpecificity(rule) === highestSpecificity);
  if (winners.some((rule) => rule.effect === "require_approval")) {
    return { decision: "ask", source: "require_approval", matchingRules };
  }
  return { decision: "allow", source: "always_allow", matchingRules };
}

export function resolveActionApproval(input: {
  toolName: string;
  connectorKind?: string;
  readOnly?: boolean;
  rules: ActionApprovalRule[];
}): "ask" | "allow" {
  return resolveActionApprovalDetail(input).decision;
}

export type AutoReviewJudgeDecision = "pass" | "ask" | "error";

/**
 * Pure combiner for Auto Review after rule resolution.
 * Rules win: require_approval asks, always_allow runs. Only the default path may call a judge.
 * The judge only escalates to ask; it never silent-denies.
 */
export function planActionGate(input: {
  resolved: ActionApprovalResolved;
  consequential: boolean;
  autoReviewEnabled: boolean;
  checkerConfigured: boolean;
}): "ask" | "allow" | "judge" {
  if (input.resolved.decision === "ask") return "ask";
  if (input.resolved.source === "always_allow") return "allow";
  if (
    input.consequential &&
    input.autoReviewEnabled &&
    input.checkerConfigured &&
    input.resolved.source === "default"
  ) {
    return "judge";
  }
  return "allow";
}

/** Map a judge outcome onto ask/allow. Errors fail closed on consequential tools. */
export function applyJudgeDecision(input: {
  decision: AutoReviewJudgeDecision;
  consequential: boolean;
}): "ask" | "allow" {
  if (input.decision === "pass") return "allow";
  if (input.decision === "ask") return "ask";
  return input.consequential ? "ask" : "allow";
}

export function isSecretAskBlock(block: {
  kind: string;
  input?: string;
  approvalEffectId?: string;
}): boolean {
  return block.kind === "ask" && block.input === "secret" && !block.approvalEffectId;
}

export function isApprovalAskBlock(block: {
  kind: string;
  approvalEffectId?: string;
  actions?: Array<{ id: string; label: string }>;
}): boolean {
  if (block.kind !== "ask" || !block.approvalEffectId || !block.actions?.length) return false;
  const actionIds = new Set(block.actions.map((action) => action.id));
  return (
    actionIds.has("allow") &&
    actionIds.has("deny") &&
    [...actionIds].every((id) => id === "allow" || id === "always" || id === "deny")
  );
}

export const DIRECT_APPROVAL_TAG = "direct";

export type BoundApprovalRoute = {
  connectorId: string;
  resourceId: string;
  toolName: string;
  resourceRevision?: string | number;
};

export function catalogApprovalRequest(
  toolName: string,
  args: Record<string, unknown>,
  marker: string,
  route?: BoundApprovalRoute,
): unknown[] {
  return route ? [marker, toolName, args, route] : [marker, toolName, args];
}

export function catalogApprovalDetails(
  request: unknown,
  marker: string,
): { toolName: string; args: Record<string, unknown>; route?: BoundApprovalRoute } | undefined {
  if (
    !Array.isArray(request) ||
    (request.length !== 3 && request.length !== 4) ||
    request[0] !== marker ||
    typeof request[1] !== "string" ||
    !request[1].endsWith("_execute_tool") ||
    !request[2] ||
    typeof request[2] !== "object" ||
    Array.isArray(request[2])
  ) {
    return undefined;
  }
  if (request.length === 3) {
    return { toolName: request[1], args: request[2] as Record<string, unknown> };
  }
  const route = request[3];
  if (
    !route ||
    typeof route !== "object" ||
    Array.isArray(route) ||
    typeof (route as BoundApprovalRoute).connectorId !== "string" ||
    typeof (route as BoundApprovalRoute).resourceId !== "string" ||
    typeof (route as BoundApprovalRoute).toolName !== "string" ||
    ((route as BoundApprovalRoute).resourceRevision !== undefined &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "string" &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "number")
  ) {
    return undefined;
  }
  return {
    toolName: request[1],
    args: request[2] as Record<string, unknown>,
    route: route as BoundApprovalRoute,
  };
}

export function boundDirectApprovalRequest(
  route: BoundApprovalRoute,
  args: Record<string, unknown>,
  marker: string,
): unknown[] {
  return [marker, DIRECT_APPROVAL_TAG, { route, args }];
}

export function boundDirectApprovalDetails(
  request: unknown,
  marker: string,
): { route: BoundApprovalRoute; args: Record<string, unknown> } | undefined {
  if (
    !Array.isArray(request) ||
    request.length !== 3 ||
    request[0] !== marker ||
    request[1] !== DIRECT_APPROVAL_TAG ||
    !request[2] ||
    typeof request[2] !== "object" ||
    Array.isArray(request[2])
  ) {
    return undefined;
  }
  const payload = request[2] as { route?: unknown; args?: unknown };
  const route = payload.route;
  if (
    !route ||
    typeof route !== "object" ||
    Array.isArray(route) ||
    typeof (route as BoundApprovalRoute).connectorId !== "string" ||
    typeof (route as BoundApprovalRoute).resourceId !== "string" ||
    typeof (route as BoundApprovalRoute).toolName !== "string" ||
    ((route as BoundApprovalRoute).resourceRevision !== undefined &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "string" &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "number") ||
    !payload.args ||
    typeof payload.args !== "object" ||
    Array.isArray(payload.args)
  ) {
    return undefined;
  }
  return {
    route: route as BoundApprovalRoute,
    args: payload.args as Record<string, unknown>,
  };
}
