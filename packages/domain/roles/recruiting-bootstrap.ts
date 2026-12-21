import { createHash } from "node:crypto";
import { discoveryWarmJob } from "../jobs/requests.js";
import type { JobPublisher } from "../ports/index.js";
import type { Actor } from "@rakazo/contracts";
import { BOT_COLORS, GROUP_MEMBER_MAX } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  GMAIL_DRAFT_TOOLS,
  GMAIL_MCP_ENDPOINT,
  GMAIL_SEND_TOOLS,
  GOOGLE_CALENDAR_ENDPOINT,
  GOOGLE_CALENDAR_SCHEDULING_TOOLS,
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
  RECRUITING_DISABLED_BUILTIN_TOOLS,
  RECRUITING_GLOBAL_AGENT_NAME,
  RECRUITING_RETIRED_SKILL_NAMES,
  recruitingBotKey,
} from "@rakazo/core";
import type { Bot, BotMcpServer, CapabilityInstall, McpServer, PrismaClient } from "@rakazo/db";
import { IsolationError, Prisma, resolveMaxComputersPerUser } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { createBotInTransaction } from "../accounts/repos.js";
import { createGroupInTransaction } from "../conversations/groups.js";
import { lockSpaceForContentCreation } from "../conversations/spaces.js";
import { isProductLookupCredential, platformGrantDecision } from "./platform-providers.js";
import { ensureKruitWatch } from "./recruiting-kruit-watch.js";

type WorkspaceOptions = {
  sandboxKind: string;
  firstPartyMcpUrl?: string;
  jobs?: Pick<JobPublisher, "enqueue">;
};

// Discovery reads the committed grants. A bot linked to several services needs only one refresh.
function warmLinkedBots(jobs: WorkspaceOptions["jobs"], botIds: Set<string>) {
  if (!jobs) return;
  for (const botId of botIds)
    void jobs.enqueue(discoveryWarmJob(botId)).catch((error) => {
      getLogger().warn("discovery.warm enqueue failed", { error: String(error) });
    });
}

type RecruitingService = {
  slug: string;
  name: string;
  description: string;
  endpoint: string;
  bots: string[];
  tools: string[];
  toolsByBot?: Record<string, string[]>;
};

const PEOPLE_SEARCH: RecruitingService = {
  slug: "people-search",
  name: "People search",
  description: "Platform people search for quick calibration rounds",
  endpoint: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa",
  bots: ["main", "sourcer", "outreach"],
  // One people search for rounds: the advanced one carries the profile evidence and the "why
  // recommended" line the check reads. Offered beside the plain one, the plain one was picked
  // for first rounds and its thin profiles came back graded unknown.
  tools: ["web_search_advanced_exa", "agent_run"],
  // Outreach searches the public web for a person's own posted email.
  toolsByBot: { outreach: ["web_search_exa"] },
};

const RECRUITING_SERVICES: RecruitingService[] = [
  {
    slug: "fullenrich",
    name: "Contact lookup",
    description: "Platform contact enrichment",
    endpoint: "https://mcp.fullenrich.com/mcp",
    bots: ["main", "outreach"],
    tools: ["get_credits", "enrich_bulk", "get_enrichment_results"],
  },
  PEOPLE_SEARCH,
  {
    // Outreach mail ships with the product on the deployment's account; users never add a key.
    // get_email + list_emails unlock the local campaign, lead and mailbox tools.
    slug: "instantly",
    name: "Email sending",
    description: "Platform outreach email",
    endpoint: "https://mcp.instantly.ai/mcp",
    bots: ["main", "outreach", "scheduling"],
    tools: ["get_email", "list_emails", "reply_to_email"],
  },
];

/** The operator's staff domain: verified mailboxes here see dollar spend for every account. */
export const RECRUITING_OPERATOR_EMAIL_DOMAIN = "wekruit.com";

const CRM_READ_TOOLS = [
  "whoami",
  "list_crm_memberships",
  "list_crm_candidates",
  "get_crm_role",
  "get_crm_candidate_source_context",
  "get_crm_candidate_review",
  "list_crm_candidate_messages",
  "list_crm_roles",
];
export function recruitingMcpServiceSlugs(firstPartyMcpUrl?: string): string[] {
  return recruitingServices(firstPartyMcpUrl).map((service) => service.slug);
}

function recruitingServices(firstPartyMcpUrl?: string): RecruitingService[] {
  return firstPartyMcpUrl
    ? [
        ...RECRUITING_SERVICES,
        {
          slug: "recruiting-crm",
          name: "Recruiting CRM",
          description: "Your recruiting records",
          endpoint: firstPartyMcpUrl,
          bots: ["main", "sourcer"],
          tools: CRM_READ_TOOLS,
          toolsByBot: {
            main: [
              ...CRM_READ_TOOLS,
              "crm_import_candidate",
              "list_crm_candidate_roles",
              "list_crm_candidate_correspondence",
              "list_crm_role_correspondence",
              // The account's CRM copy reads stored campaigns and their leads.
              "list_crm_campaigns",
            ],
          },
        },
      ]
    : RECRUITING_SERVICES;
}

export const RECRUITING_PRESET_SOURCE = "builtin:recruiting";
const BOT_FIELDS = ["name", "title", "description", "instructions"] as const;
type ManagedBot = { id: string; fields: Partial<Record<(typeof BOT_FIELDS)[number], string>> };
type ManagedService = {
  id: string;
  signature: string;
  assignments: Record<string, { id: string; signature: string } | null>;
};
type ManagedPreset = {
  schemaVersion: 1;
  groupId: string;
  members: string[];
  bots: Record<string, ManagedBot>;
  services: Record<string, ManagedService>;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const catalogDigest = (firstPartyMcpUrl?: string) =>
  digest([
    RECRUITING_DEFAULT_BOTS,
    recruitingServices(firstPartyMcpUrl),
    RECRUITING_DISABLED_BUILTIN_TOOLS,
    RECRUITING_DEFAULT_SKILLS,
    RECRUITING_RETIRED_SKILL_NAMES,
  ]);
export function recruitingPresetId(actor: Pick<Actor, "spaceId" | "userId">): string {
  return `recruiting-defaults-${digest([actor.spaceId, actor.userId])}`;
}
/** The account's own recruiting team, provisioned before any role exists. */
export function recruitingHomeGroupId(actor: Pick<Actor, "spaceId" | "userId">): string {
  return `recruiting-${digest([actor.spaceId, actor.userId])}`;
}
/** Stable native group identity; clients locate it in their scoped group list. */
export function recruitingGlobalGroupId(actor: Pick<Actor, "spaceId" | "userId">): string {
  return `recruiting-global-${digest([actor.spaceId, actor.userId])}`;
}

async function ensureGlobalConversation(
  tx: Prisma.TransactionClient,
  actor: Actor,
  botIds: string[],
): Promise<void> {
  const id = recruitingGlobalGroupId(actor);
  const existing = await tx.chatGroup.findFirst({
    where: { id, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true, name: true },
  });
  if (existing) {
    // Accounts created before the global agent had its own name keep their history, renamed.
    if (existing.name === "Main")
      await tx.chatGroup.update({ where: { id }, data: { name: RECRUITING_GLOBAL_AGENT_NAME } });
    return;
  }
  // ponytail: reuse this account's native crew; role work opens its existing role conversation.
  await createGroupInTransaction(tx, actor, { id, name: RECRUITING_GLOBAL_AGENT_NAME, botIds });
}

function presetWhere(actor: Pick<Actor, "spaceId" | "userId">) {
  return {
    id: recruitingPresetId(actor),
    spaceId: actor.spaceId,
    userId: actor.userId,
    kind: "plugin",
    source: RECRUITING_PRESET_SOURCE,
  };
}

function botBaseline(
  bot: Pick<Bot, "id" | "name" | "title" | "description" | "instructions">,
): ManagedBot {
  return {
    id: bot.id,
    fields: Object.fromEntries(BOT_FIELDS.map((field) => [field, digest(bot[field])])),
  };
}
function serviceSignature(server: McpServer): string {
  return digest([
    server.transport,
    server.endpoint,
    server.command,
    server.args,
    server.env,
    server.headers,
    server.secretId ?? null,
    server.enabled,
    server.revision,
  ]);
}
function assignmentSignature(
  assignment: Pick<BotMcpServer, "allowAllTools" | "allowedTools">,
): string {
  return digest([assignment.allowAllTools, assignment.allowedTools]);
}
function readPreset(value: Prisma.JsonValue): ManagedPreset {
  const object = (item: unknown): item is Record<string, unknown> =>
    Boolean(item) && typeof item === "object" && !Array.isArray(item);
  if (
    !object(value) ||
    value.schemaVersion !== 1 ||
    typeof value.groupId !== "string" ||
    !Array.isArray(value.members) ||
    !value.members.every((id) => typeof id === "string") ||
    !object(value.bots) ||
    !object(value.services)
  )
    throw new IsolationError("Recruiting defaults have no managed baseline");
  for (const bot of Object.values(value.bots))
    if (
      !object(bot) ||
      typeof bot.id !== "string" ||
      !object(bot.fields) ||
      Object.entries(bot.fields).some(
        ([key, hash]) =>
          !BOT_FIELDS.includes(key as (typeof BOT_FIELDS)[number]) || typeof hash !== "string",
      )
    )
      throw new IsolationError("Invalid recruiting bot baseline");
  for (const service of Object.values(value.services)) {
    if (
      !object(service) ||
      typeof service.id !== "string" ||
      typeof service.signature !== "string" ||
      !object(service.assignments)
    )
      throw new IsolationError("Invalid recruiting connection baseline");
    for (const assignment of Object.values(service.assignments))
      if (
        assignment !== null &&
        (!object(assignment) ||
          typeof assignment.id !== "string" ||
          typeof assignment.signature !== "string")
      )
        throw new IsolationError("Invalid recruiting assignment baseline");
  }
  return structuredClone(value) as unknown as ManagedPreset;
}
/** Session recovery can precede sign-in or an upgrade deferred by an active run.
 * Resolve only product-owned instruction text against the same baseline as the upgrade. */
export async function currentRecruitingBotInstructions(
  prisma: Pick<PrismaClient, "capabilityInstall">,
  actor: Pick<Actor, "spaceId" | "userId">,
  bot: Pick<Bot, "id" | "name" | "spawnKey" | "instructions">,
): Promise<string> {
  const key = recruitingBotKey(bot);
  const role = RECRUITING_DEFAULT_BOTS.find((item) => item.key === key);
  if (!role || bot.instructions === role.instructions) return bot.instructions;
  const installed = await prisma.capabilityInstall.findFirst({
    where: presetWhere(actor),
    select: { version: true, config: true },
  });
  if (installed?.version === LEGACY_PRESET_VERSION && !bot.spawnKey?.startsWith("recruiting:"))
    return role.instructions;
  if (installed?.version !== "1") return bot.instructions;
  const managed = readPreset(installed.config).bots[role.key];
  return managed?.id === bot.id && managed.fields.instructions === digest(bot.instructions)
    ? role.instructions
    : bot.instructions;
}

async function savePreset(
  tx: Prisma.TransactionClient,
  actor: Actor,
  config: ManagedPreset | null,
  firstPartyMcpUrl?: string,
) {
  await tx.capabilityInstall.create({
    data: {
      ...presetWhere(actor),
      name: "Recruiting defaults",
      version: config ? "1" : "unmanaged",
      digest: config ? catalogDigest(firstPartyMcpUrl) : null,
      config: config ?? { managed: false },
    },
  });
}

/** Crews set up before the managed preset get the same defaults as new accounts. */
const LEGACY_PRESET_VERSION = "legacy";
const TURN_IN_FLIGHT_STATUSES = ["queued", "leased", "running"] as const;
const LEGACY_BOT_FIELDS = ["title", "description", "instructions"] as const;
const legacyDigest = (firstPartyMcpUrl?: string) =>
  digest([
    catalogDigest(firstPartyMcpUrl),
    RECRUITING_DEFAULT_SKILLS,
    RECRUITING_RETIRED_SKILL_NAMES,
  ]);

/**
 * Adopt a crew set up before the managed preset (bots named after the default roles, recorded
 * as a legacy install) so the account works like a new one: replace the role instructions with
 * the current defaults whenever
 * the defaults change. Returns null when the Space has no such crew.
 */
async function adoptLegacyCrew(
  tx: Prisma.TransactionClient,
  actor: Actor,
  installed: CapabilityInstall | null,
  options: WorkspaceOptions,
): Promise<{ botId: string; groupId: string } | null> {
  if (installed?.version !== LEGACY_PRESET_VERSION) return null;
  const scope = { spaceId: actor.spaceId, userId: actor.userId };
  const bots = (await tx.bot.findMany({ where: { ...scope, archivedAt: null } })).filter(
    (bot) => !bot.archivedAt && !bot.spawnKey?.startsWith("recruiting:"),
  );
  const crew = RECRUITING_DEFAULT_BOTS.flatMap((role) => {
    const bot = bots.find((item) => item.name === role.name);
    return bot ? [{ role, bot }] : [];
  });
  const main = crew.find((item) => item.role.key === "main")?.bot;
  const sourcer = crew.find((item) => item.role.key === "sourcer")?.bot;
  if (!main || !sourcer) return null;

  const group =
    (await tx.chatGroup.findFirst({
      where: { ...scope, archivedAt: null, members: { some: { botId: main.id } } },
      orderBy: { updatedAt: "desc" },
      select: { id: true },
    })) ??
    (await createGroupInTransaction(tx, actor, {
      name: "Recruiting",
      botIds: crew.map((item) => item.bot.id),
    }));
  const result = { botId: main.id, groupId: group.id };
  await ensureGlobalConversation(
    tx,
    actor,
    crew.map((item) => item.bot.id),
  );

  const target = legacyDigest(options.firstPartyMcpUrl);
  if (installed?.digest === target) return result;
  // Never change instructions under a running turn; the next sign-in retries. A turn paused on a
  // question or approval card starts its next step with fresh instructions, so it does not wait:
  // most recruiters always have a card open somewhere, and their crew never got new defaults.
  if (await tx.run.count({ where: { ...scope, status: { in: [...TURN_IN_FLIGHT_STATUSES] } } }))
    return result;
  for (const { role, bot } of crew) {
    const data: Record<string, string | string[]> = Object.fromEntries(
      LEGACY_BOT_FIELDS.filter((field) => bot[field] !== role[field]).map((field) => [
        field,
        role[field],
      ]),
    );
    const missing = RECRUITING_DISABLED_BUILTIN_TOOLS.filter(
      (name) => !bot.disabledBuiltinTools.includes(name),
    );
    if (missing.length) data.disabledBuiltinTools = [...bot.disabledBuiltinTools, ...missing];
    if (!Object.keys(data).length) continue;
    const changed = await tx.bot.updateMany({
      where: { id: bot.id, ...scope, archivedAt: null, updatedAt: bot.updatedAt },
      data,
    });
    if (changed.count !== 1)
      throw new IsolationError("A recruiting assistant changed during the upgrade");
  }
  const record = {
    version: LEGACY_PRESET_VERSION,
    digest: target,
    config: { legacy: true },
  };
  await tx.capabilityInstall.updateMany({ where: presetWhere(actor), data: record });
  return result;
}

async function recruitingComputerKind(
  tx: Prisma.TransactionClient,
  sandboxKind: string,
): Promise<string> {
  const settings = await tx.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { computerHost: true },
  });
  return sandboxKind === "docker" && settings?.computerHost === "this-mac"
    ? "desktop"
    : sandboxKind;
}

async function upgradeInTransaction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  installed: CapabilityInstall,
  options: WorkspaceOptions,
  linked: Set<string>,
) {
  if (
    installed.version === "unmanaged" ||
    installed.digest === catalogDigest(options.firstPartyMcpUrl)
  )
    return;
  if (installed.version !== "1")
    throw new IsolationError("Unsupported recruiting defaults version");
  const baseline = readPreset(installed.config);
  if (baseline.groupId !== recruitingHomeGroupId(actor))
    throw new IsolationError("Recruiting defaults belong to another workspace");
  // A service the product no longer ships leaves the baseline with it.
  const shipped = new Set(recruitingServices(options.firstPartyMcpUrl).map((item) => item.slug));
  for (const slug of Object.keys(baseline.services))
    if (!shipped.has(slug)) delete baseline.services[slug];
  const originalServices = new Set(Object.keys(baseline.services));
  const newBotIds = new Set<string>();
  if (
    RECRUITING_DEFAULT_BOTS.some((role) => !baseline.bots[role.key]) &&
    resolveMaxComputersPerUser() > 0
  ) {
    // Reuse native computer quota's user/seed-1 lock before bot rows; computer switches take it first.
    const [quota] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${actor.userId}, 1)) AS acquired
    `;
    if (typeof quota?.acquired !== "boolean")
      throw new IsolationError("Could not inspect recruiting computer quota");
    if (!quota.acquired) return;
  }
  // ponytail: catalog changes lock one actor's Space; large workspaces can narrow these same native locks to recorded members.
  // Profile/assignment edits can lock their rows before appending a thread event. Never wait on that inverse order.
  // Bot FOR UPDATE also fences new Run foreign-key KEY SHARE admission until the active-run check and commit.
  for (const name of ["chat_groups", "threads", "mcp_servers", "bot_mcp_servers", "bots"]) {
    const table = Prisma.raw(name);
    const [locked] = await tx.$queryRaw<Array<{ complete: boolean }>>(Prisma.sql`
      WITH locked AS MATERIALIZED (
        SELECT id FROM ${table}
        WHERE "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
        ORDER BY id FOR UPDATE SKIP LOCKED
      )
      SELECT (SELECT COUNT(*) FROM locked) =
        (SELECT COUNT(*) FROM ${table} WHERE "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}) AS complete
    `);
    if (typeof locked?.complete !== "boolean")
      throw new IsolationError("Could not inspect recruiting defaults");
    if (!locked.complete) return;
  }
  if (
    await tx.run.count({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
    })
  )
    return;
  const group = await tx.chatGroup.findFirst({
    where: { id: baseline.groupId, spaceId: actor.spaceId, userId: actor.userId },
    include: { thread: { select: { id: true } }, members: { select: { botId: true } } },
  });
  if (!group || group.archivedAt || !group.thread) return;
  const bots = await tx.bot.findMany({ where: { spaceId: actor.spaceId, userId: actor.userId } });
  const unchangedMembers =
    digest(group.members.map((member) => member.botId).sort()) ===
    digest([...baseline.members].sort());
  const spawnKey = (key: string) => `recruiting:${actor.userId}:${key}`;
  for (const role of RECRUITING_DEFAULT_BOTS) {
    let managed = baseline.bots[role.key];
    let bot = bots.find((item) => item.spawnKey === spawnKey(role.key));
    if (!managed && unchangedMembers) {
      if (group.members.length >= GROUP_MEMBER_MAX) continue;
      if (bot) {
        baseline.bots[role.key] = { id: bot.id, fields: {} };
        continue;
      }
      // New catalog roles may be added; a previously recorded/deleted role is never recreated.
      bot = await createBotInTransaction(
        tx,
        actor,
        {
          name: role.name,
          title: role.title,
          description: role.description,
          instructions: role.instructions,
          color: BOT_COLORS[bots.length % BOT_COLORS.length] ?? BOT_COLORS[0],
          notifyOnFinish: true,
          spawnKey: spawnKey(role.key),
          disabledBuiltinTools: [...RECRUITING_DISABLED_BUILTIN_TOOLS],
        },
        await recruitingComputerKind(tx, options.sandboxKind),
      );
      bots.push(bot);
      newBotIds.add(bot.id);
      await tx.chatGroupMember.createMany({
        data: [{ groupId: group.id, botId: bot.id }],
        skipDuplicates: true,
      });
      group.members.push({ botId: bot.id });
      baseline.members.push(bot.id);
      managed = baseline.bots[role.key] = botBaseline(bot);
    }
    if (
      !managed ||
      !bot ||
      bot.id !== managed.id ||
      bot.archivedAt ||
      !group.members.some((member) => member.botId === bot!.id)
    )
      continue;
    const missing = RECRUITING_DISABLED_BUILTIN_TOOLS.filter(
      (name) => !bot.disabledBuiltinTools.includes(name),
    );
    if (missing.length) {
      const changed = await tx.bot.updateMany({
        where: {
          id: bot.id,
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
          disabledBuiltinTools: { equals: bot.disabledBuiltinTools },
        },
        data: { disabledBuiltinTools: [...bot.disabledBuiltinTools, ...missing] },
      });
      if (changed.count !== 1)
        throw new IsolationError("The recruiting tool policy changed during installation");
    }
    for (const field of BOT_FIELDS) {
      if (digest(bot[field]) !== managed.fields[field] || bot[field] === role[field]) continue;
      const changed = await tx.bot.updateMany({
        where: {
          id: bot.id,
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
          [field]: bot[field],
        },
        data: { [field]: role[field] },
      });
      if (changed.count === 1) managed.fields[field] = digest(role[field]);
    }
  }
  const servers = await tx.mcpServer.findMany({
    where: { spaceId: actor.spaceId, userId: actor.userId },
    include: { assignments: { where: { spaceId: actor.spaceId, userId: actor.userId } } },
  });
  for (const service of recruitingServices(options.firstPartyMcpUrl)) {
    let managed = baseline.services[service.slug];
    let server = servers.find((item) => item.slug === service.slug);
    if (!managed && unchangedMembers) {
      // Existing untracked connections belong to the user, not this preset.
      if (server) continue;
      const created = await tx.mcpServer.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          slug: service.slug,
          name: service.name,
          description: service.description,
          transport: "streamable_http",
          endpoint: service.endpoint,
        },
      });
      server = { ...created, assignments: [] };
      managed = baseline.services[service.slug] = {
        id: server.id,
        signature: serviceSignature(server),
        assignments: {},
      };
    }
    if (
      !managed ||
      !server ||
      server.id !== managed.id ||
      serviceSignature(server) !== managed.signature ||
      server.endpoint !== service.endpoint ||
      !server.enabled ||
      (await platformGrantRevoked(tx, actor, server))
    )
      continue;
    for (const key of service.bots) {
      const managedBot = baseline.bots[key];
      const bot = bots.find(
        (item) =>
          item.id === managedBot?.id &&
          !item.archivedAt &&
          group.members.some((member) => member.botId === item.id),
      );
      if (!managedBot || !Object.keys(managedBot.fields).length || !bot) continue;
      const current = server.assignments.find((item) => item.botId === bot.id);
      const saved = managed.assignments[key];
      const desired = {
        allowAllTools: false,
        allowedTools: toolsFor(service, key),
      };
      if (saved === undefined) {
        // Only newly introduced service scope is auto-assigned. Missing old grants stay revoked.
        if ((originalServices.has(service.slug) && !newBotIds.has(bot.id)) || current) {
          managed.assignments[key] = null;
          continue;
        }
        const created = await tx.botMcpServer.createMany({
          data: [
            {
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId: bot.id,
              serverId: server.id,
              ...desired,
            },
          ],
          skipDuplicates: true,
        });
        if (created.count) linked.add(bot.id);
        const rows = await tx.botMcpServer.findMany({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId: bot.id,
            serverId: server.id,
          },
        });
        const added = rows.find((row) => row.botId === bot.id && row.serverId === server!.id);
        if (added && assignmentSignature(added) === assignmentSignature(desired))
          managed.assignments[key] = { id: added.id, signature: assignmentSignature(added) };
      } else if (
        saved &&
        current?.id === saved.id &&
        assignmentSignature(current) === saved.signature &&
        assignmentSignature(current) !== assignmentSignature(desired)
      ) {
        const changed = await tx.botMcpServer.updateMany({
          where: {
            id: current.id,
            spaceId: actor.spaceId,
            userId: actor.userId,
            allowAllTools: current.allowAllTools,
            allowedTools: {
              equals: current.allowedTools === null ? Prisma.JsonNull : current.allowedTools,
            },
          },
          data: desired,
        });
        if (changed.count === 1) {
          saved.signature = assignmentSignature(desired);
          linked.add(bot.id);
        }
      }
    }
  }
  await tx.capabilityInstall.updateMany({
    where: presetWhere(actor),
    data: { version: "1", digest: catalogDigest(options.firstPartyMcpUrl), config: baseline },
  });
}

/**
 * Upgrade existing managed defaults, and bring a crew set up before the preset to the same
 * defaults; never create a returning user's workspace.
 */
export async function upgradeRecruitingWorkspace(
  prisma: PrismaClient,
  actor: Actor,
  options: WorkspaceOptions,
): Promise<void> {
  const installed = await prisma.capabilityInstall.findFirst({ where: presetWhere(actor) });
  if (!installed) return;
  if (installed.version === LEGACY_PRESET_VERSION) {
    if (installed.digest === legacyDigest(options.firstPartyMcpUrl)) return;
  } else if (
    installed.version === "unmanaged" ||
    installed.digest === catalogDigest(options.firstPartyMcpUrl)
  )
    return;
  const linked = new Set<string>();
  await prisma.$transaction(
    async (tx) => {
      await lockSpaceForContentCreation(tx, actor);
      const current = await tx.capabilityInstall.findFirst({ where: presetWhere(actor) });
      const personal = await tx.space.findFirst({
        where: {
          id: actor.spaceId,
          createdByUserId: actor.userId,
          memberships: {
            some: { userId: actor.userId, role: "owner" },
            every: { userId: actor.userId },
          },
          organization: { members: { every: { userId: actor.userId } } },
        },
        select: { id: true },
      });
      if (!personal) return;
      if (!current) return;
      if (current.version === LEGACY_PRESET_VERSION) {
        const home = recruitingHomeGroupId(actor);
        const managed = await tx.chatGroup.count({ where: { id: home } });
        if (!managed) await adoptLegacyCrew(tx, actor, current, options);
      } else await upgradeInTransaction(tx, actor, current, options, linked);
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5_000,
      timeout: 15_000,
    },
  );
  warmLinkedBots(options.jobs, linked);
}

async function platformGrantRevoked(
  client: Pick<PrismaClient, "botMcpServer">,
  { spaceId, userId }: GrantScope,
  server: Pick<McpServer, "id" | "secretId"> & { assignments?: readonly unknown[] },
): Promise<boolean> {
  if (!server.secretId) return false;
  const assigned =
    server.assignments?.length ??
    (await client.botMcpServer.count({ where: { spaceId, userId, serverId: server.id } }));
  return assigned === 0;
}

/** Provision only a new private recruiting workspace; never repair or replace private choices. */
export async function ensureRecruitingWorkspace(
  prisma: PrismaClient,
  actor: Actor,
  options: WorkspaceOptions,
): Promise<{ botId: string; groupId: string }> {
  const groupId = `recruiting-${createHash("sha256")
    .update(JSON.stringify([actor.spaceId, actor.userId]))
    .digest("hex")}`;
  const spawnKey = (key: string) => `recruiting:${actor.userId}:${key}`;
  const linked = new Set<string>();
  const workspace = await prisma.$transaction(
    async (tx) => {
      await lockSpaceForContentCreation(tx, actor);
      const personal = await tx.space.findFirst({
        where: {
          id: actor.spaceId,
          createdByUserId: actor.userId,
          memberships: {
            some: { userId: actor.userId, role: "owner" },
            every: { userId: actor.userId },
          },
          organization: { members: { every: { userId: actor.userId } } },
        },
        select: { id: true },
      });
      if (!personal) throw new IsolationError("Recruiting setup requires your private Space");
      const [bots, existing] = await Promise.all([
        tx.bot.findMany({
          where: { spaceId: actor.spaceId, userId: actor.userId },
          select: {
            id: true,
            spawnKey: true,
            archivedAt: true,
            name: true,
            title: true,
            description: true,
            instructions: true,
          },
        }),
        tx.chatGroup.findFirst({
          where: { id: groupId, spaceId: actor.spaceId, userId: actor.userId },
          include: { thread: { select: { id: true } } },
        }),
      ]);
      const installed = await tx.capabilityInstall.findFirst({ where: presetWhere(actor) });
      if (!existing && installed?.version === LEGACY_PRESET_VERSION) {
        const legacy = await adoptLegacyCrew(tx, actor, installed, options);
        if (legacy) return legacy;
      }
      if (!existing && installed)
        throw new IsolationError(
          "The recruiting workspace was removed; use your existing conversations",
        );
      let ownedBots = bots;
      if (existing) {
        if (
          existing.archivedAt ||
          !existing.thread ||
          !bots.some((bot) => bot.spawnKey === spawnKey("main") && !bot.archivedAt)
        ) {
          throw new IsolationError(
            "The recruiting workspace was changed; use your existing conversations",
          );
        }
      } else {
        const kind = await recruitingComputerKind(tx, options.sandboxKind);
        ownedBots = [];
        for (const [index, role] of RECRUITING_DEFAULT_BOTS.entries()) {
          ownedBots.push(
            await createBotInTransaction(
              tx,
              actor,
              {
                name: role.name,
                title: role.title,
                description: role.description,
                instructions: role.instructions,
                color: BOT_COLORS[index % BOT_COLORS.length] ?? BOT_COLORS[0],
                notifyOnFinish: true,
                spawnKey: spawnKey(role.key),
                disabledBuiltinTools: [...RECRUITING_DISABLED_BUILTIN_TOOLS],
              },
              kind,
            ),
          );
        }
        await createGroupInTransaction(tx, actor, {
          id: groupId,
          name: "Recruiting",
          botIds: ownedBots.map((bot) => bot.id),
        });
      }
      const createdServiceIds = new Set<string>();
      if (!existing)
        for (const service of recruitingServices(options.firstPartyMcpUrl)) {
          const prior = await tx.mcpServer.findFirst({
            where: { spaceId: actor.spaceId, userId: actor.userId, slug: service.slug },
          });
          // A same-slug personal CRM connection is not a product-owned installation.
          if (prior && service.slug === "recruiting-crm") continue;
          if (
            prior &&
            (prior.endpoint !== service.endpoint || prior.transport !== "streamable_http")
          ) {
            throw new IsolationError(`The existing ${service.name} connection is customized`);
          }
          if (prior && (!prior.enabled || (await platformGrantRevoked(tx, actor, prior)))) continue;
          const server =
            prior ??
            (await tx.mcpServer.create({
              data: {
                spaceId: actor.spaceId,
                userId: actor.userId,
                slug: service.slug,
                name: service.name,
                description: service.description,
                transport: "streamable_http",
                endpoint: service.endpoint,
                secretId: undefined,
              },
            }));
          if (!prior) createdServiceIds.add(server.id);
          await tx.botMcpServer.createMany({
            data: ownedBots
              .filter(
                (bot) => !bot.archivedAt && service.bots.map(spawnKey).includes(bot.spawnKey ?? ""),
              )
              .map((bot) => ({
                spaceId: actor.spaceId,
                userId: actor.userId,
                botId: bot.id,
                serverId: server.id,
                allowAllTools: false,
                allowedTools: toolsFor(service, recruitingBotKey(bot)),
              })),
            skipDuplicates: true,
          });
        }
      if (existing) {
        if (installed) await upgradeInTransaction(tx, actor, installed, options, linked);
        else await savePreset(tx, actor, null, options.firstPartyMcpUrl);
      } else {
        const servers = await tx.mcpServer.findMany({
          where: { spaceId: actor.spaceId, userId: actor.userId },
          include: { assignments: { where: { spaceId: actor.spaceId, userId: actor.userId } } },
        });
        const baseline: ManagedPreset = {
          schemaVersion: 1,
          groupId,
          members: ownedBots.map((bot) => bot.id),
          bots: {},
          services: {},
        };
        for (const role of RECRUITING_DEFAULT_BOTS) {
          const bot = ownedBots.find((item) => item.spawnKey === spawnKey(role.key));
          if (bot) baseline.bots[role.key] = botBaseline(bot);
        }
        for (const service of recruitingServices(options.firstPartyMcpUrl)) {
          const server = servers.find((item) => item.slug === service.slug);
          if (!server) throw new IsolationError();
          if (service.slug === "recruiting-crm" && !createdServiceIds.has(server.id)) continue;
          const assignments: ManagedService["assignments"] = {};
          for (const key of service.bots) {
            const row = server.assignments.find((item) => item.botId === baseline.bots[key]?.id);
            if (row) {
              assignments[key] = { id: row.id, signature: assignmentSignature(row) };
              if (server.enabled) linked.add(row.botId);
            }
          }
          baseline.services[service.slug] = {
            id: server.id,
            signature: serviceSignature(server),
            assignments,
          };
        }
        await savePreset(tx, actor, baseline, options.firstPartyMcpUrl);
      }
      const main = ownedBots.find((bot) => bot.spawnKey === spawnKey("main"));
      if (!main) throw new IsolationError();
      await ensureGlobalConversation(
        tx,
        actor,
        ownedBots.filter((bot) => !bot.archivedAt).map((bot) => bot.id),
      );
      return { botId: main.id, groupId };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5_000,
      timeout: 15_000,
    },
  );
  warmLinkedBots(options.jobs, linked);
  return workspace;
}

// Keep the existing backfill fingerprint and warm-up order without a second service catalog.
const PLATFORM_SERVICES = [
  PEOPLE_SEARCH,
  ...RECRUITING_SERVICES.filter((service) => service !== PEOPLE_SEARCH),
];

export async function ensurePlatformServices(
  prisma: PrismaClient,
  actor: Actor,
  jobs?: WorkspaceOptions["jobs"],
): Promise<void> {
  await retireReviewer(prisma, actor);
  await ensureRecruitingGrants(prisma, actor, jobs);
  await ensureSchedulingCalendar(prisma, actor);
  await ensureGmailSends(prisma, actor);
}

type GrantScope = Pick<Actor, "spaceId" | "userId">;
export type RecruitingGrantBot = Pick<Bot, "name" | "spawnKey"> & {
  mcpServers: (Pick<BotMcpServer, "allowAllTools" | "allowedTools"> & {
    server: Pick<McpServer, "slug" | "endpoint" | "enabled">;
  })[];
};

// A returning role can open before the sign-in backfill. A complete grant snapshot needs
// no additional reads. A missing link still goes through the same locked plan as backfill.
export async function ensureRecruitingGrants(
  prisma: PrismaClient,
  actor: GrantScope,
  jobs?: WorkspaceOptions["jobs"],
  bot?: RecruitingGrantBot,
): Promise<void> {
  const key = bot && recruitingBotKey(bot);
  if (bot && !key) return;
  const linked = new Set<string>();
  try {
    for (const service of PLATFORM_SERVICES) {
      if (key && !service.bots.includes(key)) continue;
      if (bot?.mcpServers.some(({ server }) => server.slug === service.slug)) continue;
      const added = await ensurePlatformService(prisma, actor, service);
      for (const row of added) linked.add(row.botId);
    }
    await ensureSearchRunGrant(prisma, actor, linked, bot);
  } finally {
    warmLinkedBots(jobs, linked);
  }
}

/**
 * A Google Calendar the recruiter added lets Scheduling and Main book interviews on it, and a
 * Gmail they connected lets Outreach, Scheduling (proposing times) and Main send from it; each
 * booking and email still waits for the recruiter on its card. Main holds them too so it does the work itself instead of handing
 * it on (simulated 11-16, calendar-not-connected: Main handed a booking to Scheduling, which told
 * the recruiter "日历连接由 Main 管理"). Before the calendar is connected its holders' own calls
 * ask for the connection. Adds only missing grants and missing tools; nothing else changes.
 */
async function ensureGrants(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleKeys: readonly string[]; servers: { id: string }[]; tools: readonly string[] },
): Promise<void> {
  const scope = { spaceId: actor.spaceId, userId: actor.userId };
  const roles = RECRUITING_DEFAULT_BOTS.filter((item) => input.roleKeys.includes(item.key));
  if (!roles.length || !input.servers.length) return;
  const bots = await prisma.bot.findMany({
    where: {
      ...scope,
      archivedAt: null,
      OR: roles.flatMap((role) => [
        { spawnKey: `recruiting:${actor.userId}:${role.key}` },
        { name: role.name },
      ]),
    },
    select: { id: true },
  });
  if (!bots.length) return;
  const serverIds = input.servers.map((server) => server.id);
  const grants = await prisma.botMcpServer.findMany({
    where: { ...scope, botId: { in: bots.map((bot) => bot.id) }, serverId: { in: serverIds } },
    select: { botId: true, serverId: true, allowAllTools: true, allowedTools: true },
  });
  for (const grant of grants) {
    const allowed = Array.isArray(grant.allowedTools)
      ? grant.allowedTools.filter((tool): tool is string => typeof tool === "string")
      : [];
    if (grant.allowAllTools || input.tools.every((tool) => allowed.includes(tool))) continue;
    await prisma.botMcpServer.updateMany({
      where: { ...scope, botId: grant.botId, serverId: grant.serverId },
      data: { allowedTools: [...new Set([...allowed, ...input.tools])] },
    });
  }
  await prisma.botMcpServer.createMany({
    data: serverIds.flatMap((serverId) =>
      bots.map((bot) => ({
        ...scope,
        botId: bot.id,
        serverId,
        allowAllTools: false,
        allowedTools: [...input.tools],
      })),
    ),
    skipDuplicates: true,
  });
}

async function ensureSchedulingCalendar(prisma: PrismaClient, actor: Actor): Promise<void> {
  const servers = await prisma.mcpServer.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      endpoint: GOOGLE_CALENDAR_ENDPOINT,
      enabled: true,
    },
    select: { id: true },
  });
  await ensureGrants(prisma, actor, {
    roleKeys: ["scheduling", "main"],
    servers,
    tools: GOOGLE_CALENDAR_SCHEDULING_TOOLS,
  });
}

async function ensureGmailSends(prisma: PrismaClient, actor: Actor): Promise<void> {
  const servers = await prisma.mcpServer.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      endpoint: GMAIL_MCP_ENDPOINT,
      enabled: true,
      secretId: { not: null },
    },
    select: { id: true },
  });
  await ensureGrants(prisma, actor, {
    roleKeys: ["outreach", "scheduling", "main"],
    servers,
    tools: [...GMAIL_DRAFT_TOOLS, ...GMAIL_SEND_TOOLS],
  });
}

/**
 * The quality check is retired for every account: the search grades people. A crew's Reviewer is
 * archived and taken out of every conversation, so no roster offers it, nothing hands it work
 * and a new role, which takes its team from the Kruit conversation, never gets it as a member.
 * Its messages and the grades it saved stay. A Reviewer with a turn in flight is left for the
 * next pass.
 */
async function retireReviewer(prisma: PrismaClient, actor: Actor): Promise<void> {
  const scope = { spaceId: actor.spaceId, userId: actor.userId };
  const reviewers = await prisma.bot.findMany({
    where: {
      ...scope,
      OR: [
        { spawnKey: `recruiting:${actor.userId}:reviewer` },
        // Crews older than spawn keys got theirs by name and title.
        { spawnKey: null, name: "Reviewer", title: "Quality check" },
      ],
      runs: { none: { status: { in: [...TURN_IN_FLIGHT_STATUSES] } } },
    },
    select: { id: true, archivedAt: true },
  });
  if (!reviewers.length) return;
  const ids = reviewers.map((bot) => bot.id);
  const active = reviewers.filter((bot) => !bot.archivedAt).map((bot) => bot.id);
  await prisma.$transaction([
    prisma.chatGroupMember.deleteMany({ where: { botId: { in: ids } } }),
    ...(active.length
      ? [
          prisma.routine.updateMany({
            where: { botId: { in: active } },
            data: { active: false, nextRunAt: null },
          }),
          prisma.bot.updateMany({
            where: { id: { in: active }, archivedAt: null },
            data: { archivedAt: new Date(), pinned: false },
          }),
        ]
      : []),
  ]);
}

/** Bump when a backfill step changes what it applies without changing the defaults it reads. */
const BACKFILL_REVISION = 1;
const BACKFILL_SAVE_EVERY = 50;
const backfillKey = (options: { sandboxKind: string; firstPartyMcpUrl?: string }) =>
  digest([
    BACKFILL_REVISION,
    catalogDigest(options.firstPartyMcpUrl),
    legacyDigest(options.firstPartyMcpUrl),
    [SEARCH_UPGRADE],
    PLATFORM_SERVICES.map((service) => service.slug),
    options.sandboxKind,
  ]);

/**
 * Bring every private account to the current recruiting defaults now, including accounts without a crew,
 * instead of waiting for each person to open the app. Each account is independent: one that
 * fails is logged by the caller's handler and the rest continue.
 *
 * The walk runs once per set of defaults, like a data migration: it saves the account it reached,
 * so a restart resumes there and a finished walk costs one read. Accounts created later are set
 * up when they sign up. Returns the accounts brought up to date in this pass.
 */
export async function backfillRecruitingCrews(
  prisma: PrismaClient,
  options: WorkspaceOptions & { signal?: AbortSignal },
  onError: (error: unknown) => void,
): Promise<number> {
  const key = backfillKey(options);
  const progress = await prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { recruitingBackfillKey: true, recruitingBackfillCursor: true },
  });
  const resumeAfter =
    progress?.recruitingBackfillKey === key ? progress.recruitingBackfillCursor : "";
  if (resumeAfter === null) return 0;
  // Never create the settings row: the first sign-up creates it with the deployment's sign-up policy.
  const save = (cursor: string | null) =>
    prisma.deploymentSettings.updateMany({
      where: { id: "default" },
      data: { recruitingBackfillKey: key, recruitingBackfillCursor: cursor },
    });
  const memberships = await prisma.spaceMember.findMany({
    where: { role: "owner", space: { isDefault: true, deletingAt: null } },
    select: {
      spaceId: true,
      userId: true,
      space: {
        select: {
          createdByUserId: true,
          memberships: { select: { userId: true } },
          organization: { select: { members: { select: { userId: true } } } },
        },
      },
    },
  });
  const leads = memberships.filter(
    (member) =>
      member.space.createdByUserId === member.userId &&
      member.space.memberships.every((row) => row.userId === member.userId) &&
      member.space.organization.members.every((row) => row.userId === member.userId),
  );
  const emails = new Map(
    (
      await prisma.user.findMany({
        where: { id: { in: [...new Set(leads.map((lead) => lead.userId))] } },
        select: { id: true, email: true },
      })
    ).map((user) => [user.id, user.email]),
  );
  const position = (lead: { spaceId: string; userId: string }) => `${lead.spaceId}:${lead.userId}`;
  const pending = leads
    .filter((lead) => position(lead) > resumeAfter)
    .sort((a, b) => (position(a) < position(b) ? -1 : 1));
  let done = 0;
  let reached = resumeAfter;
  for (const [index, lead] of pending.entries()) {
    // Stop with the pool, not after it: the rest would only fail, one logged error each.
    if (options.signal?.aborted) {
      await save(reached);
      return done;
    }
    if (index && index % BACKFILL_SAVE_EVERY === 0) await save(reached);
    reached = position(lead);
    const email = emails.get(lead.userId);
    if (!email) continue;
    const actor: Actor = {
      spaceId: lead.spaceId,
      userId: lead.userId,
      email,
      isDeploymentOwner: false,
    };
    try {
      const installed = await prisma.capabilityInstall.findFirst({ where: presetWhere(actor) });
      if (installed && installed.version !== LEGACY_PRESET_VERSION) {
        const home = await prisma.chatGroup.findFirst({
          where: {
            id: recruitingHomeGroupId(actor),
            userId: actor.userId,
            spaceId: actor.spaceId,
          },
          select: { archivedAt: true },
        });
        if (!home || home.archivedAt) {
          done += 1;
          continue;
        }
      }
      if (!installed) await ensureRecruitingWorkspace(prisma, actor, options);
      await upgradeRecruitingWorkspace(prisma, actor, options);
      await ensurePlatformServices(prisma, actor, options.jobs);
      await prisma.$transaction(async (tx) => {
        await lockSpaceForContentCreation(tx, actor);
        const installed = await tx.capabilityInstall.findFirst({ where: presetWhere(actor) });
        if (!installed) return;
        if (installed.version === LEGACY_PRESET_VERSION) {
          await adoptLegacyCrew(tx, actor, installed, options);
          return;
        }
        const group = await tx.chatGroup.findFirst({
          where: {
            id: recruitingHomeGroupId(actor),
            spaceId: actor.spaceId,
            userId: actor.userId,
            archivedAt: null,
          },
          include: { members: { include: { bot: true } } },
        });
        if (!group || group.archivedAt) return;
        const active = group.members.filter(
          (member) =>
            !member.bot.archivedAt &&
            member.bot.userId === actor.userId &&
            member.bot.spaceId === actor.spaceId,
        );
        if (!active.some((member) => member.bot.spawnKey === `recruiting:${actor.userId}:main`))
          return;
        if (active.length >= 2)
          await ensureGlobalConversation(
            tx,
            actor,
            active.map((member) => member.bot.id),
          );
      });
      await ensureKruitWatch(prisma, actor);
      done += 1;
    } catch (error) {
      onError(error);
    }
  }
  await save(null);
  return done;
}

// Only the legacy advanced-search grant gains paid runs. Outreach keeps its web-only grant.
const SEARCH_UPGRADE = {
  roles: PEOPLE_SEARCH.bots.filter((key) => toolsFor(PEOPLE_SEARCH, key).includes("agent_run")),
  endpoint: PEOPLE_SEARCH.endpoint,
  requires: "web_search_advanced_exa",
  add: ["agent_run"] as const,
};

async function ensureSearchRunGrant(
  prisma: PrismaClient,
  actor: GrantScope,
  linked: Set<string>,
  bot?: RecruitingGrantBot,
): Promise<void> {
  const scope = { spaceId: actor.spaceId, userId: actor.userId };
  const {
    roles,
    endpoint,
    requires,
    add: [run],
  } = SEARCH_UPGRADE;
  const missingRun = (grant: Pick<BotMcpServer, "allowAllTools" | "allowedTools">) => {
    const tools = grant.allowedTools;
    return (
      !grant.allowAllTools &&
      Array.isArray(tools) &&
      tools.includes(requires) &&
      !tools.includes(run)
    );
  };
  if (bot && !roles.includes(recruitingBotKey(bot) ?? "")) return;
  if (
    bot &&
    !bot.mcpServers.some(
      (grant) =>
        grant.server.enabled &&
        grant.server.slug === PEOPLE_SEARCH.slug &&
        grant.server.endpoint === endpoint &&
        missingRun(grant),
    )
  )
    return;
  const grants = await prisma.botMcpServer.findMany({
    where: {
      ...scope,
      allowAllTools: false,
      server: {
        ...scope,
        slug: PEOPLE_SEARCH.slug,
        endpoint,
        transport: "streamable_http",
        enabled: true,
      },
      bot: {
        ...scope,
        archivedAt: null,
        OR: roleBots(actor.userId, roles),
      },
    },
  });
  for (const grant of grants) {
    if (!missingRun(grant) || !Array.isArray(grant.allowedTools)) continue;
    const changed = await prisma.botMcpServer.updateMany({
      where: {
        id: grant.id,
        ...scope,
        allowAllTools: false,
        allowedTools: { equals: grant.allowedTools },
      },
      data: { allowedTools: [...grant.allowedTools, run] },
    });
    if (changed.count) linked.add(grant.botId);
  }
}

function toolsFor(service: RecruitingService, key: string | undefined): string[] {
  return service.toolsByBot?.[key ?? ""] ?? service.tools;
}

// Only pre-preset bots use names. A renamed specialist retains its assigned role.
function roleBots(userId: string, keys: readonly string[]) {
  return RECRUITING_DEFAULT_BOTS.filter((role) => keys.includes(role.key)).flatMap((role) => [
    { spawnKey: `recruiting:${userId}:${role.key}` },
    {
      name: role.name,
      OR: [{ spawnKey: null }, { NOT: { spawnKey: { startsWith: "recruiting:" } } }],
    },
  ]);
}

async function ensurePlatformService(
  prisma: PrismaClient,
  actor: GrantScope,
  service: RecruitingService,
) {
  if (isProductLookupCredential(service.slug))
    throw new Error(
      `${service.slug} is a deployment credential for contacts__find_emails, not a customer connection.`,
    );
  const scope = { spaceId: actor.spaceId, userId: actor.userId };
  const plan = async (
    client: Pick<PrismaClient, "capabilityInstall" | "mcpServer" | "bot" | "botMcpServer">,
  ) => {
    // Only a recruiting crew: the account has the recruiting defaults and its lead.
    const hasCrew = (await client.capabilityInstall.count({ where: presetWhere(actor) })) > 0;
    const lead = hasCrew
      ? await client.bot.findFirst({
          where: { ...scope, archivedAt: null, OR: roleBots(actor.userId, ["main"]) },
          select: { id: true },
        })
      : null;
    const server =
      hasCrew && lead
        ? await client.mcpServer.findFirst({
            where: { ...scope, slug: service.slug },
            select: { id: true, endpoint: true, transport: true, secretId: true, enabled: true },
          })
        : null;
    const mismatched = Boolean(
      server &&
        (server.endpoint !== service.endpoint ||
          server.transport !== "streamable_http" ||
          !server.enabled),
    );
    const revoked = server && !mismatched ? await platformGrantRevoked(client, scope, server) : false;
    const bots =
      hasCrew && lead && !mismatched && !revoked
        ? await client.bot.findMany({
            where: {
              ...scope,
              archivedAt: null,
              OR: roleBots(actor.userId, service.bots),
              ...(server ? { NOT: { mcpServers: { some: { serverId: server.id } } } } : {}),
            },
            select: { id: true, name: true, spawnKey: true },
          })
        : [];
    if (
      platformGrantDecision({
        hasCrew,
        hasLead: Boolean(lead),
        mismatched,
        revoked,
        missingBotCount: bots.length,
      }) !== "grant"
    )
      return null;
    return { server, bots };
  };
  if (!(await plan(prisma))) return [];
  return prisma.$transaction(async (tx) => {
    await lockSpaceForContentCreation(tx, actor);
    const todo = await plan(tx);
    if (!todo) return [];
    const server =
      todo.server ??
      (await tx.mcpServer.create({
        data: {
          ...scope,
          slug: service.slug,
          name: service.name,
          description: service.description,
          transport: "streamable_http",
          endpoint: service.endpoint,
        },
      }));
    return tx.botMcpServer.createManyAndReturn({
      select: { botId: true },
      data: todo.bots.map((bot) => ({
        ...scope,
        botId: bot.id,
        serverId: server.id,
        allowAllTools: false,
        allowedTools: toolsFor(service, recruitingBotKey(bot)),
      })),
      skipDuplicates: true,
    });
  });
}
