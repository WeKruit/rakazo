import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  BackgroundJobPayloads,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { outreachSyncJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db"
import type { OutreachPersonObservation } from "@rakazo/domain/outreach";
import { applyOutreachStatusToReminders, saveOutreachPeople, staleRoleCampaigns } from "@rakazo/domain/outreach";
import { INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { nextSendWindow } from "./instantly-native-writes.js";

/**
 * The Sent emails page's people come from a stored observation of each role campaign's leads
 * (read standard: no mail service call while a page answers). This pass reads the leads and the
 * campaign through the same native reads the role page and the agent use, on the account's own
 * mail connection, and saves one row per person. A send or a reply starts it at once; while the
 * campaign sends, it comes back every 15 minutes.
 */
export const OUTREACH_SYNC_MS = 15 * 60_000;
/** Campaign statuses at the mail service: active, or paused with people still to email. */
const ACTIVE = 1;
const PAUSED = 2;
const MAX_LEAD_PAGES = 20;

type Payload = BackgroundJobPayloads["recruiting_outreach.sync"];
type Lead = Record<string, unknown>;

const time = (value: unknown) => {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
};

/** One person's state as the mail service reports it; the lead codes are the provider's own. */
export function outreachPersonFromLead(
  lead: Lead,
  campaign: Record<string, unknown> | undefined,
  now = new Date(),
): OutreachPersonObservation | null {
  if (typeof lead.email !== "string" || !lead.email.includes("@")) return null;
  const lastSentAt = time(lead.timestamp_last_contact);
  const lastReplyAt = time(lead.timestamp_last_reply);
  const replies = typeof lead.email_reply_count === "number" ? lead.email_reply_count : 0;
  const base = {
    email: lead.email,
    queuedAt: time(lead.timestamp_created),
    lastSentAt,
    lastReplyAt,
    interest: typeof lead.lt_interest_status === "number" ? lead.lt_interest_status : null,
  };
  if (lastReplyAt || replies > 0) return { ...base, status: "replied" };
  if (lead.status === -1) return { ...base, status: "bounced" };
  if (lead.status === -2) return { ...base, status: "unsubscribed" };
  if (lead.status === 2 || campaign?.status === PAUSED)
    return { ...base, status: lastSentAt ? "sent" : "paused" };
  if (lastSentAt) return { ...base, status: "sent" };
  // Completed or skipped without an email: the mail service will not email them.
  if (lead.status === 3 || lead.status === -3) return { ...base, status: "stopped" };
  const window = campaign?.status === ACTIVE ? nextSendWindow(campaign, now) : null;
  return {
    ...base,
    status: "waiting",
    nextAt: window && !window.now ? new Date(window.at) : null,
  };
}

export async function syncOutreachPeople(
  deps: {
    prisma: PrismaClient;
    jobs: Pick<JobPublisher, "enqueue">;
    connector?: Pick<ConnectorProvider, "execute">;
  },
  payload: Payload,
  now = new Date(),
): Promise<void> {
  const skipped = (reason: string) =>
    getLogger().info("recruiting_outreach.sync.skipped", { ...payload, reason });
  if (!deps.connector) return skipped("no connector");
  const row = await deps.prisma.recruitingRoleCampaign.findFirst({
    where: { id: payload.roleCampaignId, userId: payload.userId, spaceId: payload.spaceId },
    select: { mcpServerId: true, campaignId: true, roleId: true, state: true },
  });
  if (!row) return skipped("no role campaign");
  const assignment = await mailReadAssignment(deps.prisma, payload, row.mcpServerId);
  if (!assignment) return skipped("no mail connection");
  const context: AdapterContext = {
    operationId: randomUUID(),
    traceId: randomUUID(),
    userId: payload.userId,
    spaceId: payload.spaceId,
    botId: assignment.botId,
    signal: AbortSignal.timeout(60_000),
  };
  const read = async (
    tool: "get_campaign" | "list_leads" | "pause_campaign" | "ensure_role_campaign",
    args: Record<string, unknown>,
    on: MailAssignment = assignment,
  ) => {
    for await (const event of deps.connector!.execute(
      {
        tool: `native_instantly_${tool}`,
        route: {
          connectorId: "mcp",
          resourceId: on.server.id,
          resourceRevision: on.server.revision,
          toolName: `native_instantly_${tool}`,
        },
        args,
        executionId: randomUUID(),
      },
      context,
    )) {
      if (event.type === "error") throw new OutreachReadError(event.message, event.status);
      if (event.type !== "result") continue;
      const content = (event.data as { structuredContent?: { result?: unknown } }).structuredContent
        ?.result;
      return content && typeof content === "object" ? (content as Record<string, unknown>) : {};
    }
    return {};
  };
  let campaign: Record<string, unknown>;
  try {
    campaign = await read("get_campaign", { campaign_id: row.campaignId });
  } catch (error) {
    // The mail service no longer has this campaign (a deleted test role, a removed campaign):
    // there is nothing left to read, and retrying only fails again. Stored people stay.
    if (error instanceof OutreachReadError && error.status === 404)
      return skipped("campaign gone");
    throw error;
  }
  const leads: Lead[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_LEAD_PAGES; page++) {
    const listed = await read("list_leads", {
      campaign_id: row.campaignId,
      limit: 100,
      ...(after ? { starting_after: after } : {}),
    });
    const items = Array.isArray(listed.items) ? (listed.items as Lead[]) : [];
    leads.push(...items);
    // The mail service returns a cursor after every page, its last one included: a short page ends.
    const next = listed.next_starting_after;
    if (items.length < 100 || typeof next !== "string" || next === "" || next === after) break;
    after = next;
  }
  const people = leads.flatMap((lead) => outreachPersonFromLead(lead, campaign, now) ?? []);
  await saveOutreachPeople(
    deps.prisma,
    {
      userId: payload.userId,
      spaceId: payload.spaceId,
      mcpServerId: row.mcpServerId,
      campaignId: row.campaignId,
      roleId: row.roleId,
    },
    people,
    now,
  );
  await applyOutreachStatusToReminders(
    deps.prisma,
    { userId: payload.userId, spaceId: payload.spaceId, roleId: row.roleId },
    people,
    now,
  );
  await stopFollowUpsAfterFirst(deps.prisma, payload, row, people, read);
  await restoreHoursAfterSentNow(deps.prisma, payload, row, people, read);
  const sending = people.some((person) => person.status === "waiting" || person.status === "sent");
  if (campaign.status === ACTIVE && sending)
    await deps.jobs.enqueue(outreachSyncJob(payload, new Date(now.getTime() + OUTREACH_SYNC_MS)));
}

/**
 * Follow-up stops the recruiter asked for before a person's first email went out (stopAfterFirst on
 * the role campaign, instantly-native-writes.ts stopAfterFirstEmail) are applied once this read
 * sees that email sent, through the same pause_campaign write the agent uses. A stop that fails is
 * logged and tried again on the next pass; it never fails the read.
 */
export async function stopFollowUpsAfterFirst(
  prisma: Pick<PrismaClient, "botMcpServer">,
  actor: { userId: string; spaceId: string },
  row: { mcpServerId: string; roleId: string | null; state: unknown },
  people: readonly OutreachPersonObservation[],
  write: MailWrite,
) {
  const pending = (row.state as { stopAfterFirst?: unknown } | null)?.stopAfterFirst;
  if (!row.roleId || !Array.isArray(pending) || !pending.length) return;
  const sent = new Set(
    people.filter((person) => person.lastSentAt).map((person) => person.email.trim().toLowerCase()),
  );
  const due = pending.filter((email): email is string => typeof email === "string" && sent.has(email));
  if (!due.length) return;
  const writer = await mailReadAssignment(prisma, actor, row.mcpServerId, ["pause_campaign"]);
  if (!writer) return void getLogger().warn("recruiting_outreach.stop_after_first.no_writer", { roleId: row.roleId });
  for (const email of due)
    try {
      await write("pause_campaign", { email, scope: "role", role_id: row.roleId }, writer);
    } catch (error) {
      getLogger().warn("recruiting_outreach.stop_after_first.failed", { roleId: row.roleId, error: String(error) });
    }
}

type MailWrite = (
  tool: "pause_campaign" | "ensure_role_campaign",
  args: Record<string, unknown>,
  on: MailAssignment,
) => Promise<Record<string, unknown>>;

/**
 * The role's sending hours held while emails the recruiter sent now were waiting (heldHours and
 * sentNow on the role campaign, instantly-native-writes.ts) go back on once this read sees all of
 * them sent, through ensure_role_campaign, which applies held hours. Follow-ups then keep the
 * role's hours (op-set 12-20: after a send-now they stayed open to any time).
 */
export async function restoreHoursAfterSentNow(
  prisma: Pick<PrismaClient, "botMcpServer">,
  actor: { userId: string; spaceId: string },
  row: { mcpServerId: string; roleId: string | null; state: unknown },
  people: readonly OutreachPersonObservation[],
  write: MailWrite,
) {
  const state = row.state as { heldHours?: unknown; sentNow?: unknown } | null;
  if (!row.roleId || !state?.heldHours) return;
  const sent = new Set(
    people.filter((person) => person.lastSentAt).map((person) => person.email.trim().toLowerCase()),
  );
  const waiting = Array.isArray(state.sentNow)
    ? state.sentNow.filter((email) => typeof email !== "string" || !sent.has(email.trim().toLowerCase()))
    : [];
  if (waiting.length) return;
  const writer = await mailReadAssignment(prisma, actor, row.mcpServerId, ["ensure_role_campaign"]);
  if (!writer) return void getLogger().warn("recruiting_outreach.held_hours.no_writer", { roleId: row.roleId });
  try {
    await write("ensure_role_campaign", { role_id: row.roleId }, writer);
  } catch (error) {
    getLogger().warn("recruiting_outreach.held_hours.failed", { roleId: row.roleId, error: String(error) });
  }
}

/**
 * The mail connection assignment the people reads ride: one that grants the mailbox reads
 * (requireMcpToolAssignment), on the official mail endpoint. On prod some bots carry the mail
 * connection with a narrower tool list, and a pass run as one of them failed every time ("MCP tool
 * is not assigned to this bot").
 */
type MailAssignment = { botId: string; server: { id: string; revision: number } };

function mailReadAssignment(
  prisma: Pick<PrismaClient, "botMcpServer">,
  actor: { userId: string; spaceId: string },
  serverId: string,
  tools: string[] = ["get_email", "list_emails"],
): Promise<MailAssignment | null> {
  return prisma.botMcpServer.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      server: {
        id: serverId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        enabled: true,
        endpoint: INSTANTLY_MCP_ENDPOINT,
        transport: "streamable_http",
      },
      OR: [
        { allowAllTools: true },
        { allowedTools: { array_contains: tools } },
      ],
    },
    orderBy: { botId: "asc" },
    include: { server: { select: { id: true, revision: true } } },
  });
}

class OutreachReadError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Writes that change whom a role campaign emails or whether it sends. */
const SEND_WRITES = new Set(
  ["activate_campaign", "pause_campaign", "add_shortlist_leads"].map(
    (name) => `native_instantly_${name}`,
  ),
);

/**
 * After a send write completes, its campaign's people are read again at once, so the Sent emails
 * page shows the send within seconds instead of at the next 15-minute pass. Never fails the write.
 */
export async function armOutreachSync(
  deps: {
    prisma: Pick<PrismaClient, "recruitingRoleCampaign">;
    jobs?: Pick<JobPublisher, "enqueue">;
  },
  context: Pick<AdapterContext, "userId" | "spaceId">,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
): Promise<void> {
  if (!deps.jobs || !SEND_WRITES.has(toolName)) return;
  const campaignId =
    (typeof args.campaign_id === "string" && args.campaign_id) ||
    (result &&
    typeof result === "object" &&
    typeof (result as { campaignId?: unknown }).campaignId === "string"
      ? (result as { campaignId: string }).campaignId
      : undefined);
  if (!campaignId) return;
  try {
    const rows = await deps.prisma.recruitingRoleCampaign.findMany({
      where: {
        userId: context.userId,
        spaceId: context.spaceId,
        mcpServerId: serverId,
        campaignId,
      },
      select: { id: true },
    });
    for (const row of rows)
      await deps.jobs.enqueue(
        outreachSyncJob({
          userId: context.userId,
          spaceId: context.spaceId,
          roleCampaignId: row.id,
        }),
      );
  } catch (error) {
    getLogger().warn("recruiting_outreach.sync.not_armed", { campaignId, error: String(error) });
  }
}

/**
 * Opening Sent emails queues one pass for each of the account's role campaigns whose people were
 * not observed within the last pass interval (a pass that failed for good, as on prod 12-13, or a
 * campaign never observed). A waiting pass is left alone. Never fails the read.
 */
export async function armStaleRoleCampaigns(
  deps: {
    prisma: Pick<PrismaClient, "$queryRaw">;
    jobs?: Pick<JobPublisher, "enqueue">;
  },
  actor: { userId: string; spaceId: string },
  now = new Date(),
): Promise<void> {
  if (!deps.jobs) return;
  try {
    const stale = await staleRoleCampaigns(
      deps.prisma,
      actor,
      new Date(now.getTime() - OUTREACH_SYNC_MS),
    );
    for (const roleCampaignId of stale)
      await deps.jobs.enqueue(
        outreachSyncJob({ userId: actor.userId, spaceId: actor.spaceId, roleCampaignId }, now),
      );
  } catch (error) {
    getLogger().warn("recruiting_outreach.arm_stale_failed", {
      error: error instanceof Error ? error.name : "Unknown error",
    });
  }
}
