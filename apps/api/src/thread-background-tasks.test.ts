import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  DELEGATED_FROM_ANOTHER_CONVERSATION,
  IsolationError,
  threadStopRunWhere,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { ThreadTarget } from "./thread-target.js";
import { cancelThreadBackgroundTask, listThreadBackgroundTasks } from "./thread-target.js";

const actor = { spaceId: "space", userId: "owner" } as Actor;
const target = { kind: "bot", botId: "bot", threadId: "thread" } as ThreadTarget;
const scope = { spaceId: "space", userId: "owner", threadId: "thread" };

describe("stop scopes", () => {
  it("keeps background tools, automation and handed-off stages out of Stop, not work handed over from another conversation", () => {
    expect(threadStopRunWhere("thread")).toMatchObject({
      threadId: "thread",
      OR: [
        {
          trigger: {
            notIn: expect.arrayContaining([
              "tool_background",
              "recruiting_research",
              "recruiting_grade",
              "routine",
            ]),
          },
          NOT: { sourceMessage: { is: { blocks: { array_contains: [{ kind: "handoff" }] } } } },
        },
        { trigger: "bot_message", sourceMessage: { is: DELEGATED_FROM_ANOTHER_CONVERSATION } },
      ],
    });
    expect(threadStopRunWhere("thread", undefined, "all")).not.toHaveProperty("trigger");
    expect(threadStopRunWhere("thread", "stage")).toMatchObject({
      threadId: "thread",
      id: "stage",
    });
    expect(threadStopRunWhere("thread", "stage")).not.toHaveProperty("NOT");
  });
});

function fixture(owned = true) {
  const cloud = {
    findMany: vi.fn(async () => [{ id: "cloud", cancelRequested: true }]),
    findFirst: vi.fn(async () => (owned ? { id: "cloud" } : null)),
    updateMany: vi.fn(async () => ({ count: 1 })),
  };
  const tx = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn().mockResolvedValue(0),
    cloudAgent: cloud,
    externalEffect: {
      findMany: vi.fn(async () => [{ id: "search-effect" }]),
      findFirst: vi.fn(async () =>
        owned ? { id: "search-effect", idempotencyKey: "work_estimate:agent_run_example" } : null,
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    run: {
      findMany: vi.fn(async () => [{ id: "research-wake" }]),
      findFirst: vi.fn(async () => (owned ? { id: "native-background" } : null)),
    },
  };
  const prisma = {
    ...tx,
    run: { findMany: vi.fn(async () => [{ id: "native-background" }]) },
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  return { prisma: prisma as unknown as PrismaClient, cloud, tx };
}

it("lists the panel from the conversation's one work read, scoped to the thread's owner", async () => {
  const f = fixture();
  const startedAt = new Date("2026-10-31T04:00:00.000Z");
  const owner = { id: "thread", spaceId: "space", userId: "owner" };
  const run = (id: string, trigger: string, userId = "owner") => ({
    id,
    threadId: "thread",
    botId: "bot",
    spaceId: "space",
    userId,
    status: "running",
    trigger,
    createdAt: startedAt,
    startedAt,
    bot: { name: "Agent" },
    sourceMessage: null,
  });
  f.tx.$queryRaw
    .mockResolvedValueOnce([owner])
    .mockResolvedValueOnce([
      {
        id: "cloud",
        threadId: "thread",
        kind: "cloud_agent",
        status: "cancelling",
        startedAt,
        estimateMs: null,
      },
      {
        id: "search-effect",
        threadId: "thread",
        kind: "agent_run",
        status: "running",
        startedAt,
        estimateMs: 600_000,
      },
    ])
    .mockResolvedValueOnce([]);
  (f.tx.run as unknown as { findMany: ReturnType<typeof vi.fn> }).findMany = vi.fn(async () => [
    run("native-background", "tool_background"),
    run("person-turn", "user"),
    run("foreign", "tool_background", "intruder"),
  ]);
  expect(await listThreadBackgroundTasks(f.tx as unknown as PrismaClient, target)).toEqual([
    {
      id: "search-effect",
      kind: "agent_run",
      status: "running",
      startedAt: startedAt.toISOString(),
      estimateMs: 600_000,
    },
    {
      id: "cloud",
      kind: "cloud_agent",
      status: "cancelling",
      startedAt: startedAt.toISOString(),
      estimateMs: null,
    },
    {
      id: "native-background",
      kind: "run",
      status: "running",
      startedAt: startedAt.toISOString(),
      estimateMs: null,
    },
  ]);
  const sql = f.tx.$queryRaw.mock.calls
    .map(([parts]) => (parts as TemplateStringsArray).join("?"))
    .join("\n");
  expect(sql).toContain('c."spaceId" = o."spaceId" AND c."userId" = o."userId"');
  expect(sql).toContain('r."spaceId" = o."spaceId" AND r."userId" = o."userId"');
  expect(sql).toContain("starts_with(e.\"idempotencyKey\", 'work_estimate:agent_run_')");
});

it("requests cloud cancellation through its existing outbox without claiming it finished", async () => {
  const f = fixture();
  await cancelThreadBackgroundTask(f.prisma, actor, target, { id: "cloud", kind: "cloud_agent" });
  expect(f.cloud.updateMany).toHaveBeenCalledExactlyOnceWith({
    where: { id: "cloud", ...scope, status: "running" },
    data: { cancelRequested: true, version: { increment: 1 }, nextPollAt: expect.any(Date) },
  });
});

it("stops following one search and returns its active native wakes for cancellation", async () => {
  const f = fixture();
  // This legacy countdown predates a request-bound provider receipt.
  f.tx.$queryRaw.mockResolvedValue([]);
  expect(
    await cancelThreadBackgroundTask(f.prisma, actor, target, {
      id: "search-effect",
      kind: "agent_run",
    }),
  ).toEqual(["research-wake"]);
  expect(f.tx.externalEffect.updateMany).toHaveBeenCalledExactlyOnceWith({
    where: {
      id: "search-effect",
      kind: "work_estimate",
      status: "running",
      idempotencyKey: { startsWith: "work_estimate:agent_run_" },
      spaceId: "space",
      run: scope,
    },
    data: { status: "cancelled" },
  });
  expect(f.tx.run.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        ...scope,
        clientNonce: { startsWith: "recruiting-agent-run-wait:agent_run_example:" },
      }),
    }),
  );
});

it("only selects owned native automation or handed-off tasks for cancellation", async () => {
  const f = fixture();
  expect(
    await cancelThreadBackgroundTask(f.prisma, actor, target, {
      id: "native-background",
      kind: "run",
    }),
  ).toEqual(["native-background"]);
  expect(f.tx.run.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        ...scope,
        id: "native-background",
        OR: [
          {
            trigger: {
              in: expect.arrayContaining([
                "tool_background",
                "recruiting_grade",
                "routine",
                "webhook",
              ]),
            },
          },
          { sourceMessage: { is: { blocks: { array_contains: [{ kind: "handoff" }] } } } },
        ],
      }),
    }),
  );
});

it.each(["cloud_agent", "agent_run", "run"] as const)(
  "rejects another account's %s task before mutation",
  async (kind) => {
    const f = fixture(false);
    await expect(
      cancelThreadBackgroundTask(f.prisma, actor, target, { id: "foreign", kind }),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(f.cloud.updateMany).not.toHaveBeenCalled();
    expect(f.tx.externalEffect.updateMany).not.toHaveBeenCalled();
  },
);
