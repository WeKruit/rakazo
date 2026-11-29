import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { handoffToGroupBot, isQuietStageReport, NO_ROLE_HANDOFF } from "./group-handoff.js";

const run = {
  id: "run-a",
  spaceId: "workspace-1",
  threadId: "thread-1",
  botId: "bot-a",
  userId: "user-1",
};

function harness(
  sourceBlocks: unknown,
  existing?: { sourceRuns: { id: string; botId: string }[] },
  crew?: { spawnKeys: Record<string, string>; activeRecruitingRoleId: string | null },
  waitingCardMessages: { blocks: unknown }[] = [],
) {
  const runCreate = vi.fn(async () => ({ id: "run-b" }));
  const messageCreate = vi.fn(async () => ({ id: "message-1" }));
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "group-1", seq: 1, threadId: "thread-1", botId: "bot-2" }]),
    conversationSession: { createMany: vi.fn(async () => ({ count: 1 })) },
    chatGroup: {
      findFirst: vi.fn(async () => ({
        id: "group-1",
        members: ["bot-a", "bot-b", "bot-c", "bot-d"].map((id) => ({
          bot: { id, name: id.toUpperCase(), spawnKey: crew?.spawnKeys[id] ?? null },
        })),
      })),
      update: vi.fn(async () => ({ id: "group-1" })),
    },
    run: {
      findFirst: vi.fn(async () => ({
        id: run.id,
        sourceMessage: { blocks: sourceBlocks },
      })),
      findUnique: vi.fn(async () => ({ status: "running" })),
      findMany: vi.fn(async () => [{ id: "run-waiting" }]),
      create: runCreate,
    },
    chatGroupMember: { findFirst: vi.fn(async () => ({ botId: "bot-a" })) },
    message: {
      findFirst: vi.fn(async (query?: { where?: { blocks?: unknown } }) =>
        query?.where?.blocks ? null : { blocks: sourceBlocks },
      ),
      findUnique: vi.fn(async () => existing ?? null),
      findMany: vi.fn(async () => waitingCardMessages),
      create: messageCreate,
    },
    thread: {
      findUnique: vi.fn(async () => ({
        activeRecruitingRoleId: crew ? crew.activeRecruitingRoleId : null,
      })),
      update: vi.fn(async (args: { select: { nextMessageSeq?: boolean } }) =>
        args.select.nextMessageSeq ? { nextMessageSeq: 2 } : { nextEventSeq: 2 },
      ),
    },
    task: { create: vi.fn(async () => ({ id: "task-b" })) },
    // No open job here: each hand-off starts one (the job tree is tested on PostgreSQL).
    childJob: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
    },
    event: {
      findFirst: vi.fn(async () => ({ seq: 1 })),
      create: vi.fn(async () => ({ seq: 1 })),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)),
  } as unknown as PrismaClient;
  return {
    deps: {
      prisma,
      events: { notify: vi.fn(async () => undefined), wakeSessions: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined) },
    },
    messageCreate,
    runCreate,
    eventCreate: tx.event.create,
    taskCreate: tx.task.create,
    tx,
  };
}

describe("approval state on a handoff", () => {
  const bookingCard = {
    kind: "ask",
    text: "Confirm interview booking → Adam Test\nTime: Tue 10:00",
    approvalEffectId: "11111111-1111-4111-8111-111111111111",
    status: "pending",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ],
  };

  it("leaves the brief as written when no approval card waits", async () => {
    const { deps, messageCreate } = harness(
      [{ kind: "text", text: "user request" }],
      undefined,
      undefined,
      [{ blocks: [{ kind: "ask", text: "Which city?", status: "pending" }] }],
    );

    await handoffToGroupBot(deps as never, run, "group-1", {
      agent: "bot-b",
      message: "Do the distinct next stage",
      deliveryKey: "call-1",
    });

    expect(messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          blocks: [expect.objectContaining({ text: "Do the distinct next stage" })],
        }),
      }),
    );
  });
});

describe("handoff target", () => {
  it("takes a member by id or by name, in any case", async () => {
    const byId = harness([{ kind: "text", text: "find them" }]);
    await expect(
      handoffToGroupBot(byId.deps as never, run, "group-1", {
        agent: "bot-b",
        message: "Find",
        deliveryKey: "call-1",
      }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-b" });
    const named = harness([{ kind: "text", text: "find them" }]);
    await expect(
      handoffToGroupBot(named.deps as never, run, "group-1", {
        agent: "BOT-C",
        message: "Find",
        deliveryKey: "call-1",
      }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-c" });
  });

  it("refuses a target outside the group", async () => {
    const { deps, messageCreate } = harness([{ kind: "text", text: "find them" }]);
    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        agent: "bot-x",
        message: "Find",
        deliveryKey: "call-1",
      }),
    ).resolves.toEqual({ error: "No member of this conversation has that name." });
    expect(messageCreate).not.toHaveBeenCalled();
  });
});

describe("coordinator search handoff", () => {
  const spawnKeys = { "bot-a": "recruiting:user-1:main", "bot-b": "recruiting:user-1:sourcer" };

  it("sends the brief back to the coordinator when the conversation has no role", async () => {
    const { deps, runCreate } = harness([{ kind: "text", text: "find them all" }], undefined, {
      spawnKeys,
      activeRecruitingRoleId: null,
    });
    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        agent: "bot-b",
        message: "Find all",
        deliveryKey: "call-1",
      }),
    ).resolves.toEqual({ error: NO_ROLE_HANDOFF });
    expect(runCreate).not.toHaveBeenCalled();
  });

  it("hands the search over once the role is saved", async () => {
    const { deps } = harness([{ kind: "text", text: "find them all" }], undefined, {
      spawnKeys,
      activeRecruitingRoleId: "role-1",
    });
    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        agent: "bot-b",
        message: "Find all",
        deliveryKey: "call-1",
      }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-b" });
  });

  it("leaves other teammates' handoffs alone", async () => {
    const { deps } = harness([{ kind: "text", text: "draft it" }], undefined, {
      spawnKeys: { "bot-a": "recruiting:user-1:main", "bot-b": "recruiting:user-1:outreach" },
      activeRecruitingRoleId: null,
    });
    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        agent: "bot-b",
        message: "Draft",
        deliveryKey: "call-1",
      }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-b" });
  });
});

describe("group handoff report back", () => {
  it("records reportBack on the brief so the child's end returns to the sender", async () => {
    const { deps, messageCreate } = harness([{ kind: "text", text: "user request" }]);
    const result = await handoffToGroupBot(deps as never, run, "group-1", {
      agent: "bot-b",
      message: "Goal: find ten people. Done when: ten saved profiles.",
      deliveryKey: "call-1",
    });
    expect(result).toEqual({
      ok: true,
      botId: "bot-b",
      given: "BOT-B",
      jobId: expect.any(String),
    });
    expect(messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clientNonce: "child-job-request:call-1:bot-b",
          blocks: [expect.objectContaining({ reportBack: true })],
        }),
      }),
    );
  });

  it("lets the sender hand a correction back after a report", async () => {
    const { deps } = harness([
      {
        kind: "handoff",
        fromBotId: "bot-b",
        toBotId: "bot-a",
        text: "Ten saved.",
        hop: 2,
        report: "completed",
      },
    ]);
    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        agent: "bot-b",
        message: "Two of the ten are outside the area; replace them.",
        deliveryKey: "call-1",
      }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-b" });
  });

  it("lets only reading a finished stage end silently", () => {
    const done = [
      { kind: "handoff", fromBotId: "bot-b", toBotId: "bot-a", text: "x", report: "completed" },
    ];
    expect(isQuietStageReport("follow_up", done as never, "bot-a")).toBe(true);
    expect(isQuietStageReport("follow_up", done as never, "bot-b")).toBe(false);
    expect(
      isQuietStageReport("follow_up", [{ ...done[0], report: "failed" }] as never, "bot-a"),
    ).toBe(false);
    expect(isQuietStageReport("user", done as never, "bot-a")).toBe(false);
  });
});
