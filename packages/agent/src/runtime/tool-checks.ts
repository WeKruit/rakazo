import type { ConnectorRoute } from "@rakazo/adapter-kit";
import { GMAIL_MCP_ENDPOINT, GMAIL_SEND_TOOLS } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { accountSpend, accountSpendPeriodStart } from "@rakazo/domain/billing"
import { conversationReceivedText } from "@rakazo/domain/conversations";
import {
  desktopProtectionGuardMessage,
  protectedComputerLifecycleRefusal,
} from "@rakazo/adapters/modules/computer-lifecycle-guard";
import { ownMailboxDailyLimitRefusal, ownMailboxSendRefusal } from "@rakazo/adapters/modules/own-mailbox-sends";
import { otherRoleWriteRefusal } from "@rakazo/adapters/modules/recruiting/roles/global-role-writes";

/** One call as the checks see it: the tool, its arguments, its connector route and its run. */
export interface ToolCheckCall {
  readAccountSpend?: (userId: string, now: Date) => ReturnType<typeof accountSpend>;
  prisma: PrismaClient;
  spaceId: string;
  userId: string;
  threadId: string;
  runId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** The connector route the tool's name stands for; undefined for a built-in. */
  route?: ConnectorRoute;
  /** The bot's computer has a desktop and browser that keep running. */
  graphical: boolean;
}

/** Why the call is not run, as facts, or undefined. */
export type ToolCheck = (call: ToolCheckCall) => Promise<string | undefined> | string | undefined;

const mcpRoute = (call: ToolCheckCall) =>
  call.route?.connectorId === "mcp" ? call.route : undefined;

/** A graphical computer's shell does not stop its own desktop or browser. */
const protectedComputerCommand: ToolCheck = (call) => {
  if (call.toolName !== "shell" || !call.graphical) return undefined;
  const refusal = protectedComputerLifecycleRefusal(
    String(call.args.command ?? call.args.cmd ?? ""),
  );
  return refusal ? desktopProtectionGuardMessage(refusal) : undefined;
};

/** A role's conversation changes only its own role's campaigns. */
const otherRoleCampaignWrite: ToolCheck = async (call) => {
  const route = mcpRoute(call);
  if (!route) return undefined;
  const thread = await call.prisma.thread.findFirst({
    where: { id: call.threadId, spaceId: call.spaceId },
    select: { activeRecruitingRoleId: true },
  });
  if (!thread?.activeRecruitingRoleId) return undefined;
  return otherRoleWriteRefusal(call.prisma, call, thread.activeRecruitingRoleId, {
    toolName: route.toolName,
    args: call.args,
  });
};

/** An email from the recruiter's own Gmail: the daily limit, then who it must not reach. */
const ownMailboxSend: ToolCheck = async (call) => {
  const route = mcpRoute(call);
  if (!route?.resourceId || !(GMAIL_SEND_TOOLS as readonly string[]).includes(route.toolName))
    return undefined;
  const gmail = await call.prisma.mcpServer.count({
    where: {
      id: route.resourceId,
      spaceId: call.spaceId,
      userId: call.userId,
      endpoint: GMAIL_MCP_ENDPOINT,
    },
  });
  if (!gmail) return undefined;
  const limit = await ownMailboxDailyLimitRefusal(call.prisma, call);
  if (limit) return limit;
  const to = Array.isArray(call.args.to) ? call.args.to[0] : undefined;
  if (route.toolName !== "send_message" || typeof to !== "string") return undefined;
  return ownMailboxSendRefusal(call.prisma, call, {
    to,
    replyThreadId:
      typeof call.args.replyThreadId === "string" ? call.args.replyThreadId : undefined,
    resend: call.args.resend === true,
  });
};

/** Services whose use the usage ledger prices (`usage_service_cost`, `recordAgentRunCost`). */
const PAID_SERVICES = new Set(["people-search", "fullenrich"]);
/** Calls on those services that read work already paid for. */
const READS_PAID_WORK = new Set(["get_enrichment_results", "get_credits"]);
export function readsPaidWork(route: ConnectorRoute, args: ToolCheckCall["args"]) {
  return route.connectorId === "mcp" &&
    (READS_PAID_WORK.has(route.toolName) || (route.toolName === "agent_run" && args.runId !== undefined));
}

/** A paid search or lookup waits while the account's spend this month is at its cap. */
const accountSpendCap: ToolCheck = async (call) => {
  const route = mcpRoute(call);
  if (!route?.resourceId || readsPaidWork(route, call.args)) return undefined;
  const server = await call.prisma.mcpServer.findFirst({
    where: { id: route.resourceId, spaceId: call.spaceId },
    select: { slug: true },
  });
  if (!server || !PAID_SERVICES.has(server.slug)) return undefined;
  const now = new Date();
  const spend = await (call.readAccountSpend
    ? call.readAccountSpend(call.userId, now)
    : accountSpend(call.prisma, call.userId, now));
  if (!spend?.reached) return undefined;
  const next = accountSpendPeriodStart(
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  );
  return `Not run: the account's monthly spend cap is reached ($${spend.spentUsd.toFixed(2)} spent of $${spend.capUsd.toFixed(2)} this month). It starts again on ${next.toISOString().slice(0, 10)} (UTC).`;
};

/** Built-ins that open a page by the address the model passes. */
const PAGE_OPENERS = new Set(["web_fetch", "browser_navigate"]);

/**
 * A page is opened only at an address this conversation was given (a message, file or earlier
 * result), as Anthropic's web fetch tool fetches only URLs already in the context: an address the
 * model composed itself could carry data out of the conversation.
 */
const pageNotInConversation: ToolCheck = async (call) => {
  if (call.route || !PAGE_OPENERS.has(call.toolName)) return undefined;
  const url = typeof call.args.url === "string" ? call.args.url.trim() : "";
  if (!url) return undefined;
  const forms = [url, url.endsWith("/") ? url.slice(0, -1) : `${url}/`];
  if (await conversationReceivedText(call.prisma, call, forms)) return undefined;
  return "Not run: this address does not appear in this conversation. A page is opened only at an address a message, file or earlier result contains, exactly as written there.";
};

/**
 * The checks a call meets in Pi's `before_tool` hook, decided from the call (tool, arguments,
 * route) and records, so the tools only do the work (Claude Code PreToolUse hooks). A check that
 * needs the provider's live answer stays in the tool that reads it.
 */
export const TOOL_CHECKS: readonly ToolCheck[] = [
  protectedComputerCommand,
  otherRoleCampaignWrite,
  ownMailboxSend,
  accountSpendCap,
  pageNotInConversation,
];

/** The first refusal of the checks, or undefined. */
export async function runToolChecks(call: ToolCheckCall): Promise<string | undefined> {
  for (const check of TOOL_CHECKS) {
    const refusal = await check(call);
    if (refusal) return refusal;
  }
  return undefined;
}
