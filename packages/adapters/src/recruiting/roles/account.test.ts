import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import * as accounts from "@rakazo/domain/accounts";
import * as conversations from "@rakazo/domain/conversations";
import * as interviews from "@rakazo/domain/interviews";
import * as roles from "@rakazo/domain/roles";
import * as search from "@rakazo/domain/search";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as reads from "../../recruiting-reads.js";
import { readRecruitingAccountView } from "./account.js";

vi.mock("@rakazo/domain/accounts", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/accounts")>()),
  createRepos: vi.fn(),
}));
vi.mock("@rakazo/domain/conversations", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/conversations")>()),
  createGroupRepos: vi.fn(),
}));
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  getRecruitingWorkspace: vi.fn(),
  getRecruitingWorkspaces: vi.fn(),
  listRecruitingFeedback: vi.fn(),
  listRecruitingReminders: vi.fn(),
}));
vi.mock("@rakazo/domain/search", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/search")>()),
  readRecruitingSearchQuality: vi.fn(),
  readRecruitingVerdictPatterns: vi.fn(),
}));
vi.mock("@rakazo/domain/interviews", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/interviews")>()),
  listRecruitingSchedulingPlans: vi.fn(),
}));
vi.mock("../../recruiting-reads.js", async (original) => ({
  ...(await original<typeof reads>()),
  getRecruitingRoleCandidates: vi.fn(),
  getRecruitingRoleCampaign: vi.fn(),
  getRecruitingCorrespondence: vi.fn(),
  getRecruitingCrmData: vi.fn(),
}));
const actor: Actor = {
  userId: "user-a",
  spaceId: "space-a",
  email: "recruiter@example.test",
  isDeploymentOwner: false,
};
const role = (id: string, userId = actor.userId, spaceId = actor.spaceId) => ({
  id,
  title: `Role ${id}`,
  sourceThreadId: `thread-${id}`,
  userId,
  spaceId,
  archivedAt: null,
  sourceThread: { id: `thread-${id}`, botId: `bot-${id}`, groupId: null, userId, spaceId },
});
const rows = [
  role("a"),
  role("b"),
  role("c"),
  role("foreign", "user-b"),
  role("other-space", actor.userId, "space-b"),
];
const routine = (id: string, threadId: string, userId = actor.userId, spaceId = actor.spaceId) => ({
  id,
  threadId,
  botId: `main-${threadId}`,
  userId,
  spaceId,
  name: "Saved routine",
  prompt: "Review saved replies",
  crons: ["0 9 * * *"],
  timezone: "UTC",
  active: true,
  notify: true,
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  lastRunAt: null,
  nextRunAt: null,
  createdAt: new Date("2026-10-30T00:00:00Z"),
});
const routines = [
  routine("routine-a", "thread-a"),
  routine("routine-b", "thread-b"),
  routine("routine-global", "global-main"),
  routine("routine-foreign", "thread-foreign", "user-b"),
  routine("routine-other-space", "thread-other-space", actor.userId, "space-b"),
];
const match = (row: ReturnType<typeof role>, where: Record<string, unknown>) =>
  row.userId === where.userId &&
  row.spaceId === where.spaceId &&
  (!where.id ||
    (typeof where.id === "string"
      ? row.id === where.id
      : "in" in (where.id as object)
        ? (where.id as { in: string[] }).in.includes(row.id)
        : row.id < (where.id as { lt: string }).lt));
function fixture() {
  const prisma = {
    $queryRaw: vi.fn(async (query: { sql: string; values: unknown[] }) =>
      query.sql.includes('SELECT c."roleId",g.grade,count(*)') && query.values.includes("a")
        ? [
            { roleId: "a", grade: "Strong", count: 7 },
            { roleId: "a", grade: "Promising", count: 13 },
            { roleId: "a", grade: null, count: 100 },
          ]
        : [],
    ),
    routine: {
      findMany: vi.fn(async ({ where, take }) =>
        routines
          .filter(
            (row) =>
              row.userId === where.userId &&
              row.spaceId === where.spaceId &&
              (!where.threadId || row.threadId === where.threadId) &&
              (!where.id?.gt || row.id > where.id.gt),
          )
          .slice(0, take),
      ),
    },
    externalEffect: { findMany: vi.fn(async () => []) },
    recruitingRoleCampaign: { findMany: vi.fn(async () => []) },
    run: {
      findMany: vi.fn(async ({ where }) =>
        where.threadId.in.includes("thread-a") ? [{ id: "run-waiting-a" }] : [],
      ),
    },
    recruitingCandidate: {
      groupBy: vi.fn(async ({ where }) =>
        where.roleId.in
          .filter((id: string) => id === "a")
          .flatMap((roleId: string) =>
            where.shortlisted
              ? [{ roleId, grade: null, _count: { _all: 3 } }]
              : [
                  { roleId, grade: "Strong", _count: { _all: 7 } },
                  { roleId, grade: "Promising", _count: { _all: 13 } },
                  { roleId, grade: null, _count: { _all: 100 } },
                ],
          ),
      ),
    },
    message: {
      groupBy: vi.fn(async ({ where }) =>
        where.threadId.in
          .filter((id: string) => id === "thread-a")
          .map((threadId: string) => ({
            threadId,
            _max: { createdAt: new Date("2026-10-30T12:00:00Z") },
          })),
      ),
      findMany: vi.fn(async ({ where }) =>
        where.runId.in.includes("run-waiting-a")
          ? [
              {
                threadId: "thread-a",
                blocks: [{ kind: "ask", status: "pending", text: "Approve the first email?" }],
              },
            ]
          : [],
      ),
    },
    recruitingRole: {
      findFirst: vi.fn(async ({ where }) => rows.find((row) => match(row, where)) ?? null),
      findMany: vi.fn(async ({ where, orderBy, skip = 0, take }) =>
        rows
          .filter((row) => match(row, where))
          .sort((a, b) =>
            orderBy?.id === "desc" ? b.id.localeCompare(a.id) : a.id.localeCompare(b.id),
          )
          .slice(skip, take === undefined ? undefined : skip + take),
      ),
      count: vi.fn(async ({ where }) => rows.filter((row) => match(row, where)).length),
    },
  } as unknown as PrismaClient;
  const deps = { prisma, artifacts: {} as never, connectors: {} as never };
  return { prisma, deps };
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(accounts.createRepos).mockReturnValue({
    getBot: async (_actor: Actor, id: string) => ({ id, thread: { id: `thread-${id.slice(4)}` } }),
  } as never);
  vi.mocked(conversations.createGroupRepos).mockReturnValue({
    getGroupTargets: async () => new Map(),
  } as never);
  // No up-front answers: each role takes the one-conversation read, as before the batch.
  vi.mocked(roles.getRecruitingWorkspaces).mockResolvedValue(new Map());
  vi.mocked(roles.getRecruitingWorkspace).mockImplementation(
    async (_prisma, _actor, { threadId }) =>
      ({
        role: {
          id: threadId.slice(7),
          spaceId: actor.spaceId,
          userId: actor.userId,
          sourceThreadId: threadId,
          title: `Role ${threadId.slice(7)}`,
          revision: 1,
          currentRevisionId: `revision-${threadId.slice(7)}`,
        },
        revision: {
          id: `revision-${threadId.slice(7)}`,
          roleId: threadId.slice(7),
          revision: 1,
          sourceRefs: [],
          criteria: [],
          preferences: [],
          definitionQuestions: [],
          createdAt: "2026-10-30T00:00:00Z",
        },
        crmTarget: null,
      }) as never,
  );
  vi.mocked(roles.listRecruitingFeedback).mockResolvedValue({ feedback: [], nextCursor: null });
  vi.mocked(search.readRecruitingSearchQuality).mockResolvedValue({
    rounds: [],
    goodExample: 0,
    notFit: 0,
  });
  vi.mocked(search.readRecruitingVerdictPatterns).mockResolvedValue({ role: [], allRoles: [] });
  vi.mocked(roles.listRecruitingReminders).mockResolvedValue({ items: [], overdueCount: 0 });
  vi.mocked(interviews.listRecruitingSchedulingPlans).mockResolvedValue({
    plans: [],
    slots: [],
    partial: false,
  });
  vi.mocked(reads.getRecruitingRoleCandidates).mockResolvedValue({
    items: [],
    nextCursor: null,
    total: 0,
    counts: { shortlisted: 0, replied: 0 },
    crmStatus: "not_bound",
  });
  vi.mocked(reads.getRecruitingRoleCampaign).mockResolvedValue({
    status: "none",
    serverId: null,
    campaign: null,
    leads: [],
  });
  vi.mocked(reads.getRecruitingCorrespondence).mockResolvedValue({
    roleId: "a",
    status: "empty",
    checkedAt: null,
    connectionChanged: false,
    connections: [],
    emails: [],
    events: [],
    contacts: [],
    partial: false,
    nextCursor: null,
  });
});
describe("account recruiting reads", () => {
  it("lists authorized role IDs for interview pagination without reading candidate or status details", async () => {
    const { deps, prisma } = fixture();
    const result = await readRecruitingAccountView(deps, actor, {
      view: "roles",
      roleDirectoryOnly: true,
      limit: 2,
    });
    expect(result.items).toEqual([{ roleId: "c" }, { roleId: "b" }]);
    expect(result.nextCursor).toBe("b");
    expect(accounts.createRepos).toHaveBeenCalled();
    expect(roles.getRecruitingWorkspace).not.toHaveBeenCalled();
    expect(prisma.recruitingCandidate.groupBy).not.toHaveBeenCalled();
    expect(reads.getRecruitingRoleCandidates).not.toHaveBeenCalled();
  });
  it("pages all native recruiting routines across distinct bots including global Main in one owned query", async () => {
    const { deps, prisma } = fixture();
    const first = await readRecruitingAccountView(deps, actor, { view: "routines", limit: 2 });
    expect(first.roles.map((role) => role.id)).toEqual(["c", "b", "a"]);
    expect(first.routines?.map((item) => item.id)).toEqual(["routine-a", "routine-b"]);
    expect(first.nextCursor).toBe("routine-b");
    expect(first.routines?.[0]).toMatchObject({
      threadId: "thread-a",
      createdAt: "2026-10-30T00:00:00.000Z",
    });
    expect(prisma.routine.findMany).toHaveBeenCalledExactlyOnceWith({
      take: 3,
      skip: 0,
      orderBy: { id: "asc" },
      where: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        bot: { userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
        thread: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          group: { userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
        },
      },
    });
    const second = await readRecruitingAccountView(deps, actor, {
      view: "routines",
      cursor: first.nextCursor!,
      limit: 2,
    });
    expect(second.routines?.map((item) => item.id)).toEqual(["routine-global"]);
    expect(second.nextCursor).toBeNull();
    expect(roles.getRecruitingWorkspace).not.toHaveBeenCalled();
  });
  it("filters routine reads by canonical role identity and refuses foreign roles before listing routines", async () => {
    const { deps, prisma } = fixture();
    const selected = await readRecruitingAccountView(deps, actor, {
      view: "routines",
      roleId: "a",
      limit: 20,
    });
    expect(selected.routines?.map((item) => item.threadId)).toEqual(["thread-a"]);
    expect(
      (
        await readRecruitingAccountView(deps, actor, {
          view: "routines",
          roleId: "a",
          cursor: "routine-a",
          limit: 20,
        })
      ).routines,
    ).toEqual([]);
    vi.mocked(prisma.routine.findMany).mockClear();
    await expect(
      readRecruitingAccountView(deps, actor, { view: "routines", roleId: "foreign", limit: 20 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(prisma.routine.findMany).not.toHaveBeenCalled();
    const other = await readRecruitingAccountView(
      deps,
      { ...actor, userId: "user-b" },
      { view: "routines", limit: 20 },
    );
    expect(other.routines?.map((item) => item.id)).toEqual(["routine-foreign"]);
  });
  it("paginates active roles while retaining a full owned role picker", async () => {
    const { deps } = fixture();
    const first = await readRecruitingAccountView(deps, actor, { view: "roles", limit: 2 });
    expect(first.roles.map((role) => role.id)).toEqual(["c", "b", "a"]);
    expect(first.items.map((item) => item.roleId)).toEqual(["c", "b"]);
    expect(first.nextCursor).toBe("b");
    const second = await readRecruitingAccountView(deps, actor, {
      view: "roles",
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.roleId)).toEqual(["a"]);
    expect(second.nextCursor).toBeNull();
    expect(first.total).toBe(3);
    expect(second.total).toBeUndefined();
    const jumped = await readRecruitingAccountView(deps, actor, {
      view: "roles",
      limit: 2,
      offset: 2,
    });
    expect(jumped.items.map((item) => item.roleId)).toEqual(["a"]);
    expect(jumped.total).toBe(3);
    await expect(
      readRecruitingAccountView(deps, actor, {
        view: "roles",
        limit: 2,
        offset: 2,
        cursor: "b",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("reports each role's status from saved records for the global agent", async () => {
    const { deps, prisma } = fixture();
    // The merged Results page includes an email-only person without an Exa grade.
    // Another role's CRM membership is incomplete, so its total is unknown.
    vi.mocked(reads.getRecruitingRoleCandidates).mockImplementation(
      async (_deps, _actor, target) => ({
        items: [],
        nextCursor: null,
        total: target.threadId === "thread-a" ? 121 : null,
        counts: { shortlisted: 0, replied: 0 },
        crmStatus: "ok",
        crmCountsComplete: false,
      }),
    );
    const view = await readRecruitingAccountView(deps, actor, {
      view: "roles",
      limit: 2,
      offset: 1,
    });
    expect(view.items).toEqual([
      {
        roleId: "b",
        status: {
          savedPeople: null,
          grades: {},
          shortlisted: 0,
          lastActivityAt: null,
          waitingOnYou: null,
        },
      },
      {
        roleId: "a",
        status: {
          savedPeople: 121,
          grades: { Strong: 7, Promising: 13 },
          shortlisted: 3,
          lastActivityAt: "2026-10-30T12:00:00.000Z",
          waitingOnYou: { kind: "question", text: "Approve the first email?" },
        },
      },
    ]);
    // Every status read stays inside this user's Space.
    for (const call of vi.mocked(prisma.recruitingCandidate.groupBy).mock.calls)
      expect(call[0]?.where).toMatchObject({ role: { spaceId: "space-a", userId: "user-a" } });
    expect(vi.mocked(prisma.run.findMany).mock.calls[0]?.[0]?.where).toMatchObject({
      thread: { spaceId: "space-a", userId: "user-a" },
    });
  });
  it("reads the status of exactly the listed roles for a filtered roles table", async () => {
    const { deps } = fixture();
    const view = await readRecruitingAccountView(deps, actor, {
      view: "roles",
      roleIds: ["a", "c"],
      limit: 2,
    });
    expect(view.items.map((item) => item.roleId)).toEqual(["c", "a"]);
    expect(view.roles.map((role) => role.id)).toEqual(["c", "b", "a"]);
    for (const extra of [{ offset: 1 }, { cursor: "b" }, { roleId: "a" }])
      await expect(
        readRecruitingAccountView(deps, actor, {
          view: "roles",
          roleIds: ["a"],
          limit: 1,
          ...extra,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("rejects a global role cursor when one role is selected", async () => {
    const { deps } = fixture();
    await expect(
      readRecruitingAccountView(deps, actor, {
        view: "roles",
        roleId: "a",
        cursor: "a",
        limit: 20,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("never exposes another user or Space and rejects an explicit foreign role", async () => {
    const { deps } = fixture();
    for (const roleId of ["foreign", "other-space", "missing"])
      await expect(
        readRecruitingAccountView(deps, actor, { view: "roles", roleId, limit: 20 }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const other = await readRecruitingAccountView(
      deps,
      { ...actor, userId: "user-b" },
      { view: "roles", limit: 20 },
    );
    expect(other.roles.map((role) => role.id)).toEqual(["foreign"]);
  });
  for (const view of [
    "feedback",
    "shortlist",
    "contacts",
    "sequence",
    "inbox",
    "interview",
    "tasks",
  ] as const)
    it(`reads ${view} through the same authorized role services`, async () => {
      const { deps } = fixture();
      const result = await readRecruitingAccountView(deps, actor, { view, roleId: "a", limit: 20 });
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.roleId).toBe("a");
      expect(roles.getRecruitingWorkspace).toHaveBeenCalledWith(deps.prisma, actor, {
        threadId: "thread-a",
      });
      const key = {
        feedback: "feedback",
        shortlist: "candidates",
        contacts: "candidates",
        sequence: "campaigns",
        inbox: "correspondence",
        interview: "scheduling",
        tasks: "reminders",
      }[view];
      expect(result.items[0]).toHaveProperty(key);
    });
  it("passes candidate pagination only to the exact selected role", async () => {
    const { deps } = fixture();
    await readRecruitingAccountView(deps, actor, {
      view: "shortlist",
      roleId: "a",
      limit: 20,
      itemCursor: "saved-candidate-cursor",
    });
    expect(reads.getRecruitingRoleCandidates).toHaveBeenCalledWith(
      expect.anything(),
      actor,
      expect.objectContaining({ threadId: "thread-a" }),
      expect.objectContaining({ cursor: "saved-candidate-cursor", shortlistedOnly: true }),
      expect.objectContaining({ summary: false }),
    );
    await expect(
      readRecruitingAccountView(deps, actor, {
        view: "shortlist",
        limit: 20,
        itemCursor: "cursor",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("reuses the fetched full workspace and keeps inbox email cursors out of candidate paging", async () => {
    const { deps } = fixture();
    const result = await readRecruitingAccountView(deps, actor, {
      view: "inbox",
      roleId: "a",
      limit: 20,
      itemCursor: "200",
    });
    expect(result.items[0]?.workspace).toMatchObject({
      role: { id: "a" },
      crmTarget: null,
      revision: { id: "revision-a" },
    });
    expect(result.items[0]?.candidates).toBeDefined();
    expect(roles.getRecruitingWorkspace).toHaveBeenCalledTimes(1);
    expect(reads.getRecruitingRoleCandidates).toHaveBeenCalledWith(
      expect.anything(),
      actor,
      expect.anything(),
      { threadId: "thread-a", limit: 50 },
      expect.objectContaining({ summary: true }),
    );
    expect(reads.getRecruitingCorrespondence).toHaveBeenCalledWith(
      deps.prisma,
      actor,
      expect.anything(),
      "inbox",
      undefined,
      undefined,
      expect.objectContaining({ ...{ limit: 50, cursor: "200" }, workspace: expect.anything() }),
      expect.anything(),
      expect.anything(),
    );
  });
  it("passes an interview event cursor to the shared correspondence read", async () => {
    const { deps } = fixture();
    await readRecruitingAccountView(deps, actor, {
      view: "interview",
      roleId: "a",
      itemCursor: "200",
      limit: 20,
    });
    expect(reads.getRecruitingCorrespondence).toHaveBeenCalledWith(
      deps.prisma,
      actor,
      expect.anything(),
      "interview",
      undefined,
      undefined,
      expect.objectContaining({ ...{ limit: 200, cursor: "200" }, workspace: expect.anything() }),
      expect.anything(),
      expect.anything(),
    );
    expect(reads.getRecruitingRoleCandidates).not.toHaveBeenCalled();
  });
  it("passes the selected role's feedback cursor to the native feedback list", async () => {
    const { deps } = fixture();
    await readRecruitingAccountView(deps, actor, {
      view: "feedback",
      roleId: "a",
      itemCursor: "feedback-next",
      limit: 20,
    });
    expect(roles.listRecruitingFeedback).toHaveBeenCalledExactlyOnceWith(deps.prisma, actor, {
      roleId: "a",
      limit: 50,
      before: "feedback-next",
    });
  });
  it("skips one role whose conversation now holds another role instead of failing every role", async () => {
    const { deps } = fixture();
    const workspace = vi.mocked(roles.getRecruitingWorkspace).getMockImplementation()!;
    vi.mocked(roles.getRecruitingWorkspace).mockImplementation(async (prisma, owner, input) =>
      input.threadId === "thread-b"
        ? workspace(prisma, owner, { threadId: "thread-c" })
        : workspace(prisma, owner, input),
    );
    const result = await readRecruitingAccountView(deps, actor, { view: "shortlist", limit: 20 });
    expect(result.items.map((item) => item.roleId)).toEqual(["c", "a"]);
    await expect(
      readRecruitingAccountView(deps, actor, { view: "shortlist", roleId: "b", limit: 20 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("still skips a moved conversation when its workspace read, started alongside, also fails", async () => {
    const { deps } = fixture();
    vi.mocked(accounts.createRepos).mockReturnValue({
      getBot: async (_actor: Actor, id: string) => ({
        id,
        thread: { id: id === "bot-b" ? "thread-moved" : `thread-${id.slice(4)}` },
      }),
    } as never);
    const workspace = vi.mocked(roles.getRecruitingWorkspace).getMockImplementation()!;
    vi.mocked(roles.getRecruitingWorkspace).mockImplementation(async (prisma, owner, input) => {
      if (input.threadId === "thread-b") throw new Error("isolation");
      return workspace(prisma, owner, input);
    });
    const result = await readRecruitingAccountView(deps, actor, { view: "shortlist", limit: 20 });
    expect(result.items.map((item) => item.roleId)).toEqual(["c", "a"]);
  });
  it("skips one role whose agent was removed instead of failing every role", async () => {
    const { deps } = fixture();
    vi.mocked(accounts.createRepos).mockReturnValue({
      getBot: async (_actor: Actor, id: string) => {
        if (id === "bot-b") throw new IsolationError();
        return { id, thread: { id: `thread-${id.slice(4)}` } };
      },
    } as never);
    const result = await readRecruitingAccountView(deps, actor, { view: "shortlist", limit: 20 });
    expect(result.items.map((item) => item.roleId)).toEqual(["c", "a"]);
    await expect(
      readRecruitingAccountView(deps, actor, { view: "shortlist", roleId: "b", limit: 20 }),
    ).rejects.toThrow("Resource not found");
  });
  it("filters shortlist dates before paging instead of hiding rows after the page", async () => {
    const { deps } = fixture();
    await readRecruitingAccountView(deps, actor, {
      view: "shortlist",
      roleId: "a",
      limit: 20,
      since: "2026-10-01T00:00:00Z",
    });
    expect(reads.getRecruitingRoleCandidates).toHaveBeenCalledWith(
      expect.anything(),
      actor,
      expect.anything(),
      expect.objectContaining({ shortlistedSince: "2026-10-01T00:00:00Z" }),
      expect.objectContaining({ summary: true }),
    );
  });
  it("includes roleless reminders in global Tasks without leaking them into a filtered role", async () => {
    const { deps } = fixture();
    vi.mocked(roles.listRecruitingReminders).mockImplementation(async (_prisma, _actor, input) => ({
      items: input.roleId
        ? []
        : [
            {
              id: "task",
              roleId: null,
              candidateKey: null,
              title: "Follow up",
              note: null,
              dueAt: "2026-01-01T00:00:00Z",
              status: "open",
              completedAt: null,
              createdBy: "user",
              createdAt: "2026-01-01T00:00:00Z",
              noReply: null,
              outcome: null,
            },
          ],
      overdueCount: 0,
    }));
    const global = await readRecruitingAccountView(deps, actor, { view: "tasks", limit: 20 });
    expect(global.unassignedReminders?.items).toHaveLength(1);
    const filtered = await readRecruitingAccountView(deps, actor, {
      view: "tasks",
      roleId: "a",
      limit: 20,
    });
    expect(filtered.unassignedReminders).toBeUndefined();
  });
  it.each([false, true])(
    "merges every saved product campaign source with CRM campaigns when bound=%s",
    async (bound) => {
      const { deps, prisma } = fixture();
      if (bound) {
        const workspace = await roles.getRecruitingWorkspace(prisma, actor, {
          threadId: "thread-a",
        });
        vi.mocked(roles.getRecruitingWorkspace).mockResolvedValue({
          ...workspace,
          crmTarget: {
            bindingEffectId: null,
            target: {
              mcpServerId: "crm",
              serverRevision: 1,
              organizationId: "00000000-0000-4000-8000-000000000001",
              crmRoleId: "00000000-0000-4000-8000-000000000002",
              crmClientId: "00000000-0000-4000-8000-000000000003",
              clientLabel: "Client",
              roleLabel: "Role a",
            },
          },
        } as never);
        Object.assign(deps, { firstPartyMcpUrl: "https://crm.example.test/mcp" });
      }
      vi.mocked(prisma.recruitingRoleCampaign.findMany).mockResolvedValue([
        { mcpServerId: "one", campaignId: "one" },
        { mcpServerId: "two", campaignId: "two" },
      ] as never);
      vi.mocked(reads.getRecruitingRoleCampaign).mockImplementation(
        async (_deps, _actor, _target, selection) => ({
          status: "ready",
          serverId: selection?.serverId ?? (bound ? "crm-mail" : "one"),
          campaign: {
            id: selection?.serverId ?? (bound ? "crm-mail" : "one"),
            name: "Outreach",
            eaccount: null,
            status: 1,
            stopOnReply: true,
          },
          leads: [],
          stats: { sent: 3, opened: 2, replied: 1 },
        }),
      );
      const output = await readRecruitingAccountView(deps, actor, {
        view: "sequence",
        roleId: "a",
        limit: 20,
      });
      expect(output.items[0]?.campaigns?.map((campaign) => campaign.serverId)).toEqual(
        bound ? ["crm-mail", "one", "two"] : ["one", "two"],
      );
      expect(reads.getRecruitingRoleCampaign).toHaveBeenCalledWith(
        expect.anything(),
        actor,
        expect.anything(),
        { serverId: "two", campaignId: "two" },
      );
    },
  );
  it("fences a revoked account before returning data", async () => {
    const { deps } = fixture();
    const stillAuthorized = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      readRecruitingAccountView({ ...deps, stillAuthorized }, actor, { view: "roles", limit: 20 }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});
