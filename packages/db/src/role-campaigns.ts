import { Prisma, type PrismaClient } from "./client.js";

/**
 * A role's campaigns on a sending connection, one row each (audit 11 D12): the role, connection
 * and campaign are columns, and what the role keeps about the campaign is its state.
 */

export type RoleCampaignLink = "own" | "history" | "sequence";

/** A role campaign as the sending tools use it: its state with the campaign's id, name and mailbox. */
export type RoleCampaignBinding = Record<string, unknown> & {
  campaignId: string;
  campaignName?: string;
  eaccount?: string;
};

type Db = Pick<PrismaClient, "recruitingRoleCampaign">;
type Row = Prisma.RecruitingRoleCampaignGetPayload<object>;

export const roleCampaignKey = (serverId: string, roleId: string) =>
  `instantly-role-campaign:${serverId}:${roleId}`;
export const roleHistoryKey = (serverId: string, roleId: string) =>
  `${roleCampaignKey(serverId, roleId)}:history`;
export const roleSequenceKey = (serverId: string, roleId: string, campaignId: string) =>
  `${roleCampaignKey(serverId, roleId)}:campaign:${campaignId}`;

/** The row's binding: its state with the campaign columns on top. */
export function roleCampaignBinding(row: Row): RoleCampaignBinding {
  return {
    ...(row.state as Record<string, unknown>),
    campaignId: row.campaignId,
    ...(row.campaignName !== null ? { campaignName: row.campaignName } : {}),
    ...(row.eaccount !== null ? { eaccount: row.eaccount } : {}),
  };
}

function columns(binding: RoleCampaignBinding) {
  const { campaignId, campaignName, eaccount, ...state } = binding;
  return {
    campaignId,
    campaignName: typeof campaignName === "string" ? campaignName : null,
    eaccount: typeof eaccount === "string" ? eaccount : null,
    state: state as Prisma.InputJsonValue,
  };
}

/** The role campaign saved under this key, with its row. */
export async function findRoleCampaign(prisma: Db, key: string) {
  const row = await prisma.recruitingRoleCampaign.findUnique({ where: { key } });
  return row ? { row, binding: roleCampaignBinding(row) } : null;
}

/** Saves a new role campaign under its key; an existing one is left as it is. */
export async function createRoleCampaign(
  prisma: Db,
  input: {
    key: string;
    spaceId: string;
    userId: string;
    roleId: string;
    mcpServerId: string;
    runId?: string | null;
    link: RoleCampaignLink;
  },
  binding: RoleCampaignBinding,
) {
  return prisma.recruitingRoleCampaign.upsert({
    where: { key: input.key },
    create: { ...input, runId: input.runId ?? null, ...columns(binding) },
    update: {},
  });
}

/** Replaces what a role campaign keeps, campaign columns included. */
export async function saveRoleCampaign(prisma: Db, id: string, binding: RoleCampaignBinding) {
  return prisma.recruitingRoleCampaign.update({ where: { id }, data: columns(binding) });
}

/** Original candidate keys and addresses recorded by the role campaign's lead readback. */
export function* roleCampaignLeadAddresses(
  bindings: readonly { binding: RoleCampaignBinding }[],
  requireLeadId = false,
) {
  for (const { binding } of bindings) {
    const leads = (binding as { leads?: Record<string, { email?: unknown; leadId?: unknown }> })
      .leads;
    for (const [key, lead] of Object.entries(leads ?? {}))
      if (
        typeof lead?.email === "string" &&
        (!requireLeadId || (typeof lead.leadId === "string" && lead.leadId.length))
      )
        yield [key, lead.email] as const;
  }
}

/** The role campaigns matching `where`, each with its binding. */
export async function listRoleCampaigns(
  prisma: Db,
  where: Prisma.RecruitingRoleCampaignWhereInput,
  orderBy: Prisma.RecruitingRoleCampaignOrderByWithRelationInput = { createdAt: "asc" },
) {
  const rows = await prisma.recruitingRoleCampaign.findMany({ where, orderBy });
  return rows.map((row) => ({ row, binding: roleCampaignBinding(row) }));
}

/**
 * A saved draft's verified readback becomes its role campaigns' observation, unless theirs is
 * from a newer source revision or later. Stats read for the same revision are kept. Like the
 * Sequence page's own observation write, it leaves `updatedAt` alone.
 */
export async function rememberDraftObservation(
  prisma: Pick<PrismaClient, "$executeRaw">,
  owner: { spaceId: string; userId: string; roleId: string; mcpServerId: string },
  observation: {
    version: number;
    sourceRevision: number;
    observedAt: string;
    campaign: Record<string, unknown> & { id: string };
  },
) {
  return prisma.$executeRaw(Prisma.sql`
    UPDATE recruiting_role_campaigns c
    SET state=jsonb_set(c.state,'{__rakazoSequenceObservation}',${JSON.stringify(observation)}::jsonb ||
      CASE WHEN c.state->'__rakazoSequenceObservation'->>'sourceRevision'=${String(observation.sourceRevision)}
        AND jsonb_typeof(c.state->'__rakazoSequenceObservation'->'stats')='object'
        THEN jsonb_build_object('stats',c.state->'__rakazoSequenceObservation'->'stats','statsObservedAt',c.state->'__rakazoSequenceObservation'->'statsObservedAt')
        ELSE '{}'::jsonb END)
    WHERE c."spaceId"=${owner.spaceId} AND c."userId"=${owner.userId} AND c."roleId"=${owner.roleId}
      AND c."mcpServerId"=${owner.mcpServerId} AND c."campaignId"=${observation.campaign.id}
      AND (c.state->'__rakazoSequenceObservation'->>'sourceRevision' IS NULL
        OR (c.state->'__rakazoSequenceObservation'->>'sourceRevision')::int<${observation.sourceRevision}
        OR ((c.state->'__rakazoSequenceObservation'->>'sourceRevision')::int=${observation.sourceRevision}
          AND (c.state->'__rakazoSequenceObservation'->>'observedAt' IS NULL
            OR c.state->'__rakazoSequenceObservation'->>'observedAt'<=${observation.observedAt})))
  `);
}
