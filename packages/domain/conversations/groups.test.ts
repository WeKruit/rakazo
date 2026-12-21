import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createGroupRepos } from "./groups.js";
import { withLatestThreadRows } from "../../db/src/latest-rows.test-support.js";
import { IsolationError } from "../../db/src/scope.js";

describe("listSpaceGroupsForSpaces", () => {
  it("loads and maps compact cross-space group fields", async () => {
    const findMany = vi.fn(async (_query: { where: unknown; select: Record<string, unknown> }) => [
      {
        id: "group-1",
        spaceId: "workspace-2",
        name: "Support crew",
        pinned: true,
        sectionId: null,
        updatedAt: new Date("2026-08-20T00:00:00.000Z"),
        thread: {
          id: "thread-1",
          unread: true,
          messages: [{ blocks: [{ kind: "text", text: "Escalation pending" }] }],
        },
        members: [
          { bot: { id: "bot-1", name: "Triage", color: "#111", runs: [] } },
          {
            bot: {
              id: "bot-2",
              name: "Responder",
              color: "#222",
              runs: [{ status: "running" }],
            },
          },
        ],
      },
    ]);
    const repos = createGroupRepos(withLatestThreadRows({ chatGroup: { findMany } }));
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: false,
    };

    await expect(repos.listSpaceGroupsForSpaces(actor, ["workspace-2"])).resolves.toEqual([
      {
        id: "group-1",
        spaceId: "workspace-2",
        name: "Support crew",
        pinned: true,
        sectionId: null,
        members: [
          { botId: "bot-1", name: "Triage", color: "#111", status: "idle" },
          { botId: "bot-2", name: "Responder", color: "#222", status: "running" },
        ],
        preview: "Escalation pending",
        unread: true,
        updatedAt: "2026-08-20T00:00:00.000Z",
      },
    ]);
    const query = findMany.mock.calls[0]![0];
    expect(query.select).not.toHaveProperty("userId");
    expect(query.select).not.toHaveProperty("archivedAt");
    expect(query.select).not.toHaveProperty("createdAt");
  });
});

describe("archiveGroup", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@example.com",
    isDeploymentOwner: true,
  };
  let queryRaw: ReturnType<typeof vi.fn>;
  let findFirst: ReturnType<typeof vi.fn>;
  let findManyRuns: ReturnType<typeof vi.fn>;
  let findManyComputers: ReturnType<typeof vi.fn>;
  let runUpdateMany: ReturnType<typeof vi.fn>;
  let attemptUpdateMany: ReturnType<typeof vi.fn>;
  let taskUpdateMany: ReturnType<typeof vi.fn>;
  let leaseUpdateMany: ReturnType<typeof vi.fn>;
  let leaseFindMany: ReturnType<typeof vi.fn>;
  let computerUpdateMany: ReturnType<typeof vi.fn>;
  let eventDeleteMany: ReturnType<typeof vi.fn>;
  let groupUpdate: ReturnType<typeof vi.fn>;
  let prisma: PrismaClient;

  beforeEach(() => {
    queryRaw = vi.fn().mockResolvedValue([{ id: "group-1" }]);
    findFirst = vi.fn().mockResolvedValue({ thread: { id: "thread-1" } });
    findManyRuns = vi.fn().mockResolvedValue([
      { id: "run-1", taskId: "task-1" },
      { id: "run-legacy", taskId: "task-legacy" },
    ]);
    // computer-1 matches production: the lease is ownership, executionRunId stays unset.
    // computer-legacy is the executionRunId fallback for a run with no lease row.
    // computer-2's executionRunId names a reclaimed run; resume must not follow that column.
    const computerRows = [
      {
        id: "computer-1",
        homeKey: "home-1",
        kind: "fake",
        providerRef: "computer-1",
        executionBotId: null,
        executionRunId: null,
      },
      {
        id: "computer-2",
        homeKey: "home-2",
        kind: "fake",
        providerRef: "computer-2",
        executionBotId: "bot-4",
        executionRunId: "run-reclaimed",
      },
      {
        id: "computer-expired",
        homeKey: "home-expired",
        kind: "fake",
        providerRef: "computer-expired",
        executionBotId: null,
        executionRunId: null,
      },
      {
        id: "computer-legacy",
        homeKey: "home-legacy",
        kind: "fake",
        providerRef: "computer-legacy",
        executionBotId: "bot-legacy",
        executionRunId: "run-legacy",
      },
    ];
    type ComputerWhere = {
      id?: { in: string[] };
      executionRunId?: { in: string[] };
      OR?: ComputerWhere[];
    };
    const matches = (row: (typeof computerRows)[number], where: ComputerWhere): boolean =>
      (where.OR?.some((clause) => matches(row, clause)) ?? false) ||
      Boolean(where.id?.in.includes(row.id)) ||
      Boolean(row.executionRunId && where.executionRunId?.in.includes(row.executionRunId));
    findManyComputers = vi.fn(async ({ where }: { where: ComputerWhere }) =>
      computerRows.filter((row) => matches(row, where)),
    );
    runUpdateMany = vi.fn();
    attemptUpdateMany = vi.fn();
    taskUpdateMany = vi.fn();
    // computer-1 is a Team computer: bot-2's lease there belongs to a run outside this group.
    // run-1 and run-stale expired without reclaim, so their runId still names the screen.
    // run-reclaimed has no lease row; computer-2's column is not enough to resume.
    const liveUntil = new Date("2099-01-01T00:00:00.000Z");
    // After the cleanup epoch, so a resume still tears this unreclaimed lease down.
    const expiredAt = new Date("2026-09-25T00:00:00.000Z");
    const leaseRows = [
      { computerId: "computer-1", botId: "bot-1", runId: "run-1", fence: 3, expiresAt: liveUntil },
      {
        computerId: "computer-expired",
        botId: "bot-1",
        runId: "run-1",
        fence: 9,
        expiresAt: expiredAt,
      },
      {
        computerId: "computer-1",
        botId: "bot-2",
        runId: "run-other",
        fence: 7,
        expiresAt: liveUntil,
      },
      {
        computerId: "computer-2",
        botId: "bot-3",
        runId: "run-other-group",
        fence: 1,
        expiresAt: liveUntil,
      },
      {
        computerId: "computer-2",
        botId: "bot-4",
        runId: "run-stale",
        fence: 2,
        expiresAt: expiredAt,
      },
    ];
    leaseUpdateMany = vi.fn(
      async ({
        where,
        data,
      }: {
        where: { runId?: { in: string[] } };
        data: { expiresAt?: Date };
      }) => {
        if (!where.runId || !data.expiresAt) return;
        for (const lease of leaseRows) {
          if (where.runId.in.includes(lease.runId)) lease.expiresAt = data.expiresAt;
        }
      },
    );
    type LeaseWhere = { runId: { in: string[] }; expiresAt?: { gt: Date } };
    leaseFindMany = vi.fn(async ({ where }: { where: LeaseWhere }) =>
      leaseRows.filter((lease) => {
        if (!where.runId.in.includes(lease.runId)) return false;
        return !where.expiresAt || lease.expiresAt > where.expiresAt.gt;
      }),
    );
    computerUpdateMany = vi.fn();
    eventDeleteMany = vi.fn();
    groupUpdate = vi.fn();
    const tx = {
      $queryRaw: queryRaw,
      chatGroup: { findFirst, update: groupUpdate },
      run: { findMany: findManyRuns, updateMany: runUpdateMany },
      attempt: { updateMany: attemptUpdateMany },
      task: { updateMany: taskUpdateMany },
      computerExecutionLease: { findMany: leaseFindMany, updateMany: leaseUpdateMany },
      computer: { findMany: findManyComputers, updateMany: computerUpdateMany },
      event: { deleteMany: eventDeleteMany },
      recruitingRole: { updateMany: vi.fn(async () => ({ count: 0 })) },
    };
    prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      computerExecutionLease: { updateMany: leaseUpdateMany },
      computer: { updateMany: computerUpdateMany },
    } as unknown as PrismaClient;
  });

  it("retries an archive that deadlocked with the worker finishing a run", async () => {
    const deadlock = Object.assign(
      new Error("Transaction failed due to a write conflict or a deadlock"),
      {
        code: "P2034",
      },
    );
    runUpdateMany.mockRejectedValueOnce(deadlock);
    const repos = createGroupRepos(prisma);

    await expect(repos.archiveGroup(actor, "group-1")).resolves.toMatchObject({
      cancelledRunIds: ["run-1", "run-legacy"],
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(groupUpdate).toHaveBeenCalledOnce();
  });

  it("tears down only this thread's runs, each under its own lease", async () => {
    const repos = createGroupRepos(prisma);

    await expect(repos.archiveGroup(actor, "group-1")).resolves.toEqual({
      cancelledRunIds: ["run-1", "run-legacy"],
      computers: [
        {
          id: "computer-1",
          homeKey: "home-1",
          kind: "fake",
          providerRef: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          fence: 3,
        },
        {
          id: "computer-expired",
          homeKey: "home-expired",
          kind: "fake",
          providerRef: "computer-expired",
          botId: "bot-1",
          runId: "run-1",
          fence: 9,
        },
        {
          id: "computer-legacy",
          homeKey: "home-legacy",
          kind: "fake",
          providerRef: "computer-legacy",
          botId: "bot-legacy",
          runId: "run-legacy",
          fence: 0,
        },
      ],
    });
    expect(leaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { runId: { in: ["run-1", "run-legacy"] } },
      }),
    );

    expect(queryRaw).toHaveBeenCalled();
    expect(findManyRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ threadId: "thread-1" }),
      }),
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "group-1",
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
        select: { archivedAt: true, thread: { select: { id: true } } },
      }),
    );
    // The leases outlive the transaction so the caller's screen release still carries the fence.
    expect(leaseUpdateMany).not.toHaveBeenCalled();
    expect(computerUpdateMany).not.toHaveBeenCalled();
    expect(groupUpdate).toHaveBeenCalledWith({
      where: { id: "group-1" },
      data: expect.objectContaining({ pinned: false, archivedAt: expect.any(Date) }),
    });
  });

  it("expires the archived runs' leases and legacy columns once teardown is done", async () => {
    const expire = vi.fn();
    const clear = vi.fn();
    const repos = createGroupRepos({
      computerExecutionLease: { updateMany: expire },
      computer: { updateMany: clear },
    } as unknown as PrismaClient);

    await repos.releaseArchivedRunLeases([]);
    expect(expire).not.toHaveBeenCalled();
    await repos.releaseArchivedRunLeases(["run-1"]);
    expect(expire).toHaveBeenCalledWith({
      where: { runId: { in: ["run-1"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(clear).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["run-1"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
  });

  it("resumes teardown for cancelled runs whose lease row still names them", async () => {
    const archivedAt = new Date("2026-09-26T00:00:00.000Z");
    findFirst.mockResolvedValue({ archivedAt, thread: { id: "thread-1" } });
    findManyRuns.mockResolvedValue([{ id: "run-1" }, { id: "run-stale" }, { id: "run-reclaimed" }]);
    const repos = createGroupRepos(prisma);

    const archived = await repos.archiveGroup(actor, "group-1");
    expect(archived).toEqual({
      cancelledRunIds: ["run-1", "run-stale"],
      computers: [
        {
          id: "computer-1",
          homeKey: "home-1",
          kind: "fake",
          providerRef: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          fence: 3,
        },
        {
          id: "computer-expired",
          homeKey: "home-expired",
          kind: "fake",
          providerRef: "computer-expired",
          botId: "bot-1",
          runId: "run-1",
          fence: 9,
        },
        {
          id: "computer-2",
          homeKey: "home-2",
          kind: "fake",
          providerRef: "computer-2",
          botId: "bot-4",
          runId: "run-stale",
          fence: 2,
        },
      ],
    });

    expect(queryRaw).toHaveBeenCalled();
    expect(findManyRuns).toHaveBeenCalledWith({
      where: { threadId: "thread-1", status: "cancelled" },
      select: { id: true },
    });
    expect(leaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          runId: { in: ["run-1", "run-stale", "run-reclaimed"] },
          expiresAt: { gt: new Date(0) },
        },
      }),
    );
    expect(groupUpdate).not.toHaveBeenCalled();
    expect(runUpdateMany).not.toHaveBeenCalled();
    expect(leaseUpdateMany).not.toHaveBeenCalled();
    expect(computerUpdateMany).not.toHaveBeenCalled();

    await repos.releaseArchivedRunLeases(archived.cancelledRunIds);
    expect(leaseUpdateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-1", "run-stale"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(computerUpdateMany).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["run-1", "run-stale"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });

    await expect(repos.archiveGroup(actor, "group-1")).rejects.toBeInstanceOf(IsolationError);
    expect(groupUpdate).not.toHaveBeenCalled();
  });

  it("rejects an already-archived group when no lease still names a cancelled run", async () => {
    findFirst.mockResolvedValue({
      archivedAt: new Date("2026-09-26T00:00:00.000Z"),
      thread: { id: "thread-1" },
    });
    findManyRuns.mockResolvedValue([{ id: "run-reclaimed" }]);
    const repos = createGroupRepos(prisma);

    await expect(repos.archiveGroup(actor, "group-1")).rejects.toBeInstanceOf(IsolationError);
    expect(queryRaw).toHaveBeenCalled();
    expect(leaseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          runId: { in: ["run-reclaimed"] },
          expiresAt: { gt: new Date(0) },
        },
      }),
    );
    expect(groupUpdate).not.toHaveBeenCalled();
    expect(leaseUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects when the group is missing", async () => {
    findFirst.mockResolvedValue(null);
    const repos = createGroupRepos(prisma);
    await expect(repos.archiveGroup(actor, "group-1")).rejects.toBeInstanceOf(IsolationError);
    expect(groupUpdate).not.toHaveBeenCalled();
  });
});

describe("removeGroup", () => {
  it("removes only the owned Crew's routines before its thread can be detached", async () => {
    const actor = {
      spaceId: "space-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: false,
    };
    const routines = [
      { id: "crew-routine", spaceId: actor.spaceId, userId: actor.userId, groupId: "group-1" },
      { id: "dm-routine", spaceId: actor.spaceId, userId: actor.userId, groupId: null },
      { id: "other-crew", spaceId: actor.spaceId, userId: actor.userId, groupId: "group-2" },
      { id: "other-user", spaceId: actor.spaceId, userId: "user-2", groupId: "group-1" },
    ];
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "group-1" }]),
      recruitingReply: { deleteMany: vi.fn() },
      recruitingRole: { deleteMany: vi.fn() },
      chatGroup: {
        findUnique: vi.fn(async () => ({ members: [{ botId: "bot-1" }], artifacts: [] })),
        delete: vi.fn(async () => {
          expect(routines.some((routine) => routine.id === "crew-routine")).toBe(false);
        }),
      },
      routine: {
        deleteMany: vi.fn(
          async ({
            where,
          }: {
            where: { spaceId: string; userId: string; thread: { groupId: string } };
          }) => {
            for (let i = routines.length - 1; i >= 0; i--) {
              const routine = routines[i]!;
              if (
                routine.spaceId === where.spaceId &&
                routine.userId === where.userId &&
                routine.groupId === where.thread.groupId
              )
                routines.splice(i, 1);
            }
          },
        ),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    await expect(createGroupRepos(prisma).removeGroup(actor, "group-1")).resolves.toEqual({
      contextBotId: "bot-1",
      artifactStorageKeys: [],
    });
    expect(tx.routine.deleteMany).toHaveBeenCalledWith({
      where: { spaceId: actor.spaceId, userId: actor.userId, thread: { groupId: "group-1" } },
    });
    expect(routines.map((routine) => routine.id)).toEqual([
      "dm-routine",
      "other-crew",
      "other-user",
    ]);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.routine.deleteMany.mock.invocationCallOrder[0]!,
    );
  });
});

describe("createGroup", () => {
  it("reuses one fixed CRM conversation and preserves its real creation locator after a retry", async () => {
    const actor = {
      userId: "owner",
      spaceId: "space",
      email: "owner@example.test",
      isDeploymentOwner: false,
    };
    const reference = {
      sourceId: "crm",
      serverRevision: 2,
      organizationId: "10000000-0000-4000-8000-000000000001",
      crmRoleId: "20000000-0000-4000-8000-000000000002",
    };
    let row: any = null;
    const stamp = new Date("2026-10-22T00:00:00Z");
    const tx = {
      $queryRaw: vi.fn(async (): Promise<Array<{ id: string }>> => []),
      spaceMember: {
        findUnique: vi.fn(async () => ({ organizationId: "org", space: { deletingAt: null } })),
      },
      bot: {
        findMany: vi.fn(async () => [
          { id: "main", name: "Main", color: "ink" },
          { id: "outreach", name: "Outreach", color: "ink" },
        ]),
      },
      chatGroup: {
        findFirst: vi.fn(async () => row),
        create: vi.fn(
          async ({ data }) =>
            (row = {
              ...data,
              pinned: false,
              sectionId: null,
              archivedAt: null,
              createdAt: stamp,
              updatedAt: stamp,
              thread: { id: "thread", unread: false, messages: [] },
              members: [
                {
                  botId: "main",
                  bot: { id: "main", name: "Main", color: "ink", runs: [], archivedAt: null },
                },
                {
                  botId: "outreach",
                  bot: {
                    id: "outreach",
                    name: "Outreach",
                    color: "ink",
                    runs: [],
                    archivedAt: null,
                  },
                },
              ],
            }),
        ),
        findFirstOrThrow: vi.fn(async () => row),
        update: vi.fn(async ({ data }) => Object.assign(row, data)),
      },
      chatGroupMember: { createMany: vi.fn() },
      thread: {
        create: vi.fn(async () => ({ id: "thread" })),
        update: vi.fn(async () => ({ nextEventSeq: 1 })),
      },
      event: { create: vi.fn(async ({ data }) => data) },
    };
    const readLocator = vi.fn(async () => [{ groupId: row.id, bindingEffectId: null, reference }]);
    const prisma = {
      $transaction: vi.fn(async (fn) => fn(tx)),
      $queryRaw: readLocator,
      run: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;
    const input = { name: "Exact role", botIds: ["main", "outreach"], crmRoleReference: reference };
    const repo = createGroupRepos(prisma);
    const first = await repo.createGroup(actor, input);
    expect(await repo.createGroup(actor, input)).toEqual(first);
    expect(tx.chatGroup.create).toHaveBeenCalledOnce();
    expect(tx.thread.create).toHaveBeenCalledOnce();
    expect(tx.event.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        spaceId: actor.spaceId,
        threadId: "thread",
        botId: "main",
        type: "group.created",
        payload: { groupId: first.id, crmRoleReference: reference },
      }),
    });
    expect(first.crmRoleReference).toEqual(reference);
    expect(tx.$queryRaw.mock.calls).toHaveLength(2);
    tx.$queryRaw.mockResolvedValueOnce([{ id: first.id }]);
    const updated = await repo.updateGroup(actor, { groupId: first.id, name: "Renamed role" });
    expect(updated.group).toMatchObject({ name: "Renamed role", crmRoleReference: reference });
    expect(await repo.mapGroup(actor, row)).toMatchObject({ crmRoleReference: reference });
    const locatorReads = readLocator.mock.calls.filter((call) =>
      JSON.stringify(call).includes("crmBindingEffectId"),
    );
    expect(locatorReads).toHaveLength(2);
  });
  it("keeps the caller's member order instead of the insert order", async () => {
    const createMany = vi.fn();
    const groupRow = {
      id: "group-1",
      spaceId: "workspace-1",
      userId: "user-1",
      name: "Support crew",
      pinned: false,
      sectionId: null,
      archivedAt: null,
      createdAt: new Date("2026-10-10T00:00:00.000Z"),
      updatedAt: new Date("2026-10-10T00:00:00.000Z"),
      thread: { id: "thread-1", unread: false, messages: [] },
      members: [
        { bot: { id: "lead", name: "Lead", color: "#111", runs: [] } },
        { bot: { id: "build", name: "Build", color: "#222", runs: [] } },
      ],
    };
    const tx = {
      $queryRaw: vi.fn(),
      spaceMember: {
        findUnique: vi.fn(async () => ({
          organizationId: "org-1",
          space: { deletingAt: null },
        })),
      },
      chatGroup: {
        create: vi.fn(async () => ({ id: "group-1" })),
        findFirstOrThrow: vi.fn(async () => groupRow),
      },
      chatGroupMember: { createMany },
      thread: { create: vi.fn() },
    };
    // The bots come back in a different order than the caller asked for, so the recorded
    // order has to come from the input, not from the lookup.
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      bot: {
        findMany: vi.fn(async () => [
          { id: "build", name: "Build", color: "#222" },
          { id: "lead", name: "Lead", color: "#111" },
        ]),
      },
    } as unknown as PrismaClient;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.com",
      isDeploymentOwner: false,
    };

    Object.assign(tx, { bot: prisma.bot });
    const group = await createGroupRepos(prisma).createGroup(actor, {
      name: "Support crew",
      botIds: ["lead", "build"],
    });

    const rows = createMany.mock.calls[0]![0].data as Array<{ botId: string; createdAt: Date }>;
    expect(rows.map((row) => row.botId)).toEqual(["lead", "build"]);
    expect(rows[0]!.createdAt.getTime()).toBeLessThan(rows[1]!.createdAt.getTime());
    expect(tx.chatGroup.findFirstOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          members: expect.objectContaining({
            orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
          }),
        }),
      }),
    );
    expect(group.members.map((member) => member.botId)).toEqual(["lead", "build"]);
  });
});

describe("group pending attention", () => {
  const group = {
    id: "group",
    spaceId: "space",
    userId: "human",
    name: "Role",
    pinned: false,
    sectionId: null,
    archivedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    thread: { id: "thread", unread: false, messages: [] },
    members: ["a", "b"].map((id) => ({ bot: { id, name: id, color: "ink", runs: [] } })),
  };
  const waiting = {
    id: "run",
    threadId: "thread",
    botId: "a",
    spaceId: "space",
    userId: "human",
    status: "waiting_input",
    trigger: "user",
    createdAt: new Date(),
    startedAt: null,
    bot: { name: "a" },
    sourceMessage: null,
  };
  const actor = {
    spaceId: "space",
    userId: "human",
    email: "human@example.test",
    isDeploymentOwner: false,
  };
  const list = (runs: unknown[], cards: unknown[]) => {
    const queryRaw = vi.fn(async (sql: unknown) => {
      const text = Array.isArray(sql) ? sql.join("?") : "";
      // The one work read asks for the conversations' owners; previews and the rest come back empty.
      if (text.includes("roleSearchActive"))
        return [{ id: "thread", spaceId: "space", userId: "human", roleSearchActive: false }];
      return text.includes('"heldOpen":true') ? cards : [];
    });
    const prisma = {
      chatGroup: { findMany: vi.fn(async () => [group]) },
      run: { findMany: vi.fn(async () => runs) },
      $queryRaw: queryRaw,
    };
    return createGroupRepos(prisma as unknown as PrismaClient).listGroups(actor);
  };

  it.each([false, true])("classifies pending card metadata (approval=%s)", async (approval) => {
    const result = await list(
      [waiting],
      [
        {
          threadId: "thread",
          blocks: [
            { kind: "ask", status: "pending", ...(approval ? { approvalEffectId: "effect" } : {}) },
          ],
        },
      ],
    );
    expect(result[0]).toMatchObject({
      needsInput: true,
      working: false,
      attention: approval ? "approval" : "question",
    });
  });

  it("keeps a question left open after its turn ended", async () => {
    const result = await list(
      [],
      [{ threadId: "thread", blocks: [{ kind: "ask", status: "pending", heldOpen: true }] }],
    );
    expect(result[0]).toMatchObject({ attention: "question" });
  });
});
