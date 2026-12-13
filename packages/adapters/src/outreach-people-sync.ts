import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  BackgroundJobPayloads,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { outreachSyncJob } from "@rakazo/adapter-kit";
import type { OutreachPersonObservation, PrismaClient } from "@rakazo/db";
import { outreachPeopleObservedAt, saveOutreachPeople } from "@rakazo/db";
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
  const row =
    "roleCampaignId" in payload
      ? await deps.prisma.recruitingRoleCampaign.findFirst({
          where: { id: payload.roleCampaignId, userId: payload.userId, spaceId: payload.spaceId },
          select: { mcpServerId: true, campaignId: true, roleId: true },
        })
      : // Armed from a Sent emails listing, which names the role's campaign and its connection.
        {
          mcpServerId: payload.mcpServerId,
          campaignId: payload.campaignId,
          roleId: payload.roleId,
        };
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
  const read = async (tool: "get_campaign" | "list_leads", args: Record<string, unknown>) => {
    for await (const event of deps.connector!.execute(
      {
        tool: `native_instantly_${tool}`,
        route: {
          connectorId: "mcp",
          resourceId: assignment.server.id,
          resourceRevision: assignment.server.revision,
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
  const sending = people.some((person) => person.status === "waiting" || person.status === "sent");
  if (campaign.status === ACTIVE && sending)
    await deps.jobs.enqueue(outreachSyncJob(payload, new Date(now.getTime() + OUTREACH_SYNC_MS)));
}

/**
 * The mail connection assignment the people reads ride: one that grants the mailbox reads
 * (requireMcpToolAssignment), on the official mail endpoint. On prod some bots carry the mail
 * connection with a narrower tool list, and a pass run as one of them failed every time ("MCP tool
 * is not assigned to this bot").
 */
function mailReadAssignment(
  prisma: Pick<PrismaClient, "botMcpServer">,
  actor: { userId: string; spaceId: string },
  serverId: string,
) {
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
        { allowedTools: { array_contains: ["get_email", "list_emails"] } },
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
 * The Sent emails pages list the campaigns roles set up; their own sends arm a pass, but a pass
 * that failed for good (the prod bot-choice failure of 12-13) or a campaign never observed would
 * leave its people missing. When a listed campaign's people were not observed within the last pass
 * interval, one pass is queued for it. A campaign a role lists from the bound CRM is skipped: the
 * account's mail connection cannot read it, and its people come from the stored Contacts record
 * (readSentPeople). A waiting pass is left alone. Never fails the read.
 */
export async function armListedCampaignSyncs(
  deps: {
    prisma: Pick<PrismaClient, "$queryRaw">;
    jobs?: Pick<JobPublisher, "enqueue">;
  },
  actor: { userId: string; spaceId: string },
  listed: readonly { roleId: string; serverId: string | null; campaignId: string; crm?: boolean }[],
  now = new Date(),
): Promise<void> {
  if (!deps.jobs) return;
  const passes = listed.flatMap((item) =>
    item.serverId && !item.crm
      ? [{ roleId: item.roleId, mcpServerId: item.serverId, campaignId: item.campaignId }]
      : [],
  );
  if (!passes.length) return;
  try {
    const observed = await outreachPeopleObservedAt(
      deps.prisma,
      actor,
      passes.map((item) => item.campaignId),
    );
    for (const pass of passes) {
      const at = observed.get(pass.campaignId);
      if (at && now.getTime() - at.getTime() < OUTREACH_SYNC_MS) continue;
      await deps.jobs.enqueue(
        outreachSyncJob({ userId: actor.userId, spaceId: actor.spaceId, ...pass }, now),
      );
    }
  } catch (error) {
    getLogger().warn("recruiting_outreach.arm_listed_failed", {
      error: error instanceof Error ? error.name : "Unknown error",
    });
  }
}
