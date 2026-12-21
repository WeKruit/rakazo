import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type {
  Actor,
  RecruitingCrmDataInput,
  RecruitingCrmDataOutput,
  RecruitingCrmSyncCursor,
  RecruitingCrmSyncOutput,
} from "@rakazo/contracts";
import { RecruitingCrmSyncCursorSchema } from "@rakazo/contracts";
import { recruitingLinkedinPersonKey } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db"
import type { CrmSyncContact, CrmSyncScope } from "@rakazo/domain/crm";
import * as recruiting from "@rakazo/domain";
import { getLogger } from "@rakazo/logging";
import type { RecruitingCrmReadDeps } from "./recruiting.js";
import { getRecruitingCrmData } from "./recruiting.js";
import type { ThreadTarget } from "./thread-target.js";

const PAGE = 50;
/** Rows archived per slice once every organization is read (one short transaction each). */
const ARCHIVE_BATCH = 2_000;
const CURSOR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

type CrmRead = (input: RecruitingCrmDataInput) => Promise<RecruitingCrmDataOutput>;
type SyncInput = { dryRun?: boolean | undefined; cursor?: string | undefined };
type SyncOptions = { read?: CrmRead; now?: () => Date };
type RecheckDue = (prisma: PrismaClient, now: Date) => Promise<boolean>;

type Cursor = RecruitingCrmSyncCursor;

function decode(raw: unknown, now: Date): Cursor | null {
  const parsed = RecruitingCrmSyncCursorSchema.safeParse(raw);
  if (!parsed.success) return null;
  const cursor = parsed.data;
  const age = now.getTime() - new Date(cursor.startedAt).getTime();
  // Older passes could advance beyond a failed read. They cannot prove full coverage.
  return !cursor.skipped.length && age >= 0 && age <= CURSOR_MAX_AGE_MS ? cursor : null;
}

export function crmSyncContact(
  item: Extract<RecruitingCrmDataOutput, { operation: "candidates" }>["items"][number],
): CrmSyncContact {
  const linkedin = recruitingLinkedinPersonKey(item.linkedinUrl ?? "");
  const email = item.email?.trim().toLowerCase() || null;
  return {
    crmCandidateId: item.candidateId,
    name: item.name,
    title: item.title,
    ...(item.company !== undefined ? { company: item.company } : {}),
    ...(item.profile !== undefined ? { profile: item.profile } : {}),
    location: item.location,
    email: item.email,
    phone: item.phone,
    linkedinUrl: item.linkedinUrl,
    identityKey: linkedin
      ? `li:linkedin.com${linkedin.slice("linkedin:".length)}`
      : email
        ? `em:${email}`
        : null,
    stage: item.stage,
    contactStatus: item.contactStatus,
    outreachStatus: item.outreachStatus,
    interest: item.interest ?? null,
    reviewed: item.reviewed ?? null,
    lastReplyAt: item.lastReplyAt ? new Date(item.lastReplyAt) : null,
    resumeReceived: item.resumeReceived ?? null,
    crmRoleId: item.roleSpecId,
    clientLabel: item.legacyClientLabel,
    roleLabel: item.legacyRoleLabel,
  };
}

/**
 * Copies the acting user's CRM roles, contacts, role links and role mail into the product's
 * owner-scoped rows through the same authorized CRM reads the product already uses. Re-runnable:
 * rows are keyed by CRM ids, CRM rows are only read, and nothing local is deleted (a row missing
 * from a complete pass is archived). Each call does a bounded slice and returns `nextCursor`.
 */
export function syncRecruitingCrm(
  deps: RecruitingCrmReadDeps,
  actor: Actor,
  target: ThreadTarget,
  input: SyncInput,
  options: SyncOptions & { recheckDue: RecheckDue },
): Promise<RecruitingCrmSyncOutput | null>;
export function syncRecruitingCrm(
  deps: RecruitingCrmReadDeps,
  actor: Actor,
  target: ThreadTarget,
  input: SyncInput,
  options?: SyncOptions,
): Promise<RecruitingCrmSyncOutput>;
export async function syncRecruitingCrm(
  deps: RecruitingCrmReadDeps,
  actor: Actor,
  target: ThreadTarget,
  input: SyncInput,
  options: SyncOptions & { recheckDue?: RecheckDue } = {},
): Promise<RecruitingCrmSyncOutput | null> {
  const began = performance.now();
  // Match the transaction wait + execution bounds; no provider payload enters telemetry.
  const duration = () => Math.max(0, Math.min(125_000, Math.round(performance.now() - began)));
  // Serialize progress and projection writes for this owner; opaque single-use tokens never
  // let a caller choose an offset, scope or archive timestamp.
  let report: RecruitingCrmSyncOutput | null;
  try {
    report = await deps.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actor.userId, actor.spaceId, "crm-sync"])}, 0))`;
        return syncSlice({ ...deps, prisma: tx as PrismaClient }, actor, target, input, options);
      },
      { timeout: 120_000, maxWait: 5_000 },
    );
  } catch (error) {
    getLogger().error("crm.sync.failed", {
      dry_run: input.dryRun === true,
      duration_ms: duration(),
    });
    throw error;
  }
  if (!report) return null;
  // Emit only after commit. Counts are cumulative across slices, not per-slice deltas.
  const summary = {
    dry_run: report.dryRun,
    duration_ms: duration(),
    has_more: report.nextCursor !== null,
    organizations: report.organizations,
    roles_seen: report.roles.seen,
    contacts_seen: report.contacts.seen,
    links_seen: report.links.seen,
    messages_seen: report.messages.seen,
    skipped_count: report.skipped.length,
  };
  if (report.skipped.length) getLogger().warn("crm.sync.incomplete", summary);
  else
    getLogger().info(report.nextCursor === null ? "crm.sync.completed" : "crm.sync.slice", summary);
  return report;
}

async function syncSlice(
  deps: RecruitingCrmReadDeps,
  actor: Actor,
  target: ThreadTarget,
  input: SyncInput,
  options: SyncOptions & { recheckDue?: RecheckDue },
): Promise<RecruitingCrmSyncOutput | null> {
  const began = options.now?.() ?? new Date();
  const dryRun = input.dryRun === true;
  const read: CrmRead =
    options.read ??
    ((request) => getRecruitingCrmData(deps, actor, target, request, { retryUncertain: false }));
  const prisma: PrismaClient = deps.prisma;
  const owner = { userId: actor.userId, spaceId: actor.spaceId };
  const targetKey = JSON.stringify([target.kind, target.threadId]);
  const saved =
    input.cursor || options.recheckDue
      ? await prisma.recruitingCrmSyncProgress.findUnique({
          where: { userId_spaceId: owner },
        })
      : null;
  if (input.cursor && (!saved || saved.token !== input.cursor || saved.targetKey !== targetKey))
    throw new ORPCError("BAD_REQUEST", { message: "Start the CRM sync again." });
  const resumed = saved && decode(saved.progress, began);
  if (options.recheckDue) {
    // Another owner transaction may have started or finished a pass since the due list was read.
    if (resumed && (saved!.targetKey !== targetKey || resumed.dryRun !== dryRun)) return null;
    if (!saved && !(await options.recheckDue(prisma, began))) return null;
  } else if (saved && (!resumed || resumed.dryRun !== dryRun))
    throw new ORPCError("BAD_REQUEST", { message: "Start the CRM sync again." });
  const cursor = resumed ?? (await start(read, dryRun, began));
  const since = new Date(cursor.startedAt);
  const write = { dryRun, now: began };
  /**
   * Next unit: contacts, then links and mail for each role, then the organization's stored
   * campaigns, each campaign's leads and the leads without a campaign (j === campaigns),
   * then the next organization.
   */
  const advance = () => {
    const org = cursor.orgs[cursor.at.g]!;
    const roles = org.roles?.length ?? 0;
    const campaigns = org.campaigns?.length ?? 0;
    const { g, step, j } = cursor.at;
    const next: Pick<Cursor["at"], "g" | "step" | "j"> =
      step === "roles"
        ? { g, step: "contacts", j: 0 }
        : step === "contacts" && roles
          ? { g, step: "links", j: 0 }
          : step === "links"
            ? { g, step: "mail", j }
            : step === "mail" && j + 1 < roles
              ? { g, step: "links", j: j + 1 }
              : step === "contacts" || step === "mail"
                ? { g, step: "campaigns", j: 0 }
                : step === "campaigns"
                  ? { g, step: "leads", j: 0 }
                  : step === "leads" && j < campaigns
                    ? { g, step: "leads", j: j + 1 }
                    : { g: g + 1, step: cursor.orgs[g + 1]?.roles ? "contacts" : "roles", j: 0 };
    cursor.at = { ...next, offset: 0, matched: 0, seen: [] };
  };
  // One source page and its next position commit together. A failed read leaves its
  // input token usable even when earlier pages completed quickly in the same owner run.
  /**
   * Re-check stored rows a pass did not return, through the same authorized source boundary,
   * and archive only those the CRM confirms absent (contacts, or links when crmRoleId is set).
   * No row is archived until every absence read for the unit succeeds.
   */
  const archiveAbsent = async (unseen: string[], crmRoleId: string | null) => {
    const org = cursor.orgs[cursor.at.g]!;
    const scope: CrmSyncScope = { mcpServerId: org.s, organizationId: org.o };
    const owned = { userId: actor.userId, spaceId: actor.spaceId, ...scope };
    const absent: string[] = [];
    for (let offset = 0; offset < unseen.length; offset += PAGE) {
      const ids = unseen.slice(offset, offset + PAGE);
      const presence = await read({
        operation: "presence",
        serverId: org.s,
        serverRevision: org.r,
        organizationId: org.o,
        candidateIds: ids,
        ...(crmRoleId ? { crmRoleId } : {}),
      });
      if (presence.operation !== "presence") throw new ORPCError("SERVICE_UNAVAILABLE");
      const present = crmRoleId ? presence.roleCandidateIds : presence.candidateIds;
      if (!present) throw new ORPCError("SERVICE_UNAVAILABLE");
      absent.push(...ids.filter((id) => !present.includes(id)));
    }
    if (dryRun || !absent.length) return absent.length;
    return crmRoleId
      ? (
          await prisma.recruitingCrmRoleContact.updateMany({
            where: {
              archivedAt: null,
              role: { ...owned, crmRoleId },
              contact: { crmCandidateId: { in: absent } },
              syncedAt: { lt: since },
            },
            data: { archivedAt: began, syncedAt: began },
          })
        ).count
      : (
          await prisma.recruitingCrmContact.updateMany({
            where: { ...owned, archivedAt: null, crmCandidateId: { in: absent }, syncedAt: { lt: since } },
            data: { archivedAt: began, syncedAt: began },
          })
        ).count;
  };
  const syncPage = async () => {
    const org = cursor.orgs[cursor.at.g]!;
    const scope: CrmSyncScope = { mcpServerId: org.s, organizationId: org.o };
    const pinned = { serverId: org.s, serverRevision: org.r, organizationId: org.o };
    const { step, j, offset } = cursor.at;
    const crmRoleId = step === "links" || step === "mail" ? org.roles![j]! : null;
    if (step === "roles") {
      const page = await read({ operation: "roles", ...pinned });
      if (page.operation !== "roles") throw new ORPCError("SERVICE_UNAVAILABLE");
      recruiting.addCrmSyncCounts(
        cursor.totals.roles,
        await recruiting.syncRecruitingCrmRoles(
          prisma,
          actor,
          scope,
          page.items.map((role) => ({
            crmRoleId: role.crmRoleId,
            clientId: role.clientId,
            clientLabel: role.clientLabel,
            roleLabel: role.roleLabel,
            summary: role.summary,
            organizationName: org.organizationName ?? null,
          })),
          { ...write, complete: true },
        ),
      );
      org.roles = [...new Set(page.items.map((role) => role.crmRoleId))];
      advance();
      return;
    }
    if (step === "campaigns") {
      const page = await read({ operation: "campaigns", ...pinned, limit: PAGE, offset });
      if (page.operation !== "campaigns") throw new ORPCError("SERVICE_UNAVAILABLE");
      if (offset === 0) org.campaigns = [];
      org.campaigns = [...new Set([...(org.campaigns ?? []), ...page.items.map((c) => c.id)])];
      recruiting.addCrmSyncCounts(
        cursor.totals.campaigns,
        await recruiting.syncRecruitingCrmCampaigns(
          prisma,
          actor,
          scope,
          page.items.map((item) => ({
            crmCampaignId: item.id,
            name: item.name,
            status: item.status,
            crmRoleId: item.crmRoleId,
            clientId: item.clientId,
            campaignCreatedAt: item.createdAt ? new Date(item.createdAt) : null,
            campaignUpdatedAt: item.updatedAt ? new Date(item.updatedAt) : null,
            mirrorSyncedAt: new Date(item.syncedAt),
          })),
          write,
        ),
      );
      if (page.nextOffset !== null && page.items.length) cursor.at.offset = page.nextOffset;
      else advance();
      return;
    }
    if (step === "leads") {
      const campaigns = org.campaigns ?? [];
      const campaignId = j < campaigns.length ? campaigns[j]! : null;
      const page = await read({
        operation: "campaignLeads",
        ...pinned,
        campaignId,
        limit: PAGE,
        offset,
      });
      if (page.operation !== "campaignLeads") throw new ORPCError("SERVICE_UNAVAILABLE");
      recruiting.addCrmSyncCounts(
        cursor.totals.leads,
        await recruiting.syncRecruitingCrmLeads(
          prisma,
          actor,
          scope,
          page.items.map((item) => ({
            crmLeadId: item.id,
            crmCampaignId: campaignId,
            crmCandidateId: item.candidateId,
            status: item.status,
            interestStatus: item.interestStatus,
            openCount: item.openCount,
            replyCount: item.replyCount,
            lastContactAt: item.lastContactAt ? new Date(item.lastContactAt) : null,
            lastReplyAt: item.lastReplyAt ? new Date(item.lastReplyAt) : null,
            mirrorSyncedAt: new Date(item.syncedAt),
          })),
          write,
        ),
      );
      if (page.nextOffset !== null && page.items.length) cursor.at.offset = page.nextOffset;
      else advance();
      return;
    }
    if (step === "contacts") {
      // The organization-wide copy pages in CRM id order (keyset), so each page is a fixed id
      // range and the absence check covers that range only; no list of seen ids is kept.
      const after = cursor.at.after;
      const page = await read({
        operation: "candidates",
        ...pinned,
        // The organization-wide copy keeps people on archived roles too.
        includeArchived: true,
        sort: "id",
        ...(after ? { after } : {}),
        limit: PAGE,
      });
      if (page.operation !== "candidates") throw new ORPCError("SERVICE_UNAVAILABLE");
      const contacts = page.items.map(crmSyncContact);
      const counts = await recruiting.syncRecruitingCrmContacts(
        prisma,
        actor,
        scope,
        contacts,
        write,
      );
      cursor.at.matched += counts.unchanged + counts.updated;
      recruiting.addCrmSyncCounts(cursor.totals.contacts, counts);
      const last = page.nextAfter ?? null;
      const owned = { userId: actor.userId, spaceId: actor.spaceId, ...scope };
      // CRM ids are lowercase UUID text, which sorts the same as the CRM's uuid order.
      const unseen = await prisma.recruitingCrmContact.findMany({
        where: {
          ...owned,
          archivedAt: null,
          syncedAt: { lt: since },
          crmCandidateId: {
            ...(after ? { gt: after } : {}),
            ...(last ? { lte: last } : {}),
            notIn: contacts.map((contact) => contact.crmCandidateId),
          },
        },
        select: { crmCandidateId: true },
      });
      cursor.totals.contacts.archived += await archiveAbsent(
        unseen.map((row) => row.crmCandidateId),
        null,
      );
      if (last) cursor.at.after = last;
      else advance();
      return;
    }
    if (step === "links") {
      const page = await read({
        operation: "candidates",
        ...pinned,
        crmRoleId: crmRoleId!,
        limit: PAGE,
        offset,
      });
      if (page.operation !== "candidates") throw new ORPCError("SERVICE_UNAVAILABLE");
      const contacts = page.items.map(crmSyncContact);
      cursor.at.seen.push(...contacts.map((contact) => contact.crmCandidateId));
      // A contact may arrive after the organization pass. Persist it before its link.
      await recruiting.syncRecruitingCrmContacts(prisma, actor, scope, contacts, write);
      const counts = await recruiting.syncRecruitingCrmRoleLinks(
        prisma,
        actor,
        scope,
        crmRoleId!,
        contacts.map((contact) => contact.crmCandidateId),
        write,
      );
      cursor.at.matched += counts.unchanged;
      recruiting.addCrmSyncCounts(cursor.totals.links, counts);
      if (page.nextOffset !== null && page.items.length) {
        cursor.at.offset = page.nextOffset;
        return;
      }
      // Offset pages are not snapshots. A moved row may be skipped; re-check exact
      // identities before archiving, through the same authorized source boundary.
      const unseen = await prisma.recruitingCrmRoleContact.findMany({
        where: {
          archivedAt: null,
          syncedAt: { lt: since },
          role: { userId: actor.userId, spaceId: actor.spaceId, ...scope, crmRoleId: crmRoleId! },
          contact: { crmCandidateId: { notIn: cursor.at.seen } },
        },
        select: { contact: { select: { crmCandidateId: true } } },
      });
      cursor.totals.links.archived += await archiveAbsent(
        unseen.map((link) => link.contact.crmCandidateId),
        crmRoleId,
      );
      advance();
      return;
    }
    const page = await read({
      operation: "roleMail",
      ...pinned,
      crmRoleId: crmRoleId!,
      limit: PAGE,
      offset,
    });
    if (page.operation !== "roleMail") throw new ORPCError("SERVICE_UNAVAILABLE");
    if (!page.supported)
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        message:
          "Required CRM role correspondence is unavailable. Enable the source capability before retrying this sync phase.",
      });
    recruiting.addCrmSyncCounts(
      cursor.totals.messages,
      await recruiting.syncRecruitingCrmMessages(
        prisma,
        actor,
        scope,
        page.items.map((item) => ({
          crmMessageId: item.id,
          crmCandidateId: item.candidateId,
          crmRoleId: crmRoleId!,
          threadId: item.threadId,
          direction: item.direction,
          sender: item.sender,
          recipients: item.recipients,
          subject: item.subject,
          body: item.body,
          sentAt: item.date ? new Date(item.date) : null,
        })),
        write,
      ),
    );
    if (page.nextOffset !== null && page.items.length) cursor.at.offset = page.nextOffset;
    else advance();
  };
  // After the last organization, the pass archives what it did not read, a bounded batch per slice.
  if (resumed && cursor.at.g < cursor.orgs.length) await syncPage();
  let done = cursor.at.g >= cursor.orgs.length;
  if (done) {
    const left = await recruiting.archiveRecruitingCrmOutsideOrganizations(
      prisma,
      actor,
      cursor.orgs.map((org) => ({ mcpServerId: org.s, organizationId: org.o })),
      { ...write, limit: ARCHIVE_BATCH },
    );
    cursor.totals.roles.archived += left.roles;
    cursor.totals.contacts.archived += left.contacts;
    cursor.totals.links.archived += left.links;
    done = !left.more;
  }
  const token = done ? null : randomUUID();
  if (token)
    await prisma.recruitingCrmSyncProgress.upsert({
      where: { userId_spaceId: owner },
      create: { ...owner, targetKey, token, progress: cursor },
      update: { targetKey, token, progress: cursor },
    });
  else {
    await prisma.recruitingCrmSyncProgress.deleteMany({ where: owner });
    if (!dryRun)
      await prisma.recruitingCrmSyncPass.upsert({
        where: { userId_spaceId: owner },
        create: { ...owner, finishedAt: began },
        update: { finishedAt: began },
      });
  }
  return {
    dryRun,
    startedAt: cursor.startedAt,
    nextCursor: token,
    organizations: cursor.orgs.length,
    ...cursor.totals,
    skipped: cursor.skipped,
  };
}

/** Complete discovery before treating an owner with zero organizations as empty. */
async function start(read: CrmRead, dryRun: boolean, now: Date): Promise<Cursor> {
  const cursor: Cursor = {
    v: 1,
    dryRun,
    startedAt: now.toISOString(),
    orgs: [],
    at: { g: 0, step: "roles", j: 0, offset: 0, matched: 0, seen: [] },
    totals: {
      roles: recruiting.emptyCrmSyncCounts(),
      contacts: recruiting.emptyCrmSyncCounts(),
      links: recruiting.emptyCrmSyncCounts(),
      messages: recruiting.emptyCrmSyncCounts(),
      campaigns: recruiting.emptyCrmSyncCounts(),
      leads: recruiting.emptyCrmSyncCounts(),
    },
    skipped: [],
  };
  const memberships = await read({ operation: "memberships" });
  if (memberships.operation !== "memberships") throw new ORPCError("SERVICE_UNAVAILABLE");
  for (const source of memberships.sources) {
    if (source.status !== "ready")
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        message: "CRM organizations could not be read.",
      });
    for (const membership of source.memberships)
      cursor.orgs.push({
        s: source.serverId,
        r: source.serverRevision,
        o: membership.organizationId,
        organizationName: membership.name,
      });
  }
  return cursor;
}

/**
 * Incremental sync: the role list read that `roleCandidates` already made is written to the same
 * rows. Offset pages cannot prove absence, so only a full sync with exact-ID checks archives.
 */
export async function recordCrmRoleRead(
  database: PrismaClient,
  actor: Actor,
  read: {
    serverId: string;
    organizationId: string;
    role: NonNullable<
      Extract<RecruitingCrmDataOutput, { operation: "candidates" }>["selectedRole"]
    >;
    items: Extract<RecruitingCrmDataOutput, { operation: "candidates" }>["items"];
    complete: boolean;
  },
  now = new Date(),
) {
  return database.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actor.userId, actor.spaceId, "crm-sync"])}, 0))`;
      const prisma = tx as PrismaClient;
      const scope = { mcpServerId: read.serverId, organizationId: read.organizationId };
      const write = { dryRun: false, now };
      await recruiting.syncRecruitingCrmRoles(
        prisma,
        actor,
        scope,
        [
          {
            crmRoleId: read.role.crmRoleId,
            clientId: read.role.clientId,
            clientLabel: read.role.clientLabel,
            roleLabel: read.role.roleLabel,
            summary: read.role.summary,
          },
        ],
        { ...write, complete: false },
      );
      await recruiting.syncRecruitingCrmContacts(
        prisma,
        actor,
        scope,
        read.items.map(crmSyncContact),
        write,
      );
      await recruiting.syncRecruitingCrmRoleLinks(
        prisma,
        actor,
        scope,
        read.role.crmRoleId,
        read.items.map((item) => item.candidateId),
        write,
      );
      // Only the full sync performs exact-ID absence verification and archives links.
    },
    { timeout: 120_000, maxWait: 5_000 },
  );
}
