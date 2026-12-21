import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  contactLookupCountdownNote,
  currentWorkEstimate,
  ownSearchRunning,
  withWorkNote,
  workEstimateAfterAgentRun,
} from "./work-estimate.js";

const now = Date.parse("2026-10-30T20:00:00Z");
const run = { id: "run", spaceId: "space", threadId: "thread" };
const mcp = (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

function store(rows: Array<Record<string, unknown>> = [], saved = 0) {
  const create = vi.fn(async (_args: { data: Record<string, unknown> }) => ({
    createdAt: new Date(now),
  }));
  const updateMany = vi.fn(async (_args: unknown) => ({ count: 1 }));
  const prisma = {
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(prisma),
    $queryRaw: vi.fn(),
    message: { findFirst: vi.fn(async () => null) },
    externalEffect: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => rows[0] ?? null),
      findMany: vi.fn(async () => rows),
      create,
      updateMany,
    },
    thread: { findUnique: vi.fn(async () => ({ activeRecruitingRoleId: "role" })) },
    recruitingCandidate: { count: vi.fn(async () => saved) },
  };
  return { prisma: prisma as unknown as PrismaClient, create, updateMany };
}

describe("countdowns for big work", () => {
  it("starts a countdown for a big search still running and says so once", async () => {
    const test = store();
    const note = await workEstimateAfterAgentRun(
      test.prisma,
      run,
      mcp({ id: "agent_run_1", status: "running" }),
    );
    expect(note).toContain("about 2 minutes");
    expect(note).toContain("The recruiter sees a countdown.");
    expect(test.create.mock.calls[0]?.[0].data).toMatchObject({
      kind: "work_estimate",
      idempotencyKey: "work_estimate:agent_run_1",
      request: { kind: "search", people: 100, estimateMs: 2 * 60_000 },
    });
  });

  it("shows the actual number in the native dispatch rather than the default batch size", async () => {
    const test = store();
    const receipt = {
      ...mcp({ id: "agent_run_small", status: "running" }),
      recruitingSearchBinding: {
        roleId: "role",
        requestId: "request",
        requirementsRevision: 1,
        creationKey: "create",
        runId: "agent_run_small",
        createdAt: new Date(now).toISOString(),
        maxPeople: 10,
        candidateKeys: [],
        hardCriteria: [],
      },
    };
    await workEstimateAfterAgentRun(test.prisma, run, receipt);
    expect(test.create.mock.calls[0]?.[0].data).toMatchObject({
      request: { people: 10, estimateMs: null },
    });
  });

  it("counts a re-check of named people as those people, not the default batch", async () => {
    const test = store();
    await workEstimateAfterAgentRun(test.prisma, run, {
      ...mcp({ id: "agent_run_recheck", status: "running" }),
      recruitingSearchBinding: {
        roleId: "role",
        requestId: "request",
        requirementsRevision: 1,
        creationKey: "create",
        runId: "agent_run_recheck",
        createdAt: new Date(now).toISOString(),
        candidateKeys: ["linkedin:/in/a", "linkedin:/in/b"],
        hardCriteria: [],
      },
    });
    expect(test.create.mock.calls[0]?.[0].data).toMatchObject({ request: { people: 2 } });
  });

  it("ends a search countdown once Results hold the people asked for", async () => {
    const row = {
      id: "e1",
      idempotencyKey: "work_estimate:agent_run_1",
      request: { kind: "search", people: 100, estimateMs: 5 * 60_000, roleId: "role", saved: 518 },
      result: null,
      createdAt: new Date(now),
      run: { status: "completed" },
    };
    const short = store([row], 600);
    expect(await currentWorkEstimate(short.prisma, run, now)).toMatchObject({ people: 100 });
    const reached = store([row], 630);
    expect(await currentWorkEstimate(reached.prisma, run, now)).toBeNull();
    expect(reached.updateMany).toHaveBeenCalledWith({
      where: { id: "e1", status: "running" },
      data: { status: "done" },
    });
  });

  it("records the role's saved count when a search starts", async () => {
    const test = store([], 518);
    await workEstimateAfterAgentRun(
      test.prisma,
      run,
      mcp({ id: "agent_run_1", status: "running" }),
    );
    expect(test.create.mock.calls[0]?.[0].data).toMatchObject({
      request: { people: 100, roleId: "role", saved: 518 },
    });
  });

  it("gives a continuing wave of the same ask the first wave's id and start", async () => {
    const earlier = {
      id: "e1",
      request: { kind: "search", people: 200, estimateMs: 5 * 60_000, roleId: "role", saved: 0 },
      result: null,
      createdAt: new Date(now - 40_000),
    };
    const test = store([earlier], 10);
    Object.assign(test.prisma, { message: { findFirst: vi.fn(async () => null) } });
    const note = await workEstimateAfterAgentRun(
      test.prisma,
      run,
      mcp({ id: "agent_run_2", status: "running" }),
    );
    expect(note).toBeNull();
    expect(test.create.mock.calls[0]?.[0].data).toMatchObject({
      request: { since: new Date(now - 40_000).toISOString(), firstId: "e1" },
    });
  });

  it("ends the countdown once the run is collected", async () => {
    const test = store();
    await workEstimateAfterAgentRun(
      test.prisma,
      run,
      mcp({ id: "agent_run_1", status: "completed" }),
    );
    expect(test.create).not.toHaveBeenCalled();
    expect(test.updateMany).toHaveBeenCalledWith({
      where: { idempotencyKey: "work_estimate:agent_run_1", spaceId: "space", status: "running" },
      data: { status: "done" },
    });
  });

  it("shows a contact lookup only while its turn runs", async () => {
    const row = (status: string) => ({
      id: "e",
      idempotencyKey: "work_estimate:emails:run",
      request: { threadId: "thread", kind: "emails", people: 400, estimateMs: 20 * 60_000 },
      result: null,
      createdAt: new Date(now - 60_000),
      run: { status },
    });
    expect(
      await currentWorkEstimate(
        store([row("completed")]).prisma,
        { spaceId: "space", threadId: "thread" },
        now,
      ),
    ).toBeNull();
    expect(
      await currentWorkEstimate(
        store([row("running")]).prisma,
        { spaceId: "space", threadId: "thread" },
        now,
      ),
    ).toEqual({
      kind: "emails",
      people: 400,
      estimateMs: 20 * 60_000,
      startedAt: new Date(now - 60_000).toISOString(),
    });
  });

  it("says when a lookup's countdown ran out", async () => {
    const test = store([
      {
        id: "e",
        request: { threadId: "thread", kind: "emails", people: 400, estimateMs: 20 * 60_000 },
        result: null,
        createdAt: new Date(now - 21 * 60_000),
      },
    ]);
    expect(await contactLookupCountdownNote(test.prisma, run, now)).toContain(
      "the lookup is still going",
    );
    expect(withWorkNote({ summary: {} }, "note")).toEqual({ summary: {}, countdown: "note" });
  });
});

describe("resident sessions while searches run", () => {
  it("keeps Kruit for any search of its user and a role for its own (round G 12-09)", async () => {
    const test = store([{ id: "estimate" }]);
    const key = { spaceId: "space", threadId: "kruit", botId: "kruit-bot", userId: "user" };
    expect(await ownSearchRunning(test.prisma, key, now)).toBe(true);
    expect(await ownSearchRunning(test.prisma, key, now, true)).toBe(true);
    const where = (call: number) =>
      (test.prisma.externalEffect.findFirst as unknown as { mock: { calls: [{ where: { run: unknown } }][] } })
        .mock.calls[call]?.[0].where.run;
    expect(where(0)).toEqual({ threadId: "kruit", botId: "kruit-bot" });
    expect(where(1)).toEqual({ userId: "user" });
  });
});
