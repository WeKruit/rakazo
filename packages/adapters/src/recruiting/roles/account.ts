import { ORPCError } from "@orpc/server";
import type { ArtifactStore, ConnectorProvider, JobPublisher } from "@rakazo/adapter-kit";
import type {
  Actor,
  RecruitingAccountViewInput,
  RecruitingAccountViewOutput,
} from "@rakazo/contracts";
import {
  RecruitingAccountViewInputSchema,
  RecruitingAccountViewOutputSchema,
} from "@rakazo/contracts";
import { pendingInputAttention } from "@rakazo/core";
import type { PrismaClient, RoleFence, SavedRoleInterviews } from "@rakazo/db";
import {
  countRoleResults,
  countSavedPeopleByExaGrade,
  createGroupRepos,
  createRepos,
  failedRoleFences,
  getRecruitingWorkspace,
  getRecruitingWorkspaces,
  IsolationError,
  listRecruitingContacts,
  listRecruitingFeedback,
  listRecruitingReminders,
  listRoutinesDto,
  Prisma,
  readSavedInterviews,
  readSavedRecruitingSequences,
  roleRequestFacts,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { McpOAuthBroker } from "../../mcp-oauth.js";
import type {
  AccountCorrespondenceReads,
  CrmMembershipReads,
  PhaseTimer,
  RecruitingThreadTarget,
} from "../../recruiting-reads.js";
import {
  authenticated,
  accountCorrespondenceReads,
  accountSchedulingPlans,
  getRecruitingCorrespondence,
  getRecruitingCrmData,
  getRecruitingRoleCampaign,
  getRecruitingRoleCandidates,
  phaseTimer,
} from "../../recruiting-reads.js";
import { armListedCampaignSyncs } from "../../outreach-people-sync.js";
import { roleInterviews } from "../../recruiting-account-interviews.js";
import { openRecruitingRoles } from "./open-recruiting-roles.js";

export const listRecruitingAccountContacts = listRecruitingContacts;

export type RecruitingAccountReadDeps = {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  connectors: Pick<ConnectorProvider, "execute">;
  jobs?: JobPublisher;
  firstPartyMcpUrl?: string;
  signal?: AbortSignal;
  stillAuthorized?: () => Promise<boolean>;
  oauth?: Pick<McpOAuthBroker, "statusFor">;
  productIdentity?: { endpoint: string; connected: boolean };
};

const ROLE_READ_CONCURRENCY = 2;
// Interview reads share the account calendar, so they take Home's limit for the same reads. The
// roles table's status read per role (its Results total) is the same kind of read, so it takes
// the same limit: at two at a time a page of 20 roles took 6–7 s on stage with nothing else running.
const INTERVIEW_READ_CONCURRENCY = 8;

type RoleStatusFacts = Omit<
  NonNullable<RecruitingAccountViewOutput["items"][number]["status"]>,
  "savedPeople"
>;

/** Saved counts, latest activity and any open card per role, in five bounded reads. */
async function readRoleStatuses(
  prisma: PrismaClient,
  actor: Actor,
  roles: readonly { id: string; sourceThreadId: string }[],
): Promise<Map<string, RoleStatusFacts>> {
  const roleIds = roles.map((role) => role.id);
  const threadIds = roles.map((role) => role.sourceThreadId);
  if (!roleIds.length) return new Map();
  const owned = { spaceId: actor.spaceId, userId: actor.userId };
  const waiting = await prisma.run.findMany({
    where: { threadId: { in: threadIds }, status: "waiting_input", thread: owned },
    select: { id: true },
  });
  const [facts, saved, shortlisted, latest, cards] = await Promise.all([
    roleRequestFacts(prisma, actor, roleIds),
    countSavedPeopleByExaGrade(prisma, owned, roleIds),
    prisma.recruitingCandidate.groupBy({
      by: ["roleId"],
      where: { roleId: { in: roleIds }, role: owned, shortlisted: true },
      _count: { _all: true },
    }),
    prisma.message.groupBy({
      by: ["threadId"],
      where: { threadId: { in: threadIds }, thread: owned },
      _max: { createdAt: true },
    }),
    prisma.message.findMany({
      where: {
        threadId: { in: threadIds },
        runId: { in: waiting.map((run) => run.id) },
        role: "bot",
        thread: owned,
        blocks: { array_contains: [{ kind: "ask", status: "pending" }] },
      },
      orderBy: { seq: "desc" },
      select: { threadId: true, blocks: true },
    }),
  ]);
  const count = (rows: { roleId: string; _count: { _all: number } }[], id: string) =>
    rows.find((row) => row.roleId === id)?._count._all ?? 0;
  return new Map(
    roles.map((role) => {
      const card = cards.find((row) => row.threadId === role.sourceThreadId);
      const kind = card ? pendingInputAttention(card.blocks) : null;
      const ask = Array.isArray(card?.blocks)
        ? (card.blocks as { kind?: unknown; status?: unknown; text?: unknown }[]).find(
            (block) => block?.kind === "ask" && block.status === "pending",
          )
        : undefined;
      const at = latest.find((row) => row.threadId === role.sourceThreadId)?._max.createdAt;
      const groups = saved.filter((row) => row.roleId === role.id);
      return [
        role.id,
        {
          progress: facts.get(role.id)?.progress,
          grades: Object.fromEntries(
            groups.flatMap((row) => (row.grade ? [[row.grade, row.count]] : [])),
          ),
          shortlisted: count(shortlisted, role.id),
          lastActivityAt: at ? at.toISOString() : null,
          waitingOnYou:
            kind && typeof ask?.text === "string" ? { kind, text: ask.text } : null,
        },
      ];
    }),
  );
}

/** One account-scoped read used by the recruiting pages and the native recruiting tool. */
export async function readRecruitingAccountView(
  deps: RecruitingAccountReadDeps,
  actor: Actor,
  raw: RecruitingAccountViewInput,
): Promise<RecruitingAccountViewOutput> {
  return authenticated(async () => {
    const input = RecruitingAccountViewInputSchema.parse(raw);
    const guard = async () => {
      if (deps.stillAuthorized && !(await deps.stillAuthorized()))
        throw new ORPCError("UNAUTHORIZED");
    };
    await guard();
    const scope = {
      ...openRecruitingRoles(actor),
      activeThreads: { some: { userId: actor.userId, spaceId: actor.spaceId } },
    };
    if (input.roleDirectoryOnly && input.view !== "roles") throw new ORPCError("BAD_REQUEST");
    if (input.roleId && input.groupId) throw new ORPCError("BAD_REQUEST");
    if (
      input.roleIds &&
      (input.view !== "roles" || input.roleId || input.groupId || input.cursor || input.offset)
    )
      throw new ORPCError("BAD_REQUEST");
    if (input.groupId) {
      const group = await createGroupRepos(deps.prisma).getGroupTarget(actor, input.groupId);
      if (!group.thread) throw new ORPCError("NOT_FOUND");
      const role = await deps.prisma.recruitingRole.findFirst({
        where: {
          ...scope,
          activeThreads: {
            some: {
              id: group.thread.id,
              userId: actor.userId,
              spaceId: actor.spaceId,
            },
          },
        },
        select: { id: true },
      });
      if (!role) throw new ORPCError("NOT_FOUND");
      input.roleId = role.id;
    }
    if (
      input.roleId &&
      !(await deps.prisma.recruitingRole.findFirst({
        where: { ...scope, id: input.roleId },
        select: { id: true },
      }))
    )
      throw new ORPCError("NOT_FOUND");
    if (input.view === "sequence" && input.sequenceSummary) {
      const page = await readSavedRecruitingSequences(deps.prisma, actor, input);
      await guard();
      await armListedCampaignSyncs(
        deps,
        actor,
        (page.items ?? []).flatMap((item) =>
          (item.campaigns ?? []).flatMap((listed) =>
            listed.campaign
              ? [
                  {
                    roleId: item.roleId,
                    serverId: listed.serverId,
                    campaignId: listed.campaign.id,
                    crm: listed.sourceKind === "crm",
                  },
                ]
              : [],
          ),
        ),
      );
      return page;
    }
    if (
      (input.itemCursor && !input.roleId) ||
      (input.cursor && input.roleId && input.view !== "routines") ||
      (input.offset && (input.cursor || input.roleId || input.view === "routines"))
    )
      throw new ORPCError("BAD_REQUEST");
    if (
      input.campaignLeadCursor &&
      (!input.roleId || !input.campaignId || !input.campaignServerId || input.view !== "sequence")
    )
      throw new ORPCError("BAD_REQUEST");
    const listed = {
      ...scope,
      ...(input.briefedOnly ? { currentRevision: { brief: { not: Prisma.AnyNull } } } : {}),
    };
    // The page and the role catalog are independent reads; they run together.
    const rowsRead = deps.prisma.recruitingRole.findMany({
      where: {
        ...listed,
        ...(input.roleId ? { id: input.roleId } : {}),
        ...(input.roleIds ? { id: { in: input.roleIds } } : {}),
        ...(input.cursor && input.view !== "routines" ? { id: { lt: input.cursor } } : {}),
      },
      // Newest first, as role and mail lists everywhere are: oldest first put a just-opened role
      // past the first page on an account with many roles, and the main chat handed "3 more" to an
      // older role with a near-identical title (stage 3a3ee156, stressed-point-few-meet).
      orderBy: { id: "desc" },
      ...(input.offset ? { skip: input.offset } : {}),
      take: input.limit + 1,
      select: {
        id: true,
        title: true,
        sourceThreadId: true,
        sourceThread: {
          select: {
            id: true,
            groupId: true,
            botId: true,
            userId: true,
            spaceId: true,
          },
        },
      },
    });
    const catalogRead = deps.prisma.recruitingRole.findMany({
      where: scope,
      orderBy: { id: "desc" },
      select: {
        id: true,
        title: true,
        sourceThreadId: true,
        sourceThread: { select: { groupId: true, botId: true } },
      },
    });
    const [rows, catalog] = await Promise.all([rowsRead, catalogRead]);
    const page = rows.slice(0, input.limit);
    const roles = catalog.map((row) => ({
      id: row.id,
      title: row.title,
      threadId: row.sourceThreadId,
      groupId: row.sourceThread.groupId,
      ...(row.sourceThread.botId ? { botId: row.sourceThread.botId } : {}),
    }));
    if (input.view === "routines") {
      const threadId = input.roleId
        ? page.find((role) => role.id === input.roleId)?.sourceThreadId
        : undefined;
      if (input.roleId && !threadId) throw new ORPCError("NOT_FOUND");
      const rows = await listRoutinesDto(deps.prisma, actor, {
        allConversations: true,
        ...(threadId ? { threadId } : {}),
        cursor: input.cursor,
        limit: input.limit + 1,
      });
      const routines = rows.slice(0, input.limit);
      await guard();
      return RecruitingAccountViewOutputSchema.parse({
        roles,
        items: [],
        routines,
        nextCursor: rows.length > input.limit ? (routines.at(-1)?.id ?? null) : null,
      });
    }
    const statuses =
      input.view === "roles" && !input.roleDirectoryOnly
        ? await readRoleStatuses(deps.prisma, actor, page)
        : new Map<string, RoleStatusFacts>();
    // Every role's conversation check and workspace in one read up front: per role they were
    // about a dozen statements each, the bulk of an account page's database round trips.
    const [workspaces, groupTargets] = await Promise.all([
      input.roleDirectoryOnly
        ? new Map<string, never>()
        : getRecruitingWorkspaces(
            deps.prisma,
            actor,
            page.map((row) => row.sourceThreadId),
          ),
      createGroupRepos(deps.prisma).getGroupTargets(
        actor,
        page.flatMap((row) => (row.sourceThread.groupId ? [row.sourceThread.groupId] : [])),
      ),
    ]);
    // The roles table's Results total for every role without a CRM binding, in one read; a
    // CRM-bound role adds the CRM's people to it, so that role still reads its Results in full.
    const resultTotals =
      input.view === "roles" && !input.roleDirectoryOnly
        ? countRoleResults(
            deps.prisma,
            actor,
            page.flatMap((row) => {
              const saved = workspaces.get(row.sourceThreadId);
              return saved && !(saved instanceof Error) && saved.role.id === row.id && !saved.crmTarget
                ? [row.id]
                : [];
            }),
          )
        : Promise.resolve(new Map<string, number>());
    resultTotals.catch(() => undefined);
    const crmMemberships: CrmMembershipReads = new Map();
    // Every role's saved Interview read in one statement, before any role is read.
    const savedInterviews =
      input.view === "interview" && !input.itemCursor && !input.roleDirectoryOnly
        ? readSavedInterviews(
            deps.prisma,
            actor,
            page.map((row) => row.id),
          )
        : Promise.resolve(new Map<string, SavedRoleInterviews>());
    savedInterviews.catch(() => undefined);
    // Each role's end-of-read fences are checked together once every role is read.
    const shared = { ...accountCorrespondenceReads(), fences: [] as RoleFence[] };
    const readItem = async (
      row: (typeof page)[number],
    ): Promise<RecruitingAccountViewOutput["items"][number]> => {
      if (input.view === "roles") return readRole(row, phaseTimer());
      const timer = phaseTimer();
      try {
        return await readRole(row, timer);
      } finally {
        // Per-role phase times show which read to speed up on a slow page.
        getLogger().info("recruiting.role_read.timing", {
          view: input.view,
          "recruiting.role_id": row.id,
          ...timer.phases,
        });
      }
    };
    const readRole = async (
      row: (typeof page)[number],
      timer: PhaseTimer,
    ): Promise<RecruitingAccountViewOutput["items"][number]> => {
      const thread = row.sourceThread;
      if (thread.userId !== actor.userId || thread.spaceId !== actor.spaceId)
        throw new ORPCError("NOT_FOUND");
      const groupTarget = (
        group: Awaited<ReturnType<ReturnType<typeof createGroupRepos>["getGroupTarget"]>>,
      ): RecruitingThreadTarget => {
        if (group.thread?.id !== thread.id) throw new ORPCError("NOT_FOUND");
        return {
          kind: "group",
          groupId: group.id,
          threadId: thread.id,
          memberBotIds: group.members.map((member) => member.bot.id),
        };
      };
      const authorize = async (): Promise<RecruitingThreadTarget> => {
        if (thread.groupId)
          return groupTarget(
            await createGroupRepos(deps.prisma).getGroupTarget(actor, thread.groupId),
          );
        if (!thread.botId) throw new ORPCError("NOT_FOUND");
        const bot = await createRepos(deps.prisma).getBot(actor, thread.botId);
        if (bot.thread?.id !== thread.id) throw new ORPCError("NOT_FOUND");
        return { kind: "bot", botId: bot.id, threadId: thread.id };
      };
      // The up-front read answers the first check; a group it left out is checked again here so
      // the error is the one the single check gives. Later re-checks (reauthorize) read afresh.
      const known = thread.groupId ? groupTargets.get(thread.groupId) : undefined;
      const target = known ? groupTarget(known) : await authorize();
      if (input.roleDirectoryOnly) return { roleId: row.id };
      const saved = workspaces.get(thread.id);
      if (saved instanceof Error) throw saved;
      const workspace =
        saved === undefined
          ? await getRecruitingWorkspace(deps.prisma, actor, { threadId: thread.id })
          : saved;
      timer.mark("workspaceMs");
      if (workspace?.role.id !== row.id) throw new ORPCError("NOT_FOUND");
      const bound = workspace.crmTarget?.target;
      const crmServer =
        !deps.firstPartyMcpUrl && bound
          ? await deps.prisma.mcpServer.findFirst({
              where: {
                id: bound.mcpServerId,
                userId: actor.userId,
                spaceId: actor.spaceId,
                enabled: true,
                revision: bound.serverRevision,
              },
              select: { endpoint: true },
            })
          : null;
      const reads = {
        ...deps,
        crmMemberships,
        firstPartyMcpUrl: deps.firstPartyMcpUrl ?? crmServer?.endpoint ?? undefined,
        reauthorize: authorize,
      };
      if (input.view === "roles") {
        const counted = (await resultTotals).get(row.id);
        if (counted !== undefined)
          return { roleId: row.id, status: { ...statuses.get(row.id)!, savedPeople: counted } };
        const results = await getRecruitingRoleCandidates(
          reads,
          actor,
          target,
          { threadId: thread.id, limit: 1 },
          { summary: true },
        );
        return { roleId: row.id, status: { ...statuses.get(row.id)!, savedPeople: results.total } };
      }
      const item: RecruitingAccountViewOutput["items"][number] = {
        roleId: row.id,
      };
      if (["brief", "sequence", "inbox", "interview", "contacts"].includes(input.view))
        item.workspace = {
          role: workspace.role,
          revision: workspace.revision,
          crmTarget: workspace.crmTarget,
        };
      if (input.view === "feedback")
        item.feedback = await listRecruitingFeedback(deps.prisma, actor, {
          roleId: row.id,
          limit: 50,
          ...(input.itemCursor ? { before: input.itemCursor } : {}),
        });
      if (
        !input.campaignLeadCursor &&
        (input.view === "shortlist" ||
          input.view === "contacts" ||
          input.view === "sequence" ||
          input.view === "inbox")
      )
        item.candidates = await getRecruitingRoleCandidates(
          reads,
          actor,
          target,
          {
            threadId: thread.id,
            limit: 50,
            ...(input.itemCursor && input.view !== "inbox" ? { cursor: input.itemCursor } : {}),
            ...(input.view === "shortlist"
              ? {
                  shortlistedOnly: true,
                  ...(input.since ? { shortlistedSince: input.since } : {}),
                }
              : {}),
          },
          // These pages list names only, so a role's first CRM page is enough until "Load more".
          { summary: !input.itemCursor || input.view === "inbox", timer },
        );
      timer.mark("candidatesMs");
      if (input.view === "sequence" && input.campaignLeadCursor) {
        const campaign = await getRecruitingRoleCampaign(reads, actor, target, {
          serverId: input.campaignServerId,
          campaignId: input.campaignId,
          leadCursor: input.campaignLeadCursor,
        });
        item.campaign = campaign;
        item.campaigns = [campaign];
        return item;
      }
      if (input.view === "sequence") {
        item.campaign = await getRecruitingRoleCampaign(reads, actor, target);
        item.campaigns = [];
        if (workspace.crmTarget && item.campaign.selectionRequired) {
          const binding = workspace.crmTarget.target;
          let offset = 0;
          for (;;) {
            const campaigns = await getRecruitingCrmData(reads, actor, target, {
              operation: "roleCampaigns",
              serverId: binding.mcpServerId,
              serverRevision: binding.serverRevision,
              organizationId: binding.organizationId,
              crmRoleId: binding.crmRoleId,
              limit: 50,
              offset,
            });
            if (campaigns.operation !== "roleCampaigns") throw new ORPCError("SERVICE_UNAVAILABLE");
            for (const campaign of campaigns.items)
              item.campaigns.push(
                await getRecruitingRoleCampaign(reads, actor, target, {
                  campaignId: campaign.id,
                  campaignOffset: offset,
                }),
              );
            if (campaigns.nextOffset === null) break;
            if (campaigns.nextOffset <= offset) throw new ORPCError("SERVICE_UNAVAILABLE");
            offset = campaigns.nextOffset;
          }
        } else if (item.campaign.campaign) item.campaigns.push(item.campaign);
        const bindings = await deps.prisma.recruitingRoleCampaign.findMany({
          where: { spaceId: actor.spaceId, userId: actor.userId, roleId: row.id },
          select: { mcpServerId: true, campaignId: true },
        });
        for (const result of bindings) {
          const serverId = result.mcpServerId;
          if (
            item.campaigns.some(
              (campaign) =>
                campaign.serverId === serverId && campaign.campaign?.id === result.campaignId,
            )
          )
            continue;
          const campaign =
            serverId === item.campaign.serverId && result.campaignId === item.campaign.campaign?.id
              ? item.campaign
              : await getRecruitingRoleCampaign(reads, actor, target, {
                  serverId,
                  campaignId: result.campaignId,
                });
          if (campaign.campaign) item.campaigns.push(campaign);
        }
        await armListedCampaignSyncs(
          deps,
          actor,
          // The role's own campaigns; the ones it lists from the CRM come from Contacts.
          bindings.map((binding) => ({
            roleId: row.id,
            serverId: binding.mcpServerId,
            campaignId: binding.campaignId,
          })),
        );
      }
      timer.mark("campaignsMs");
      const correspondence = (
        view: "inbox" | "interview" | "contacts",
        own: { shared: AccountCorrespondenceReads; reads: typeof reads; timer?: PhaseTimer },
      ) =>
        getRecruitingCorrespondence(
          deps.prisma,
          actor,
          target,
          view,
          deps.productIdentity ??
            (reads.firstPartyMcpUrl
              ? { endpoint: reads.firstPartyMcpUrl, connected: false }
              : undefined),
          deps.oauth,
          {
            workspace,
            shared: own.shared,
            // The inbox shows its newest mail first and pages the rest.
            limit: input.view === "inbox" ? 50 : 200,
            ...(input.itemCursor && (input.view === "inbox" || input.view === "interview")
              ? { cursor: input.itemCursor }
              : {}),
          },
          own.reads,
          own.timer,
        );
      if (input.view === "interview" && !input.itemCursor) {
        // Saved first; the calendar is read again in the background (stale-while-revalidate).
        const assemble = async (own: { shared: AccountCorrespondenceReads; reads: typeof reads }) => {
          // Interview plans are local and independent of the calendar read, so they load meanwhile.
          const scheduling = accountSchedulingPlans(own.shared, deps.prisma, actor, {
            threadId: thread.id,
            workspace,
          });
          scheduling.catch(() => undefined);
          const read = await correspondence("interview", { ...own, timer });
          return { correspondence: read, scheduling: await scheduling };
        };
        const { correspondence: read, scheduling } = await roleInterviews(
          deps.prisma,
          actor,
          { roleId: row.id, threadId: thread.id },
          (await savedInterviews).get(row.id),
          () => assemble({ shared, reads }),
          // Not this page's request: its own checks run at once, and closing the page stops nothing.
          () => assemble({ shared: accountCorrespondenceReads(), reads: { ...reads, signal: undefined } }),
        );
        timer.mark("correspondenceMs");
        item.correspondence = read;
        item.scheduling = scheduling as typeof item.scheduling;
      }
      // Interview plans are local and independent of the calendar read, so they load meanwhile.
      const scheduling =
        input.view === "interview" && input.itemCursor
          ? accountSchedulingPlans(shared, deps.prisma, actor, { threadId: thread.id, workspace })
          : undefined;
      // A failed calendar read must not leave the plans read unobserved.
      scheduling?.catch(() => undefined);
      if (
        ["inbox", "contacts", "sequence"].includes(input.view) ||
        (input.view === "interview" && input.itemCursor)
      ) {
        const view =
          input.view === "sequence"
            ? "contacts"
            : (input.view as "inbox" | "interview" | "contacts");
        item.correspondence = await correspondence(view, { shared, reads, timer });
        timer.mark("correspondenceMs");
      }
      if (input.since && item.correspondence) {
        const since = Date.parse(input.since);
        item.correspondence = {
          ...item.correspondence,
          emails: item.correspondence.emails.filter(
            (email) => email.date !== null && Date.parse(email.date) >= since,
          ),
          events: item.correspondence.events.filter((event) => Date.parse(event.start) >= since),
        };
      }
      if (scheduling) item.scheduling = await scheduling;
      timer.mark("schedulingMs");
      if (input.view === "tasks")
        item.reminders = await listRecruitingReminders(deps.prisma, actor, {
          roleId: row.id,
        });
      return item;
    };
    // Roles are independent reads (CRM, mail, calendar). Two at a time keeps a page quick without
    // taking the shared database pool from the rest of the app; a closed page stops reading.
    const items: (RecruitingAccountViewOutput["items"][number] | undefined)[] = new Array(
      page.length,
    );
    let next = 0;
    await Promise.all(
      Array.from(
        {
          length: Math.min(
            input.view === "interview" || input.view === "roles"
              ? INTERVIEW_READ_CONCURRENCY
              : ROLE_READ_CONCURRENCY,
            page.length,
          ),
        },
        async () => {
          while (next < page.length) {
            deps.signal?.throwIfAborted();
            const index = next++;
            const row = page[index]!;
            items[index] = await readItem(row).catch((error: unknown) => {
              // One role whose conversation moved or was removed must not hide every other
              // role from an account-wide read; a named role still reports it.
              const gone =
                error instanceof IsolationError ||
                (error instanceof ORPCError && error.code === "NOT_FOUND");
              if (input.roleId || !gone) throw error;
              getLogger().warn("recruiting.role_read.skipped", { "recruiting.role_id": row.id });
              return undefined;
            });
          }
        },
      ),
    );
    const failed = await failedRoleFences(deps.prisma, actor, shared.fences);
    for (const [index, row] of page.entries()) {
      if (!items[index] || !failed.has(row.sourceThreadId)) continue;
      if (input.roleId) throw new IsolationError();
      getLogger().warn("recruiting.role_read.skipped", { "recruiting.role_id": row.id });
      items[index] = undefined;
    }
    const unassigned =
      input.view === "tasks" && !input.roleId
        ? await listRecruitingReminders(deps.prisma, actor, {})
        : undefined;
    const unassignedItems = unassigned?.items.filter((item) => item.roleId === null);
    const unassignedReminders = unassignedItems
      ? {
          items: unassignedItems,
          overdueCount: unassignedItems.filter(
            (item) => item.status === "open" && Date.parse(item.dueAt) < Date.now(),
          ).length,
        }
      : undefined;
    await guard();
    return RecruitingAccountViewOutputSchema.parse({
      unassignedReminders,
      roles,
      items: items.filter((item) => item !== undefined),
      nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
      ...(input.roleId || input.cursor
        ? {}
        : { total: await deps.prisma.recruitingRole.count({ where: listed }) }),
    });
  });
}
