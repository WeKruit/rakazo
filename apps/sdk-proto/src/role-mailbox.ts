import type { Actor } from "@rakazo/contracts";
import { createRoleCampaign, listRoleCampaigns, projectRecruitingInboxMessages, roleSequenceKey, type PrismaClient } from "@rakazo/db";
import { readInstantlyEmail } from "../../../packages/adapters/src/instantly-reply.ts";
import { instantlyInboxRow } from "../../../packages/adapters/src/recruiting-live-correspondence.ts";

type Row = Record<string, unknown>;
export type RoleMailbox = Awaited<ReturnType<typeof createRoleMailbox>>;

/** The provider connection belongs to the account. A role sees its bound campaigns and the
 * exact uncampaigned messages the recruiter brought into that role. */
export async function createRoleMailbox(prisma: PrismaClient, actor: Actor, base: string, sender: string) {
  const owner = { userId: actor.userId, spaceId: actor.spaceId };
  const source = await prisma.mcpServer.create({ data: { ...owner, name: "Recruiting mailbox", slug: "journey-mail",
    transport: "http", endpoint: base + "/mail" } });
  async function api(path: string, data?: Row): Promise<Row> {
    const response = await fetch(base + "/instantly/api/v2/emails" + path, {
      method: data ? "POST" : "GET", headers: { authorization: "Bearer emulated", "content-type": "application/json" },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    if (!response.ok) throw new Error("Mailbox record unavailable");
    return await response.json() as Row;
  }
  const active = (roleId: string) => prisma.recruitingRole.findFirstOrThrow({ where: { ...owner, id: roleId, archivedAt: null,
    sourceThread: { ...owner, activeRecruitingRoleId: roleId } }, select: { id: true } });
  async function grants(roleId: string) {
    await active(roleId);
    const [campaigns, assigned] = await Promise.all([
      listRoleCampaigns(prisma, { ...owner, roleId, mcpServerId: source.id, eaccount: sender }),
      prisma.recruitingInboxMessage.findMany({ where: { ...owner, roleId, sourceId: source.id }, select: { email: true } }),
    ]);
    const ids = new Set(assigned.map(row => (row.email as Row).providerMessageId));
    const owned = new Set(campaigns.map(row => row.binding.campaignId));
    return (row: Row) => row.eaccount === sender && (row.campaign_id ? owned.has(String(row.campaign_id)) : ids.has(row.id));
  }
  async function select(roleId: string, args: Record<string, string>) {
    const allowed = await grants(roleId);
    const available: Row[] = [];
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 50));
    const query = new URLSearchParams({ ...args, eaccount: sender, limit: "100" });
    if (args.starting_after) {
      const anchor = await api("/" + encodeURIComponent(args.starting_after));
      if (!allowed(anchor)) throw new Error("Mailbox record unavailable");
    }
    for (;;) {
      const page = await api("?" + query.toString());
      for (const row of page.items as Row[]) if (allowed(row)) available.push(row);
      if (available.length > limit || !page.next_starting_after) break;
      query.set("starting_after", String(page.next_starting_after));
    }
    return { items: available.slice(0, limit), ...(available.length > limit ? { next_starting_after: available[limit - 1]!.id } : {}) };
  }
  async function get(roleId: string, id: string) {
    const allowed = await grants(roleId);
    const row = await api("/" + encodeURIComponent(id));
    if (!allowed(row)) throw new Error("Mailbox record unavailable");
    return row;
  }
  return {
    select, get,
    belongsTo(scope: Pick<Actor, "userId" | "spaceId">) {
      return scope.userId === owner.userId && scope.spaceId === owner.spaceId;
    },
    async latestInbound(address: string) {
      const query = new URLSearchParams({ lead: address, eaccount: sender, limit: "100" });
      for (;;) {
        const page = await api("?" + query.toString());
        const row = (page.items as Row[]).find(r => r.ue_type === 2 && r.eaccount === sender && r.from_address_email === address);
        if (row) return String(row.id);
        if (!page.next_starting_after) throw new Error("No incoming message from this address");
        query.set("starting_after", String(page.next_starting_after));
      }
    },
    async assignInbound(roleId: string, id: string, address: string) {
      const row = readInstantlyEmail(await api("/" + encodeURIComponent(id)));
      if (!row || row.eaccount !== sender || row.from_address_email !== address || row.ue_type !== 2 || row.to_address_email_list !== sender)
        throw new Error("Mailbox record unavailable");
      if (row.campaign_id) { await get(roleId, id); return; }
      const email = { ...instantlyInboxRow(source, row, "", true), campaignId: null };
      await projectRecruitingInboxMessages(prisma, actor, { roleId, observedAt: new Date(), emails: [email] }, async tx => {
        // Competing human choices must not expose the same standalone message to both roles.
        // The second transaction sees the winner after obtaining this per-message lock.
        const key = JSON.stringify([owner.spaceId, owner.userId, source.id, id]);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
        const other = await tx.recruitingInboxMessage.findFirst({ where: { ...owner, sourceId: source.id, roleId: {not: roleId},
          email: { path: ["providerMessageId"], equals: id } }, select: { id: true } });
        if (other) throw new Error("This email was already assigned to another role");
      });
    },
    async bind(campaign: string, roleId: string) {
      await active(roleId);
      await createRoleCampaign(prisma, { ...owner, mcpServerId: source.id, roleId, key: roleSequenceKey(source.id, roleId, campaign), link: "sequence" },
        { campaignId: campaign, eaccount: sender });
    },
    async roleForCampaign(campaignId: string) {
      const owners = await listRoleCampaigns(prisma, { ...owner, campaignId, mcpServerId: source.id, eaccount: sender });
      return owners.length === 1 ? owners[0]!.row.roleId : null;
    },
    async reply(roleId: string, args: { reply_to_uuid: string; eaccount: string; subject: string; body_text: string }) {
      const original = await get(roleId, args.reply_to_uuid);
      if (args.eaccount !== sender || original.ue_type !== 2 || original.to_address_email_list !== sender)
        throw new Error("Mailbox record unavailable");
      const sent = await api("/reply", args);
      if (!original.campaign_id) {
        const row = readInstantlyEmail(sent);
        if (!row || row.thread_id !== original.thread_id || row.eaccount !== sender)
          throw new Error("The mailbox returned an unverified reply");
        const email = { ...instantlyInboxRow(source, row, "", true), campaignId: null };
        await projectRecruitingInboxMessages(prisma, actor, { roleId, observedAt: new Date(), emails: [email] });
      }
      return sent;
    },
  };
}
