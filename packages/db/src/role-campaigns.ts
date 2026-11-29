import type { Prisma, PrismaClient } from "./client.js";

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

/** The role campaigns matching `where`, each with its binding. */
export async function listRoleCampaigns(
  prisma: Db,
  where: Prisma.RecruitingRoleCampaignWhereInput,
  orderBy: Prisma.RecruitingRoleCampaignOrderByWithRelationInput = { createdAt: "asc" },
) {
  const rows = await prisma.recruitingRoleCampaign.findMany({ where, orderBy });
  return rows.map((row) => ({ row, binding: roleCampaignBinding(row) }));
}
