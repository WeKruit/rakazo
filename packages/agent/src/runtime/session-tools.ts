import type { ConnectorTool } from "@rakazo/adapter-kit";
import { disabledBuiltinToolSet } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  GOOGLE_CALENDAR_ENDPOINT,
  GOOGLE_CALENDAR_READ_TOOLS,
  isBackgroundRunTrigger,
  recruiterService,
  recruitingAgentScope,
  roleLeadManagesSkills,
  withoutHiddenTools,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { isDeploymentOwnerUser } from "@rakazo/db";
import { builtinAgentTools } from "../../tools/registry.js";
import { selectCloudAgentTools } from "@rakazo/adapters/modules/cloud-agent-tools-select";
import { COMPLETION_EMAIL_TOOL, completionEmailTool } from "@rakazo/adapters/modules/completion-email";
import type { PluginConnectionRow } from "@rakazo/adapters/modules/composio-connector";
import {
  mergeConnectedPlugins,
  needsLivePluginSync,
  planLiveConnectionSync,
} from "@rakazo/adapters/modules/composio-connector";
import { egressLocked, loadEgressRules } from "@rakazo/adapters/modules/computer-network";
import { filterImageReturningComputerTools } from "@rakazo/adapters/modules/model-vision";
import { filterBuiltinToolsForRun } from "@rakazo/adapters/modules/schedule-tools";

// The tools an agent can use in this conversation.

async function loadLivePluginSlugs(
  listConnectedPluginSlugs: ((userId: string) => Promise<string[]>) | undefined,
  userId: string,
): Promise<{ ok: true; slugs: string[] } | { ok: false }> {
  if (!listConnectedPluginSlugs) return { ok: false };
  try {
    return { ok: true, slugs: await listConnectedPluginSlugs(userId) };
  } catch {
    return { ok: false };
  }
}

export async function persistLivePluginConnections(
  prisma: PrismaClient,
  owner: { userId: string; spaceId: string },
  rows: PluginConnectionRow[],
  liveSlugs: string[],
): Promise<void> {
  const sync = planLiveConnectionSync(rows, liveSlugs);
  if (sync.connectIds.length > 0) {
    await prisma.connection.updateMany({
      where: {
        id: { in: sync.connectIds },
        userId: owner.userId,
        spaceId: owner.spaceId,
      },
      data: { status: "connected" },
    });
    for (const row of rows) {
      if (sync.connectIds.includes(row.id)) row.status = "connected";
    }
  }
  if (sync.revokeIds.length > 0) {
    await prisma.connection.updateMany({
      where: {
        id: { in: sync.revokeIds },
        userId: owner.userId,
        spaceId: owner.spaceId,
      },
      data: { status: "revoked" },
    });
    for (const row of rows) {
      if (sync.revokeIds.includes(row.id)) row.status = "revoked";
    }
  }
}

export function selectBuiltinToolsForRun(options: {
  ticketBoardEnabled?: boolean;
  historyRetrievalEnabled?: boolean;
  graphicalToolsAllowed: boolean;
  /** Page browser tools need a graphical computer (Chrome), not model vision. */
  pageBrowserAllowed?: boolean;
  groupId: string | null;
  trigger: string;
  cloudAgentEnabled?: boolean;
  messagingChannelRun: boolean;
  /** Hanging up is only offered to a turn the caller spoke on a live call. */
  voiceCall?: boolean;
  /** Built-in names this bot turned off. Unknown names are ignored. */
  disabledBuiltinTools?: readonly string[];
  /** The agent's own tool list; every builtin when absent (Claude Code subagent `tools:`). */
  allowedBuiltinTools?: readonly string[];
  personalSkillManagement?: boolean;
}) {
  const disabled = disabledBuiltinToolSet(options.disabledBuiltinTools);
  const allowed = options.allowedBuiltinTools && new Set(options.allowedBuiltinTools);
  return selectCloudAgentTools(
    filterBuiltinToolsForRun(
      filterPageBrowserTools(
        filterImageReturningComputerTools(builtinAgentTools, options.graphicalToolsAllowed),
        options.pageBrowserAllowed ?? options.graphicalToolsAllowed,
      ),
      options.trigger,
    ),
    Boolean(options.cloudAgentEnabled),
  ).filter(
    (tool) =>
      !disabled.has(tool.name) &&
      (tool.name !== "recruiting_personal_skills" || Boolean(options.personalSkillManagement)) &&
      (!allowed || allowed.has(tool.name)) &&
      (options.ticketBoardEnabled ||
        (tool.name !== "board_tickets" && !tool.name.startsWith("ticket_"))) &&
      (!isBackgroundRunTrigger(options.trigger) ||
        ![
          "message_user",
          "delegate_work",
          "stop_work",
          "create_poll",
          "vote_poll",
          "render_view",
          "canvas_write",
        ].includes(tool.name)) &&
      (options.voiceCall || tool.name !== "end_call") &&
      (options.historyRetrievalEnabled ||
        !["search_history", "read_history"].includes(tool.name)) &&
      (!options.messagingChannelRun ||
        (![
          "memory",
          "recruiting_account_spending",
          "recruiting_role",
          "recruiting_candidates",
          "recruiting_export_people",
          "recruiting_shortlist",
          "recruiting_feedback",
          "recruiting_research",
          "recruiting_crm_target",
          "recruiting_crm_import",
          "task_catalog",
          "board_tickets",
          "create_poll",
          "vote_poll",
          "render_view",
          "canvas_write",
          "canvas_read",
          "scratchpad",
        ].includes(tool.name) &&
          !tool.name.startsWith("ticket_"))),
  );
}

const PAGE_BROWSER_TOOL_NAMES = new Set(["browser_navigate", "browser_snapshot", "browser_act"]);

export function filterPageBrowserTools<T extends { name: string }>(
  tools: T[],
  pageBrowserAllowed: boolean,
): T[] {
  if (pageBrowserAllowed) return tools;
  return tools.filter((tool) => !PAGE_BROWSER_TOOL_NAMES.has(tool.name));
}

export function selectRunConnections<
  T extends { connectorId: string; provider: string; status: string },
>(rows: T[], connectedComposioProviders: string[]): T[] {
  const liveProviders = new Set(
    connectedComposioProviders.map((provider) => provider.trim().toLowerCase()).filter(Boolean),
  );
  const connectedKeys = new Set(
    rows
      .filter((row) => row.status === "connected")
      .map((row) => `${row.connectorId}:${row.provider.trim().toLowerCase()}`),
  );
  return rows.filter((row) => {
    if (row.status === "connected") return true;
    if (row.status === "revoked") return false;
    // Recover a pending/error Composio row only when this provider has no
    // connected row of its own. A sibling that shares the slug must not
    // pull a non-live row — and its dead providerRef — into the run.
    if (row.connectorId !== "composio") return false;
    if (row.status !== "pending" && row.status !== "error") return false;
    const providerKey = row.provider.trim().toLowerCase();
    if (!liveProviders.has(providerKey)) return false;
    return !connectedKeys.has(`composio:${providerKey}`);
  });
}

/** The run's connections: stored rows, with Composio's live list when it must be re-read. */
export async function loadRunConnections<
  T extends PluginConnectionRow & { connectorId: string; provider: string; status: string },
>(
  deps: {
    prisma: PrismaClient;
    listConnectedPluginSlugs?: (userId: string) => Promise<string[]>;
  },
  run: { userId: string; spaceId: string },
  storedConnections: T[],
) {
  const composioRows = storedConnections.filter(
    (connection) => connection.connectorId === "composio",
  );
  let liveSlugs: string[] = [];
  if (needsLivePluginSync(composioRows)) {
    const listing = await loadLivePluginSlugs(deps.listConnectedPluginSlugs, run.userId);
    if (listing.ok) {
      liveSlugs = listing.slugs;
      // Bookkeeping for the next run; this run already uses the live list.
      void persistLivePluginConnections(deps.prisma, run, composioRows, listing.slugs).catch(
        () => undefined,
      );
    }
  }
  const connectedComposio = mergeConnectedPlugins(composioRows, liveSlugs);
  const connectedPlugins = selectRunConnections(
    storedConnections,
    connectedComposio.map((connection) => connection.provider),
  );
  return { connectedPlugins, connectedComposio };
}

export interface RunToolsInput {
  prisma: PrismaClient;
  ticketBoardEnabled?: boolean;
  /** The deployment can send completion emails. */
  email: boolean;
  historyRetrievalEnabled: boolean;
  /** The bot's computer has a screen. */
  graphical: boolean;
  /** The run's model reads images, or the runtime is scripted. */
  acceptsImages: boolean;
  /** The page browser can drive this computer. */
  pageBrowser: boolean;
  heldForTakeover: boolean;
  run: { trigger: string; spaceId: string; userId: string };
  bot: { disabledBuiltinTools: string[] } & Parameters<typeof recruitingAgentScope>[0];
  thread: { groupId: string | null; activeRecruitingRoleId: string | null };
  cloudAgentEnabled: boolean;
  messagingChannelRun: boolean;
  voiceCall: boolean;
  /** Connector tools discovered for this run. */
  discovered: ConnectorTool[];
  /** The owner's block and hide rules. */
  loadOwnerToolRules(): Promise<ActionApprovalRule[]>;
  connectedPlugins: ReadonlyArray<{ provider: string }>;
}

/** The tools a bot is offered in a thread. */
export async function assembleRunTools(input: RunToolsInput) {
  const {
    prisma,
    ticketBoardEnabled,
    email,
    historyRetrievalEnabled,
    graphical,
    acceptsImages,
    pageBrowser,
    heldForTakeover,
    run,
    bot,
    thread,
    cloudAgentEnabled,
    messagingChannelRun,
    voiceCall,
    discovered,
    loadOwnerToolRules,
    connectedPlugins,
  } = input;
  const graphicalToolsAllowed = graphical && acceptsImages && !heldForTakeover;
  const pageBrowserAllowed = graphical && pageBrowser && !heldForTakeover;
  // A recruiting agent is offered its own tools and skills (Claude Code subagent `tools:`); any
  // other bot outside the deployment owner's account gets the recruiting base.
  const deploymentOwner = await isDeploymentOwnerUser(prisma, run.userId);
  const agentScope = recruitingAgentScope(bot, thread.groupId, { deploymentOwner });
  const runDisabledBuiltinTools = bot.disabledBuiltinTools;
  const disabledBuiltinTools = disabledBuiltinToolSet(runDisabledBuiltinTools);
  const builtins = [
    ...selectBuiltinToolsForRun({
      ticketBoardEnabled: ticketBoardEnabled,
      historyRetrievalEnabled: historyRetrievalEnabled,
      graphicalToolsAllowed,
      pageBrowserAllowed,
      groupId: thread.groupId,
      trigger: run.trigger,
      cloudAgentEnabled: cloudAgentEnabled,
      messagingChannelRun,
      voiceCall,
      disabledBuiltinTools: runDisabledBuiltinTools,
      allowedBuiltinTools: agentScope?.tools,
      personalSkillManagement: roleLeadManagesSkills(bot, thread),
    }),
    ...(email && !messagingChannelRun && !disabledBuiltinTools.has(COMPLETION_EMAIL_TOOL)
      ? [completionEmailTool]
      : []),
  ];
  // Deferred tools stay discoverable from the first turn, even before a search or campaign.
  // A bot with the people search is recruiting, even before a role is linked to the thread:
  // older crews' Main has no recruiting spawn key, so its first turns would get no English or
  // vendor-name rules.
  const recruitingSearch = discovered.some((tool) => tool.name.endsWith("web_search_advanced_exa"));
  // Kruit reports calendar status. The selected role owns provider work and approval.
  const reporting = agentScope?.connectorTools === "reports";
  const recruiterServers =
    deploymentOwner && !reporting
      ? undefined
      : await loadRecruiterServers(prisma, run, discovered);
  const exposedConnectorTools = discovered.filter(
    (tool) =>
      (!reporting ||
        (tool.route?.connectorId === "mcp" &&
          recruiterServers?.get(tool.route.resourceId ?? "") === GOOGLE_CALENDAR_ENDPOINT &&
          GOOGLE_CALENDAR_READ_TOOLS.includes(tool.route.toolName) && tool.readOnly !== false)) &&
      (!recruiterServers ||
        (tool.route?.connectorId === "mcp" && recruiterServers.has(tool.route.resourceId ?? ""))) &&
      !builtinAgentTools.some((builtin) => builtin.name === tool.name),
  );
  const connectorTools = new Map(exposedConnectorTools.map((tool) => [tool.name, tool] as const));
  // The intro turn confirms how a bot read its own role before anyone hands it
  // real work — it must not be able to act on that reading (shell, computer,
  // scheduling, spawning another bot, ...) before the user has assigned any task.
  // Asking to allow a site only means something on a computer limited to allowed sites.
  const sitesLimited = await Promise.resolve()
    .then(() => loadEgressRules(prisma, run.spaceId))
    .then(egressLocked, () => false);
  const listedTools = withoutHiddenTools(
    [...builtins, ...exposedConnectorTools].filter(
      (tool) => sitesLimited || tool.name !== "allow_computer_site",
    ),
    await loadOwnerToolRules(),
    connectedPlugins.map((plugin) => plugin.provider),
  );
  const tools = run.trigger === "created" ? [] : listedTools;
  return {
    agentScope,
    graphicalToolsAllowed,
    pageBrowserAllowed,
    disabledBuiltinTools,
    recruitingSearch,
    connectorTools,
    tools,
  };
}

/**
 * Tools whose call shows the person a card and ends the turn: a question, a takeover of the
 * screen, or protected input. The answer arrives as the person's next input.
 */
export const CARD_TOOL_NAMES: ReadonlySet<string> = new Set([
  "ask_user",
  "request_takeover",
  "request_secret",
]);

/** The MCP servers behind these tools that a recruiter's agent may use (`recruiterService`). */
async function loadRecruiterServers(
  prisma: PrismaClient,
  run: { spaceId: string; userId: string },
  discovered: readonly ConnectorTool[],
): Promise<Map<string, string | null>> {
  const ids = [
    ...new Set(
      discovered.flatMap((tool) =>
        tool.route?.connectorId === "mcp" && tool.route.resourceId ? [tool.route.resourceId] : [],
      ),
    ),
  ];
  if (!ids.length) return new Map();
  const servers = await prisma.mcpServer.findMany({
    where: { id: { in: ids }, spaceId: run.spaceId, userId: run.userId },
    select: { id: true, slug: true, name: true, endpoint: true },
  });
  return new Map(servers.filter(recruiterService).map((server) => [server.id, server.endpoint]));
}
