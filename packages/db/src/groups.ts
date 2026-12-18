import {
  type Actor,
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
  type Group,
  type GroupMember,
  type RecruitingCrmRoleReference,
  type SpaceGroup,
} from "@rakazo/contracts";
import { pendingInputAttention } from "@rakazo/core";
import type { ConversationWork } from "./background-work.js";
import { conversationWorkFor } from "./background-work.js";
import { cancelRunsInTransaction } from "./cancel-runs.js";
import type { Prisma, PrismaClient } from "./client.js";
import { expireComputerExecutionLeases } from "./computers.js";
import { appendEventInTransaction } from "./events.js";
import {
  getRecruitingGroupLinks,
  openRecruitingRoleInTransaction,
  recruitingCrmConversationId,
} from "./recruiting.js";
import { confirmedSearchRunning, roleRequestFacts } from "./recruiting-request-progress.js";
import { deleteRecruitingRoles } from "./recruiting-role-delete.js";
import { IsolationError } from "./scope.js";
import { lockSpaceForContentCreation } from "./spaces.js";
import {
  activeRunSelection,
  activeRunStatuses,
  latestThreadMessages,
  previewFromBlocks,
} from "./thread-listing.js";
import { withTransactionRetry } from "./transaction-retry.js";

type GroupRecord = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  pinned: boolean;
  sectionId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  thread: {
    id: string;
    unread: boolean;
  } | null;
  members: Array<{
    bot: {
      id: string;
      name: string;
      color: string;
      runs: Array<{ status: string }>;
    };
  }>;
};

type SpaceGroupRecord = Pick<
  GroupRecord,
  "id" | "spaceId" | "name" | "pinned" | "sectionId" | "updatedAt" | "members"
> & {
  thread: {
    id: string;
    unread: boolean;
  } | null;
};

function mapGroupMembers(members: GroupRecord["members"]): GroupMember[] {
  return members.map((member) => ({
    botId: member.bot.id,
    name: member.bot.name,
    color: member.bot.color,
    status: member.bot.runs[0]?.status ?? "idle",
  }));
}

function mapGroup(
  group: GroupRecord,
  previews: LatestPreviews,
  work?: Map<string, ConversationWork>,
): Group {
  if (!group.thread) throw new IsolationError("Group is missing its thread");
  const preview = previewFromBlocks(previews.get(group.thread.id)?.[0]?.blocks);
  return {
    id: group.id,
    spaceId: group.spaceId,
    name: group.name,
    pinned: group.pinned,
    sectionId: group.sectionId,
    archivedAt: group.archivedAt?.toISOString() ?? null,
    members: mapGroupMembers(group.members),
    threadId: group.thread.id,
    preview,
    unread: group.thread.unread,
    ...(work
      ? {
          needsInput: work.get(group.thread.id)?.waitingInput ?? false,
          working: work.get(group.thread.id)?.working ?? false,
        }
      : {}),
    updatedAt: group.updatedAt.toISOString(),
    createdAt: group.createdAt.toISOString(),
  };
}

function mapSpaceGroup(group: SpaceGroupRecord, previews: LatestPreviews): SpaceGroup {
  if (!group.thread) throw new IsolationError("Group is missing its thread");
  return {
    id: group.id,
    spaceId: group.spaceId,
    name: group.name,
    pinned: group.pinned,
    sectionId: group.sectionId,
    members: mapGroupMembers(group.members),
    preview: previewFromBlocks(previews.get(group.thread.id)?.[0]?.blocks),
    unread: group.thread.unread,
    updatedAt: group.updatedAt.toISOString(),
  };
}

function hasMinimumActiveMembers(members: readonly unknown[]) {
  return members.length >= GROUP_MEMBER_MIN;
}

async function assertOwnedBots(
  prisma: Pick<PrismaClient, "bot">,
  actor: Actor,
  botIds: string[],
): Promise<GroupMember[]> {
  const unique = [...new Set(botIds)];
  if (unique.length < GROUP_MEMBER_MIN || unique.length > GROUP_MEMBER_MAX) {
    throw new IsolationError(
      `Groups require ${GROUP_MEMBER_MIN} to ${GROUP_MEMBER_MAX} distinct bots`,
    );
  }
  const bots = await prisma.bot.findMany({
    where: {
      id: { in: unique },
      spaceId: actor.spaceId,
      userId: actor.userId,
      archivedAt: null,
    },
    select: { id: true, name: true, color: true },
  });
  if (bots.length !== unique.length) throw new IsolationError();
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  return unique.map((botId) => {
    const bot = botsById.get(botId);
    if (!bot) throw new IsolationError();
    return { botId: bot.id, name: bot.name, color: bot.color };
  });
}

/**
 * Members enter a group in the order the caller lists them, and a group send without a
 * mention wakes the first one. `createMany` stamps every row with the transaction's
 * timestamp, so ties would come back in whatever order Postgres happens to return them:
 * one millisecond per member keeps the caller's order authoritative.
 */
function memberRowsInOrder(groupId: string, botIds: string[], base = Date.now()) {
  return botIds.map((botId, index) => ({
    groupId,
    botId,
    createdAt: new Date(base + index),
  }));
}

const groupMemberOrder = [{ createdAt: "asc" as const }, { botId: "asc" as const }];

type LatestPreviews = Awaited<ReturnType<typeof latestThreadMessages>>;

/** Each group's newest message that is not an automatic continuation, for its preview line. */
function groupPreviews(
  db: Parameters<typeof latestThreadMessages>[0],
  groups: ReadonlyArray<{ thread: { id: string } | null }>,
) {
  return latestThreadMessages(
    db,
    groups.flatMap((group) => (group.thread ? [group.thread.id] : [])),
    { take: 1 },
  );
}

const groupInclude = {
  thread: true,
  members: {
    where: { bot: { archivedAt: null } },
    include: {
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          runs: activeRunSelection,
        },
      },
    },
    orderBy: groupMemberOrder,
  },
} as const;

const groupTargetInclude = {
  thread: { select: { id: true } },
  members: {
    where: { bot: { archivedAt: null } },
    include: {
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          runs: activeRunSelection,
        },
      },
    },
    orderBy: groupMemberOrder,
  },
} as const;

type RunTeardownTarget = {
  id: string;
  homeKey: string;
  kind: string;
  providerRef: string | null;
  botId: string;
  runId: string;
  fence: number;
};

/** `expiresAfter` keeps leases newer than that instant. Resume passes the cleanup epoch. */
async function snapshotRunTeardownTargets(
  tx: Prisma.TransactionClient,
  runIds: string[],
  expiresAfter?: Date,
  ignoreStaleLegacy = false,
): Promise<{ leasedRunIds: string[]; targets: RunTeardownTarget[] }> {
  if (runIds.length === 0) return { leasedRunIds: [], targets: [] };
  const leases = await tx.computerExecutionLease.findMany({
    where: {
      runId: { in: runIds },
      ...(expiresAfter ? { expiresAt: { gt: expiresAfter } } : {}),
    },
    select: { computerId: true, botId: true, runId: true, fence: true },
  });
  const leasedRunIds = [...new Set(leases.map((lease) => lease.runId))];
  // Reclaim rewrites the lease runId. Resume must not follow a leftover executionRunId.
  const legacyRunIds = ignoreStaleLegacy ? leasedRunIds : runIds;
  if (legacyRunIds.length === 0) return { leasedRunIds, targets: [] };

  const leaseComputerIds = [...new Set(leases.map((lease) => lease.computerId))];
  const computers = await tx.computer.findMany({
    where: leaseComputerIds.length
      ? { OR: [{ id: { in: leaseComputerIds } }, { executionRunId: { in: legacyRunIds } }] }
      : { executionRunId: { in: legacyRunIds } },
    select: {
      id: true,
      homeKey: true,
      kind: true,
      providerRef: true,
      executionBotId: true,
      executionRunId: true,
    },
  });
  const computerById = new Map(computers.map((computer) => [computer.id, computer]));
  const targets: RunTeardownTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (computerId: string, botId: string, runId: string, fence: number) => {
    const computer = computerById.get(computerId);
    if (!computer || seen.has(`${computerId}:${runId}`)) return;
    seen.add(`${computerId}:${runId}`);
    const { id, homeKey, kind, providerRef } = computer;
    targets.push({ id, homeKey, kind, providerRef, botId, runId, fence });
  };
  for (const lease of leases) addTarget(lease.computerId, lease.botId, lease.runId, lease.fence);
  for (const computer of computers) {
    if (!computer.executionBotId || !computer.executionRunId) continue;
    if (!legacyRunIds.includes(computer.executionRunId)) continue;
    addTarget(computer.id, computer.executionBotId, computer.executionRunId, 0);
  }
  return { leasedRunIds, targets };
}

async function resumeArchivedGroupTeardown(tx: Prisma.TransactionClient, threadId: string) {
  const cancelled = await tx.run.findMany({
    where: { threadId, status: "cancelled" },
    select: { id: true },
  });
  // Cleanup sets expiresAt to epoch and leaves runId. A TTL lapse is still after that.
  const { leasedRunIds, targets } = await snapshotRunTeardownTargets(
    tx,
    cancelled.map((run) => run.id),
    new Date(0),
    true,
  );
  if (leasedRunIds.length === 0) throw new IsolationError();
  return { cancelledRunIds: leasedRunIds, computers: targets };
}

export async function createGroupInTransaction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: {
    id?: string;
    name: string;
    botIds: string[];
    crmRoleReference?: RecruitingCrmRoleReference;
  },
) {
  await lockSpaceForContentCreation(tx, actor);
  if (input.id) {
    const existing = await tx.chatGroup.findFirst({
      where: { id: input.id, spaceId: actor.spaceId, userId: actor.userId },
      include: groupInclude,
    });
    if (existing) {
      if (existing.archivedAt || !existing.thread) throw new IsolationError();
      return existing;
    }
  }
  const members = await assertOwnedBots(tx, actor, input.botIds);
  const group = await tx.chatGroup.create({
    data: { id: input.id, spaceId: actor.spaceId, userId: actor.userId, name: input.name.trim() },
  });
  await tx.chatGroupMember.createMany({
    data: memberRowsInOrder(
      group.id,
      members.map((member) => member.botId),
    ),
  });
  const thread = await tx.thread.create({
    data: { spaceId: actor.spaceId, groupId: group.id, userId: actor.userId },
  });
  if (input.crmRoleReference)
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: thread.id,
      botId: members[0]!.botId,
      type: "group.created",
      payload: { groupId: group.id, crmRoleReference: input.crmRoleReference },
    });
  return tx.chatGroup.findFirstOrThrow({ where: { id: group.id }, include: groupInclude });
}

export function createGroupRepos(prisma: PrismaClient) {
  async function mapOwnedGroup(actor: Actor, group: GroupRecord): Promise<Group> {
    const link = (await getRecruitingGroupLinks(prisma, actor, [group.id])).get(group.id);
    const [previews, work] = await Promise.all([
      groupPreviews(prisma, [group]),
      conversationWorkFor(prisma, group.thread ? [group.thread.id] : []),
    ]);
    return {
      ...mapGroup(group, previews, work),
      ...link,
    };
  }
  async function listSpaceGroupsForSpaces(
    actor: Actor,
    spaceIds: string[],
    page?: { offset: number },
  ): Promise<SpaceGroup[]> {
    if (spaceIds.length === 0) return [];
    const groups = await prisma.chatGroup.findMany({
      ...(page ? { take: 200, skip: page.offset } : {}),
      where: {
        spaceId: { in: spaceIds },
        userId: actor.userId,
        archivedAt: null,
      },
      select: {
        id: true,
        spaceId: true,
        name: true,
        pinned: true,
        sectionId: true,
        updatedAt: true,
        thread: {
          select: { id: true, unread: true },
        },
        members: groupInclude.members,
      },
      orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }, { id: "asc" }],
    });
    const shown = groups.filter((group) => hasMinimumActiveMembers(group.members));
    const previews = await groupPreviews(prisma, shown);
    return shown.map((group) => mapSpaceGroup(group, previews));
  }

  return {
    async listGroups(
      actor: Actor,
      options: { archived?: boolean; offset?: number; limit?: number; ids?: string[]; roleIds?: string[]; deferRoleProgress?: boolean } = {},
    ): Promise<Group[]> {
      const groups = await prisma.chatGroup.findMany({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: options.archived ? { not: null } : null,
          ...(options.ids ? { id: { in: options.ids } } : {}),
          ...(options.roleIds
            ? { thread: { is: { activeRecruitingRoleId: { in: options.roleIds } } } }
            : {}),
        },
        include: groupInclude,
        orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }, { id: "asc" }],
        ...(options.limit === undefined
          ? {}
          : { take: Math.min(200, Math.max(1, options.limit)), skip: options.offset ?? 0 }),
      });
      const shown = groups.filter((group) => hasMinimumActiveMembers(group.members));
      const roleOf = (group: (typeof shown)[number]) => group.thread?.activeRecruitingRoleId;
      // Archived roles are listed by name to restore or copy; nothing shows their progress.
      const withoutProgress = options.deferRoleProgress || options.archived;
      const [previews, work, requestFacts] = await Promise.all([
        groupPreviews(prisma, shown),
        conversationWorkFor(
          prisma,
          shown.flatMap((group) => (group.thread ? [group.thread.id] : [])),
        ),
        roleRequestFacts(
          prisma,
          actor,
          withoutProgress ? [] : shown.flatMap((group) => roleOf(group) ?? []),
        ),
      ]);
      const waitingRunIds = [...work.values()].flatMap((thread) =>
        thread.turns.map((run) => run.id),
      );
      // messages has no runId index; the waiting threads' ids keep this on (threadId, seq).
      const waitingThreadIds = [...work.values()].flatMap((thread) =>
        thread.turns.length ? [thread.threadId] : [],
      );
      const shownThreadIds = shown.flatMap((group) => (group.thread ? [group.thread.id] : []));
      // A card its turn waits on, and a question left open after its turn ended (closed-asks.ts),
      // read through the partial index on open questions.
      const pendingCards = shownThreadIds.length
        ? await prisma.$queryRaw<{ threadId: string; blocks: unknown }[]>`
            SELECT m."threadId", m.blocks FROM messages m
            WHERE m."threadId" = ANY(${waitingThreadIds}::text[]) AND m."runId" = ANY(${waitingRunIds}::text[])
              AND m.role='bot' AND m.blocks @> '[{"kind":"ask","status":"pending"}]'::jsonb
            UNION ALL
            SELECT m."threadId", m.blocks FROM messages m
            WHERE m."threadId" = ANY(${shownThreadIds}::text[])
              AND m.role='bot' AND m.blocks @> '[{"kind":"ask","heldOpen":true,"status":"pending"}]'::jsonb`
        : [];
      const links = await getRecruitingGroupLinks(
        prisma,
        actor,
        groups.map((group) => group.id),
      );
      return shown.map((group) => ({
        ...mapGroup(group as GroupRecord, previews, work),
        attention: pendingCards
          .filter((card) => card.threadId === group.thread?.id)
          .map((card) => pendingInputAttention(card.blocks))
          .reduce<"approval" | "question" | null>(
            (kind, next) =>
              kind === "approval" || next === "approval" ? "approval" : (next ?? kind),
            null,
          ),
        ...links.get(group.id),
        // The same facts the run facts read for a role (readRoleActivity), so every place agrees.
        ...(roleOf(group) && !withoutProgress
          ? {
              progress: requestFacts.get(roleOf(group)!)?.progress,
              searching: ((facts) =>
                Boolean(facts) &&
                !facts!.progress.unconfirmedSearch &&
                !facts!.progress.searchReadIssue &&
                confirmedSearchRunning(facts!))(requestFacts.get(roleOf(group)!)),
            }
          : {}),
      }));
    },

    listSpaceGroupsForSpaces,

    async getGroup(actor: Actor, groupId: string, options: { includeArchived?: boolean } = {}) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          ...(options.includeArchived ? {} : { archivedAt: null }),
        },
        include: groupInclude,
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      return group as GroupRecord;
    },

    async getGroupTarget(actor: Actor, groupId: string) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
        },
        include: groupTargetInclude,
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      return group;
    },

    /** getGroupTarget for many groups in one read; a group it would refuse is left out. */
    async getGroupTargets(actor: Actor, groupIds: readonly string[]) {
      const groups = groupIds.length
        ? await prisma.chatGroup.findMany({
            where: {
              id: { in: [...new Set(groupIds)] },
              spaceId: actor.spaceId,
              userId: actor.userId,
              archivedAt: null,
            },
            include: groupTargetInclude,
          })
        : [];
      return new Map(
        groups
          .filter((group) => hasMinimumActiveMembers(group.members))
          .map((group) => [group.id, group]),
      );
    },

    async createGroup(
      actor: Actor,
      input: {
        id?: string;
        name: string;
        botIds: string[];
        crmRoleReference?: RecruitingCrmRoleReference;
        role?: boolean;
      },
    ): Promise<Group> {
      const { role, ...group } = input;
      return prisma.$transaction(async (tx) => {
        const opened = await createGroupInTransaction(tx, actor, {
          ...group,
          ...(input.crmRoleReference
            ? { id: recruitingCrmConversationId(actor, input.crmRoleReference) }
            : {}),
        });
        // A role and its conversation are one object; a repeat finds both.
        const dto = mapGroup(opened as GroupRecord, new Map());
        if (opened.thread?.activeRecruitingRoleId) {
          const links = await getRecruitingGroupLinks(tx, actor, [opened.id]);
          return { ...dto, ...links.get(opened.id) };
        }
        if (role && opened.thread) {
          const workspace = await openRecruitingRoleInTransaction(tx, actor, {
            threadId: opened.thread.id,
            title: input.name,
          });
          dto.roleId = workspace.role.id;
        }
        if (input.crmRoleReference) dto.crmRoleReference = input.crmRoleReference;
        return dto;
      });
    },

    async updateGroup(
      actor: Actor,
      input: {
        groupId: string;
        name?: string;
        botIds?: string[];
        pinned?: boolean;
        sectionId?: string | null;
      },
    ): Promise<{ group: Group; cancelledRunIds: string[] }> {
      const members = input.botIds ? await assertOwnedBots(prisma, actor, input.botIds) : undefined;
      const updated = await prisma.$transaction(async (tx) => {
        await lockOwnedGroup(tx, actor, input.groupId);
        const current = await tx.chatGroup.findFirst({
          where: {
            id: input.groupId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            archivedAt: null,
          },
          include: {
            members: { select: { botId: true, bot: { select: { archivedAt: true } } } },
            thread: { select: { id: true } },
          },
        });
        if (!current?.thread) throw new IsolationError();
        if (
          !members &&
          !hasMinimumActiveMembers(
            current.members.filter((member) => member.bot.archivedAt === null),
          )
        ) {
          throw new IsolationError();
        }
        const nextBotIds = new Set(
          members?.map((member) => member.botId) ?? current.members.map((member) => member.botId),
        );
        const removedBotIds = current.members
          .map((member) => member.botId)
          .filter((botId) => !nextBotIds.has(botId));
        const activeRuns = removedBotIds.length
          ? await tx.run.findMany({
              where: {
                threadId: current.thread.id,
                botId: { in: removedBotIds },
                status: {
                  in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"],
                },
              },
              select: { id: true },
            })
          : [];
        if (activeRuns.length) {
          const now = new Date();
          await cancelRunsInTransaction(tx, activeRuns, now);
        }
        if (input.name !== undefined) {
          await tx.chatGroup.update({
            where: { id: input.groupId },
            data: { name: input.name.trim() },
          });
        }
        if (members) {
          await tx.chatGroupMember.deleteMany({ where: { groupId: input.groupId } });
          await tx.chatGroupMember.createMany({
            data: memberRowsInOrder(
              input.groupId,
              members.map((member) => member.botId),
            ),
          });
        }
        await tx.chatGroup.update({
          where: { id: input.groupId },
          data: {
            updatedAt: new Date(),
            pinned: input.pinned,
            sectionId: input.sectionId,
          },
        });
        return tx.chatGroup
          .findFirstOrThrow({
            where: { id: input.groupId },
            include: groupInclude,
          })
          .then((group) => ({ group, cancelledRunIds: activeRuns.map((run) => run.id) }));
      });
      if (!updated.group.thread) throw new IsolationError();
      return {
        group: await mapOwnedGroup(actor, updated.group as GroupRecord),
        cancelledRunIds: updated.cancelledRunIds,
      };
    },

    async archiveGroup(actor: Actor, groupId: string) {
      // Cancelling runs can deadlock with the worker finishing one of them; the retry sees the
      // finished run, or resumes an archive that already committed.
      return withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          await lockOwnedGroup(tx, actor, groupId);
          const current = await tx.chatGroup.findFirst({
            where: {
              id: groupId,
              spaceId: actor.spaceId,
              userId: actor.userId,
            },
            select: { archivedAt: true, thread: { select: { id: true } } },
          });
          if (!current?.thread) throw new IsolationError();
          if (current.archivedAt) return resumeArchivedGroupTeardown(tx, current.thread.id);

          const activeRuns = await tx.run.findMany({
            where: {
              threadId: current.thread.id,
              status: { in: activeRunStatuses },
            },
            select: { id: true },
          });
          const runIds = activeRuns.map((run) => run.id);
          const now = new Date();
          // Snapshot before cancellation commits. An expired lease that has not been
          // reclaimed still names this run's screen.
          const { targets } = await snapshotRunTeardownTargets(tx, runIds);

          if (runIds.length) {
            await cancelRunsInTransaction(tx, activeRuns, now);
            await tx.event.deleteMany({
              where: { type: "thread.progress", runId: { in: runIds } },
            });
          }

          await tx.chatGroup.update({
            where: { id: groupId },
            data: { archivedAt: now, pinned: false },
          });
          // A role's conversation and its role record are archived together, from the page or
          // from chat (recruiting.ts archiveRoleInTransaction), so lists and agents agree.
          await tx.recruitingRole.updateMany({
            where: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              sourceThreadId: current.thread.id,
              archivedAt: null,
            },
            data: { archivedAt: now },
          });

          return { cancelledRunIds: runIds, computers: targets };
        }),
      );
    },

    /** After an archive's teardown: expire the cancelled runs' leases and legacy columns. */
    async releaseArchivedRunLeases(runIds: string[]) {
      if (runIds.length === 0) return;
      await expireComputerExecutionLeases(prisma, { runId: { in: runIds } });
      await prisma.computer.updateMany({
        where: { executionRunId: { in: runIds } },
        data: {
          executionRunId: null,
          executionBotId: null,
          executionLeaseExpiresAt: null,
        },
      });
    },

    async restoreGroup(actor: Actor, groupId: string) {
      await prisma.$transaction(async (tx) => {
        const restored = await tx.chatGroup.updateMany({
          where: { id: groupId, spaceId: actor.spaceId, userId: actor.userId },
          data: { archivedAt: null },
        });
        if (restored.count !== 1) throw new IsolationError();
        await tx.recruitingRole.updateMany({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            sourceThread: { groupId },
            archivedAt: { not: null },
          },
          data: { archivedAt: null },
        });
      });
    },

    async removeGroup(actor: Actor, groupId: string) {
      return prisma.$transaction(async (tx) => {
        await lockOwnedGroup(tx, actor, groupId);
        const group = await tx.chatGroup.findUnique({
          where: { id: groupId },
          select: {
            artifacts: { select: { storageKey: true } },
            members: { orderBy: groupMemberOrder, take: 1, select: { botId: true } },
          },
        });
        const contextBotId = group?.members[0]?.botId;
        if (!contextBotId) throw new IsolationError();
        await tx.routine.deleteMany({
          where: { spaceId: actor.spaceId, userId: actor.userId, thread: { groupId } },
        });
        await deleteRecruitingRoles(tx, { sourceThread: { groupId } });
        await tx.chatGroup.delete({ where: { id: groupId } });
        return {
          contextBotId,
          artifactStorageKeys: group.artifacts.map((artifact) => artifact.storageKey),
        };
      });
    },

    mapGroup: mapOwnedGroup,
  };
}

export async function lockOwnedGroup(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "spaceId" | "userId">,
  groupId: string,
) {
  const locked = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM chat_groups
    WHERE id = ${groupId}
      AND "spaceId" = ${actor.spaceId}
      AND "userId" = ${actor.userId}
    FOR UPDATE
  `;
  if (locked.length !== 1) throw new IsolationError();
}

export async function touchGroupUpdatedAt(
  prisma: Pick<Prisma.TransactionClient, "chatGroup">,
  groupId: string,
) {
  await prisma.chatGroup.update({
    where: { id: groupId },
    data: { updatedAt: new Date() },
  });
}
