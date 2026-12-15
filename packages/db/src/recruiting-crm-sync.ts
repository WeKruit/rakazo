import { isDeepStrictEqual } from "node:util";
import type {
  Actor,
  RecruitingCrmDataOutput,
  RecruitingCrmSyncCounts,
  RecruitingCrmSyncedRoles,
} from "@rakazo/contracts";
import { RecruitingCrmProfileSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";

/** One CRM organization of one CRM connection, as the acting user sees it. */
export type CrmSyncScope = { mcpServerId: string; organizationId: string };
export type CrmSyncRole = {
  crmRoleId: string;
  clientId: string;
  clientLabel: string;
  roleLabel: string;
  summary: string | null;
  /** Omitted when the read did not include it, keeping the stored name. */
  organizationName?: string | null;
};
export type CrmSyncContact = {
  crmCandidateId: string;
  name: string;
  title: string | null;
  company?: string | null;
  profile?: Extract<
    RecruitingCrmDataOutput,
    { operation: "candidates" }
  >["items"][number]["profile"];
  location: string | null;
  email: string | null;
  phone: string | null;
  linkedinUrl: string | null;
  identityKey: string | null;
  stage: string | null;
  contactStatus: string;
  outreachStatus: string;
  interest: string | null;
  reviewed: boolean | null;
  lastReplyAt: Date | null;
  resumeReceived: boolean | null;
  crmRoleId: string | null;
  clientLabel: string;
  roleLabel: string;
};
export type CrmSyncMessage = {
  crmMessageId: string;
  crmCandidateId: string;
  crmRoleId: string;
  threadId: string | null;
  direction: string | null;
  sender: string | null;
  recipients: string[];
  subject: string | null;
  body: string | null;
  sentAt: Date | null;
};
type Options = { dryRun: boolean; now: Date };

export const emptyCrmSyncCounts = (): RecruitingCrmSyncCounts => ({
  seen: 0,
  created: 0,
  updated: 0,
  unchanged: 0,
  archived: 0,
  restored: 0,
});
export function addCrmSyncCounts(into: RecruitingCrmSyncCounts, add: RecruitingCrmSyncCounts) {
  for (const key of Object.keys(into) as (keyof RecruitingCrmSyncCounts)[]) into[key] += add[key];
  return into;
}

const owned = (actor: Actor, scope: CrmSyncScope) => ({
  userId: actor.userId,
  spaceId: actor.spaceId,
  mcpServerId: scope.mcpServerId,
  organizationId: scope.organizationId,
});
const same = (left: unknown, right: unknown) =>
  left instanceof Date || right instanceof Date
    ? (left instanceof Date ? left.getTime() : left) ===
      (right instanceof Date ? right.getTime() : right)
    : isDeepStrictEqual(left, right);
const changed = <T extends Record<string, unknown>>(stored: Record<string, unknown>, next: T) =>
  (Object.keys(next) as (keyof T & string)[]).some((key) => !same(stored[key], next[key]));
const lastBy = <T>(rows: T[], key: (row: T) => string) => [
  ...new Map(rows.map((row) => [key(row), row])).values(),
];

/**
 * Upserts rows keyed by their CRM id inside one owner scope. Unchanged rows of small tables get
 * `syncedAt` touched, which records when they were last read. Large tables pass `touch: false`:
 * Postgres rewrites a whole row for every touch, so touching every contact and message on every
 * pass bloats the table and evicts the cache the contact lists read from. Their full pass finds
 * what disappeared from the CRM by the identities it saw, not by `syncedAt`.
 */
async function upsertKeyed<T extends Record<string, unknown>>(
  delegate: {
    findMany(args: unknown): Promise<Array<Record<string, unknown>>>;
    createMany(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<unknown>;
  },
  where: Record<string, unknown>,
  keyField: string,
  rows: T[],
  options: Options & { archivable: boolean; touch: boolean },
): Promise<RecruitingCrmSyncCounts> {
  const counts = emptyCrmSyncCounts();
  const unique = lastBy(rows, (row) => String(row[keyField]));
  counts.seen = unique.length;
  if (!unique.length) return counts;
  const stored = new Map(
    (
      await delegate.findMany({
        where: { ...where, [keyField]: { in: unique.map((row) => row[keyField]) } },
      })
    ).map((row) => [String(row[keyField]), row]),
  );
  const create: T[] = [];
  const touch: string[] = [];
  for (const row of unique) {
    const existing = stored.get(String(row[keyField]));
    if (!existing) {
      create.push(row);
      counts.created++;
      continue;
    }
    // A newer read wins even if an older, paged pass finishes later.
    if (
      (existing.syncedAt instanceof Date && existing.syncedAt > options.now) ||
      (existing.archivedAt instanceof Date && existing.archivedAt >= options.now)
    ) {
      counts.unchanged++;
      continue;
    }
    const restored = options.archivable && existing.archivedAt != null;
    if (!restored && !changed(existing, row)) {
      counts.unchanged++;
      if (options.touch) touch.push(String(existing.id));
      continue;
    }
    if (restored) counts.restored++;
    else counts.updated++;
    if (!options.dryRun)
      await delegate.updateMany({
        where: {
          id: existing.id,
          syncedAt: { lte: options.now },
          ...(options.archivable
            ? { OR: [{ archivedAt: null }, { archivedAt: { lt: options.now } }] }
            : {}),
        },
        data: {
          ...row,
          syncedAt: options.now,
          ...(options.archivable ? { archivedAt: null } : {}),
        },
      });
  }
  if (options.dryRun) return counts;
  if (create.length)
    await delegate.createMany({
      data: create.map((row) => ({ ...where, ...row, syncedAt: options.now })),
      skipDuplicates: true,
    });
  if (touch.length)
    await delegate.updateMany({
      where: { id: { in: touch }, syncedAt: { lt: options.now } },
      data: { syncedAt: options.now },
    });
  return counts;
}

/** With the organization's complete role list, missing roles are archived, never deleted. */
export async function syncRecruitingCrmRoles(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  roles: CrmSyncRole[],
  options: Options & { complete: boolean },
) {
  const where = owned(actor, scope);
  const counts = await upsertKeyed(prisma.recruitingCrmRole, where, "crmRoleId", roles, {
    ...options,
    archivable: true,
    touch: true,
  });
  if (!options.complete) return counts;
  const gone = {
    ...where,
    archivedAt: null,
    crmRoleId: { notIn: roles.map((role) => role.crmRoleId) },
    syncedAt: { lte: options.now },
  };
  counts.archived = options.dryRun
    ? await prisma.recruitingCrmRole.count({ where: gone })
    : (
        await prisma.recruitingCrmRole.updateMany({
          where: gone,
          data: { archivedAt: options.now, syncedAt: options.now },
        })
      ).count;
  return counts;
}

/**
 * A complete pass reads every organization the owner belongs to now. The copy of an organization
 * it did not read (the owner left it, or its connection went away) is archived, never deleted, so
 * no page shows people the owner can no longer reach; a later pass that reads it again restores it.
 * Each call archives at most `limit` rows (links, then contacts, then roles: a link's filter reads
 * the contact and role that are still active) and says whether rows remain, so the pass stays open
 * across slices instead of one transaction archiving a whole organization.
 */
export async function archiveRecruitingCrmOutsideOrganizations(
  prisma: PrismaClient,
  actor: Actor,
  read: CrmSyncScope[],
  options: Options & { limit: number },
) {
  const outside = {
    userId: actor.userId,
    spaceId: actor.spaceId,
    archivedAt: null,
    NOT: { OR: read.map((scope) => ({ ...scope })) },
  };
  const links = { archivedAt: null, OR: [{ role: outside }, { contact: outside }] };
  if (options.dryRun)
    return {
      roles: await prisma.recruitingCrmRole.count({ where: outside }),
      contacts: await prisma.recruitingCrmContact.count({ where: outside }),
      links: await prisma.recruitingCrmRoleContact.count({ where: links }),
      more: false,
    };
  const archived = { archivedAt: options.now, syncedAt: options.now };
  const counts = { roles: 0, contacts: 0, links: 0, more: false };
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
  const page = { select: { id: true }, take: options.limit, orderBy: { id: "asc" as const } };
  const linkKeys = await prisma.recruitingCrmRoleContact.findMany({
    where: links,
    select: { roleId: true, contactId: true },
    take: options.limit,
    orderBy: [{ roleId: "asc" }, { contactId: "asc" }],
  });
  if (linkKeys.length) {
    counts.links = await bulkArchive(prisma, actor, "recruiting_crm_role_contacts", (tx) =>
      tx.recruitingCrmRoleContact.updateMany({ where: { OR: linkKeys }, data: archived }),
    );
    counts.more = true;
    return counts;
  }
  const contactIds = ids(await prisma.recruitingCrmContact.findMany({ where: outside, ...page }));
  if (contactIds.length) {
    counts.contacts = await bulkArchive(prisma, actor, "recruiting_crm_contacts", (tx) =>
      tx.recruitingCrmContact.updateMany({ where: { id: { in: contactIds } }, data: archived }),
    );
    counts.more = true;
    return counts;
  }
  const roleIds = ids(await prisma.recruitingCrmRole.findMany({ where: outside, ...page }));
  if (roleIds.length) {
    counts.roles = await bulkArchive(prisma, actor, "recruiting_crm_roles", (tx) =>
      tx.recruitingCrmRole.updateMany({ where: { id: { in: roleIds } }, data: archived }),
    );
    counts.more = true;
  }
  return counts;
}

/**
 * One archive batch with the change signal taken over: the per-row trigger stays quiet
 * (rakazo.contacts_bulk), and the batch queues one whole-account Contacts build and one change
 * notice instead. Per-row signals made a 2,000-row batch take 10-30 s on stage.
 */
async function bulkArchive(
  prisma: PrismaClient,
  actor: Actor,
  table: string,
  write: (tx: Prisma.TransactionClient) => Promise<{ count: number }>,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('rakazo.contacts_bulk', 'on', true)`;
    const { count } = await write(tx);
    if (count) {
      await tx.$executeRaw`SELECT public.rakazo_queue_contact_people_build(${actor.userId}, ${actor.spaceId})`;
      await tx.$executeRaw`SELECT pg_notify('rakazo_events', json_build_object(
        'topic', 'space:' || ${actor.spaceId} || ':user:' || ${actor.userId},
        'payload', json_build_object('type', 'recruiting.changed', 'roleId', NULL, 'table', ${table}::text)
      )::text)`;
    }
    return count;
  });
}

/** Upserts a page of contacts; archiving needs a complete pass (see archive below). */
export function syncRecruitingCrmContacts(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  contacts: CrmSyncContact[],
  options: Options,
) {
  return upsertKeyed(prisma.recruitingCrmContact, owned(actor, scope), "crmCandidateId", contacts, {
    ...options,
    archivable: true,
    touch: false,
  });
}

/** Links one page of a role's contacts (which must already be synced) to that role. */
export async function syncRecruitingCrmRoleLinks(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  crmRoleId: string,
  crmCandidateIds: string[],
  options: Options,
): Promise<RecruitingCrmSyncCounts> {
  const counts = emptyCrmSyncCounts();
  const ids = [...new Set(crmCandidateIds)];
  counts.seen = ids.length;
  const role = await prisma.recruitingCrmRole.findUnique({
    where: {
      userId_spaceId_mcpServerId_organizationId_crmRoleId: { ...owned(actor, scope), crmRoleId },
    },
    select: { id: true },
  });
  const contacts = await prisma.recruitingCrmContact.findMany({
    where: { ...owned(actor, scope), crmCandidateId: { in: ids } },
    select: { id: true },
  });
  const links = role
    ? await prisma.recruitingCrmRoleContact.findMany({
        where: { roleId: role.id, contactId: { in: contacts.map((contact) => contact.id) } },
      })
    : [];
  const stored = new Map(links.map((link) => [link.contactId, link]));
  const create: string[] = [];
  const restore: string[] = [];
  // A dry run has not created the new contacts yet; a real run links only stored contacts.
  if (options.dryRun) counts.created = ids.length - contacts.length;
  for (const contact of contacts) {
    const link = stored.get(contact.id);
    if (!link) create.push(contact.id);
    else if (link.archivedAt) restore.push(contact.id);
    // A current link is left as it is; the full pass finds unlinked people by who it saw.
    else counts.unchanged++;
  }
  counts.created += create.length;
  counts.restored = restore.length;
  if (options.dryRun || !role) return counts;
  if (create.length)
    await prisma.recruitingCrmRoleContact.createMany({
      data: create.map((contactId) => ({ roleId: role.id, contactId, syncedAt: options.now })),
      skipDuplicates: true,
    });
  if (restore.length)
    await prisma.recruitingCrmRoleContact.updateMany({
      where: {
        roleId: role.id,
        contactId: { in: restore },
        syncedAt: { lte: options.now },
        OR: [{ archivedAt: null }, { archivedAt: { lt: options.now } }],
      },
      data: { syncedAt: options.now, archivedAt: null },
    });
  return counts;
}

export function syncRecruitingCrmMessages(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  messages: CrmSyncMessage[],
  options: Options,
) {
  return upsertKeyed(prisma.recruitingCrmMessage, owned(actor, scope), "crmMessageId", messages, {
    ...options,
    archivable: false,
    touch: false,
  });
}

/**
 * One synced CRM role in the shape the CRM browse reads return, with whether the CRM archived it,
 * or null when the copy does not hold it (unknown coverage). Authorized caller must fence its live
 * connection first.
 */
export async function readSyncedRecruitingCrmRole(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  crmRoleId: string,
) {
  const row = await prisma.recruitingCrmRole.findFirst({
    where: { ...owned(actor, scope), crmRoleId },
    select: {
      crmRoleId: true,
      clientId: true,
      clientLabel: true,
      roleLabel: true,
      summary: true,
      archivedAt: true,
    },
  });
  if (!row) return null;
  const { archivedAt, ...role } = row;
  return { ...role, archived: archivedAt !== null };
}

/**
 * One CRM organization's synced roles, or null when the copy holds none (never synced).
 * Authorized caller must fence its live connection first.
 */
export async function listSyncedRecruitingCrmScopeRoles(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
) {
  const rows = await prisma.recruitingCrmRole.findMany({
    where: { ...owned(actor, scope), archivedAt: null },
    select: { crmRoleId: true, clientId: true, clientLabel: true, roleLabel: true, summary: true },
    orderBy: [{ clientLabel: "asc" }, { roleLabel: "asc" }, { crmRoleId: "asc" }],
  });
  return rows.length ? rows : null;
}

/**
 * A page of one synced CRM role's campaigns, or null when the copy does not hold the role.
 * Authorized caller must fence its live connection first.
 */
export async function listSyncedRecruitingCrmRoleCampaigns(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  crmRoleId: string,
  page: { offset: number; limit: number },
) {
  const owner = owned(actor, scope);
  const role = await prisma.recruitingCrmRole.findFirst({
    where: { ...owner, crmRoleId, archivedAt: null },
    select: { id: true },
  });
  if (!role) return null;
  const rows = await prisma.recruitingCrmCampaign.findMany({
    where: { ...owner, crmRoleId, archivedAt: null },
    select: { crmCampaignId: true, name: true, status: true, syncedAt: true },
    orderBy: [{ campaignCreatedAt: { sort: "desc", nulls: "last" } }, { crmCampaignId: "asc" }],
    skip: page.offset,
    take: page.limit + 1,
  });
  return {
    items: rows.slice(0, page.limit).map((row) => ({
      id: row.crmCampaignId,
      name: row.name,
      status: row.status,
      syncedAt: row.syncedAt.toISOString(),
    })),
    nextOffset: rows.length > page.limit ? page.offset + page.limit : null,
  };
}

/** Authorized caller must fence its live connection/revision before reading this scoped projection. */
export async function listSyncedRecruitingCrmRoleContacts(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  crmRoleId: string,
): Promise<Extract<RecruitingCrmDataOutput, { operation: "candidates" }>["items"] | null> {
  const owner = owned(actor, scope);
  // No synced role is unknown coverage, not a verified empty candidate list.
  const role = await prisma.recruitingCrmRole.findFirst({
    where: { ...owner, crmRoleId, archivedAt: null },
    select: { id: true },
  });
  if (!role) return null;
  const links = await prisma.recruitingCrmRoleContact.findMany({
    where: {
      archivedAt: null,
      role: { ...owner, crmRoleId, archivedAt: null },
      contact: { ...owner, archivedAt: null },
    },
    include: { contact: true },
    orderBy: { contactId: "asc" },
  });
  return links.map(({ contact }) => ({
    candidateId: contact.crmCandidateId,
    name: contact.name,
    email: contact.email,
    phone: contact.phone,
    linkedinUrl: contact.linkedinUrl,
    location: contact.location,
    title: contact.title,
    company: contact.company,
    stage: contact.stage,
    contactStatus: contact.contactStatus,
    outreachStatus: contact.outreachStatus,
    roleSpecId: contact.crmRoleId,
    legacyClientLabel: contact.clientLabel,
    legacyRoleLabel: contact.roleLabel,
    interest: contact.interest,
    reviewed: contact.reviewed,
    lastReplyAt: contact.lastReplyAt?.toISOString() ?? null,
    resumeReceived: contact.resumeReceived,
    ...(contact.profile === null
      ? {}
      : { profile: RecruitingCrmProfileSchema.parse(contact.profile) }),
  }));
}

export type CrmSyncCampaign = {
  crmCampaignId: string;
  name: string;
  status: number | null;
  crmRoleId: string | null;
  clientId: string | null;
  campaignCreatedAt: Date | null;
  campaignUpdatedAt: Date | null;
  mirrorSyncedAt: Date;
};
export type CrmSyncLead = {
  crmLeadId: string;
  /** null when the source sequence no longer exists. */
  crmCampaignId: string | null;
  crmCandidateId: string | null;
  status: number | null;
  interestStatus: number | null;
  openCount: number | null;
  replyCount: number | null;
  lastContactAt: Date | null;
  lastReplyAt: Date | null;
  mirrorSyncedAt: Date;
};

/** Upserts stored campaigns. Offset pages cannot prove absence, so nothing is archived here. */
export function syncRecruitingCrmCampaigns(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  campaigns: CrmSyncCampaign[],
  options: Options,
) {
  return upsertKeyed(
    prisma.recruitingCrmCampaign,
    owned(actor, scope),
    "crmCampaignId",
    campaigns,
    {
      ...options,
      archivable: false,
      touch: true,
    },
  );
}

/** Upserts one campaign's stored lead stats; same no-archive rule as campaigns. */
export function syncRecruitingCrmLeads(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  leads: CrmSyncLead[],
  options: Options,
) {
  return upsertKeyed(prisma.recruitingCrmLead, owned(actor, scope), "crmLeadId", leads, {
    ...options,
    archivable: false,
    touch: true,
  });
}

export const sequenceStatus = (code: number | null) =>
  code === null
    ? null
    : code === 0
      ? ("draft" as const)
      : code === 1 || code === 4
        ? ("active" as const)
        : code === 2
          ? ("paused" as const)
          : code === 3
            ? ("completed" as const)
            : ("stopped" as const);
const leadStatus = (code: number | null) =>
  code === 1
    ? ("active" as const)
    : code === 2
      ? ("paused" as const)
      : code === 3
        ? ("completed" as const)
        : code === -1
          ? ("bounced" as const)
          : code === -2
            ? ("unsubscribed" as const)
            : code === -3
              ? ("skipped" as const)
              : null;
const latest = (values: (Date | null)[]) =>
  values.reduce<Date | null>(
    (best, value) => (value && (!best || value > best) ? value : best),
    null,
  );
const total = (values: (number | null)[]) =>
  values.some((value) => value !== null)
    ? values.reduce<number>((sum, value) => sum + Math.max(0, value ?? 0), 0)
    : null;

export type SequenceLead = {
  crmLeadId: string;
  crmCampaignId: string | null;
  crmCandidateId: string | null;
  status: number | null;
  openCount: number | null;
  replyCount: number | null;
  lastContactAt: Date | null;
  lastReplyAt: Date | null;
  syncedAt: Date;
};

/** Per-person sequence numbers across every sequence, from that person's leads. */
export function sequenceStatsFromLeads(leads: SequenceLead[]) {
  const byCandidate = new Map<string, SequenceLead[]>();
  for (const lead of leads) {
    if (!lead.crmCandidateId) continue;
    const rows = byCandidate.get(lead.crmCandidateId) ?? [];
    rows.push(lead);
    byCandidate.set(lead.crmCandidateId, rows);
  }
  return [...byCandidate].map(([candidateId, rows]) => {
    // The person's current state is the one in the sequence that contacted them last.
    const current = [...rows].sort(
      (a, b) => (b.lastContactAt?.getTime() ?? 0) - (a.lastContactAt?.getTime() ?? 0),
    )[0]!;
    return {
      candidateId,
      // A lead whose sequence was deleted still was one sequence.
      sequences: new Set(rows.map((row) => row.crmCampaignId ?? row.crmLeadId)).size,
      opens: total(rows.map((row) => row.openCount)),
      replies: total(rows.map((row) => row.replyCount)),
      lastContactAt: latest(rows.map((row) => row.lastContactAt))?.toISOString() ?? null,
      lastReplyAt: latest(rows.map((row) => row.lastReplyAt))?.toISOString() ?? null,
      status: leadStatus(current.status),
      syncedAt: latest(rows.map((row) => row.syncedAt))!.toISOString(),
    };
  });
}

/** Saved per-person sequence numbers across every synced sequence, for the listed people. */
export async function listSyncedRecruitingSequenceStats(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
  candidateIds: string[],
) {
  const leads = await prisma.recruitingCrmLead.findMany({
    where: { ...owned(actor, scope), archivedAt: null, crmCandidateId: { in: candidateIds } },
    orderBy: { crmLeadId: "asc" },
  });
  return sequenceStatsFromLeads(leads);
}

/** Saved sequences with no role, with how many people each reached, opened and replied. */
export async function listSyncedRecruitingUnassignedSequences(
  prisma: PrismaClient,
  actor: Actor,
  scope: CrmSyncScope,
) {
  const owner = owned(actor, scope);
  const campaigns = await prisma.recruitingCrmCampaign.findMany({
    where: { ...owner, archivedAt: null, crmRoleId: null },
    orderBy: [{ campaignUpdatedAt: { sort: "desc", nulls: "last" } }, { crmCampaignId: "asc" }],
    take: 200,
  });
  const leads = campaigns.length
    ? await prisma.recruitingCrmLead.findMany({
        where: {
          ...owner,
          archivedAt: null,
          crmCampaignId: { in: campaigns.map((row) => row.crmCampaignId) },
        },
        select: { crmCampaignId: true, openCount: true, replyCount: true, lastContactAt: true },
      })
    : [];
  return campaigns.map((campaign) => {
    const rows = leads.filter((lead) => lead.crmCampaignId === campaign.crmCampaignId);
    return {
      id: campaign.crmCampaignId,
      name: campaign.name,
      status: sequenceStatus(campaign.status),
      people: rows.length,
      opened: rows.filter((row) => (row.openCount ?? 0) > 0).length,
      replied: rows.filter((row) => (row.replyCount ?? 0) > 0).length,
      lastContactAt: latest(rows.map((row) => row.lastContactAt))?.toISOString() ?? null,
      syncedAt: campaign.syncedAt.toISOString(),
    };
  });
}

/**
 * The owner's synced CRM roles on the enabled first-party CRM source, for display only: opening one
 * still reads the CRM live, and the live list replaces this one as soon as it answers.
 */
export async function readSyncedCrmRoles(
  prisma: PrismaClient,
  actor: Actor,
  endpoint: string | undefined,
): Promise<RecruitingCrmSyncedRoles> {
  if (!endpoint) return { items: [] };
  const rows = await prisma.recruitingCrmRole.findMany({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      archivedAt: null,
      mcpServer: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        endpoint,
        transport: "streamable_http",
        enabled: true,
      },
    },
    select: {
      mcpServerId: true,
      organizationId: true,
      organizationName: true,
      crmRoleId: true,
      clientId: true,
      clientLabel: true,
      roleLabel: true,
      summary: true,
      syncedAt: true,
      mcpServer: { select: { revision: true } },
    },
    orderBy: [{ mcpServerId: "asc" }, { organizationId: "asc" }, { crmRoleId: "asc" }],
  });
  return {
    items: rows.map((row) => ({
      serverId: row.mcpServerId,
      serverRevision: row.mcpServer.revision,
      organizationId: row.organizationId,
      organizationName: row.organizationName,
      crmRoleId: row.crmRoleId,
      clientId: row.clientId,
      clientLabel: row.clientLabel,
      roleLabel: row.roleLabel,
      summary: row.summary,
      syncedAt: row.syncedAt.toISOString(),
    })),
  };
}
