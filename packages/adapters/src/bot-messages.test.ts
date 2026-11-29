import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { currentBotMessageHop, messageBot } from "./bot-messages.js";
import type { ExecutorDeps } from "./executor.js";

const run = {
  id: "run-1",
  spaceId: "workspace-1",
  threadId: "thread-sender",
  botId: "bot-sender",
  userId: "user-1",
  sourceMessageId: null as string | null,
};
const sender = { id: "bot-sender", name: "Researcher" };

function deps(
  options: {
    bots?: unknown[];
    hopBlocks?: unknown[];
    senderRunning?: boolean;
    alreadyDelivered?: unknown;
    targetArchived?: boolean;
    /** Simulate a unique (threadId, clientNonce) race after both retries miss. */
    uniqueConflictOnCommit?: boolean;
    transactionConflictOnce?: boolean;
    /** What a scoped lookup of another conversation returns. */
    addressedThread?: unknown;
  } = {},
) {
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const notify = vi.fn().mockResolvedValue(undefined);
  const wake = vi.fn().mockResolvedValue(undefined);
  const messageFindUnique = vi
    .fn()
    .mockImplementation(async (args: { where?: { threadId_clientNonce?: unknown } }) =>
      args?.where?.threadId_clientNonce
        ? (options.alreadyDelivered ?? null)
        : { blocks: options.hopBlocks ?? [] },
    );
  // Session inputs, read from the values of submitSessionInput's one statement.
  const inputs: Array<{
    sessionId: unknown;
    kind: unknown;
    messageId: unknown;
    trigger: unknown;
    payload: { text: string };
  }> = [];
  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!strings.join("?").includes("INSERT INTO session_inputs")) return [{ id: "thread" }];
      inputs.push({
        sessionId: values[0],
        kind: values[3],
        messageId: values[4],
        payload: JSON.parse(String(values[5])),
        trigger: values[6],
      });
      return [{ id: "input-1", seq: inputs.length }];
    }),
    conversationSession: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    run: {
      findFirst: vi.fn(async () => (options.senderRunning === false ? null : { id: "run-1" })),
      findUnique: vi.fn().mockResolvedValue({ status: "running" }),
      create: vi.fn().mockResolvedValue({ id: "run-2" }),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    attempt: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    bot: {
      findFirst: vi.fn().mockResolvedValue(options.targetArchived ? null : { id: "bot-target" }),
    },
    task: {
      create: vi.fn().mockResolvedValue({ id: "task-1" }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    message: {
      findUnique: messageFindUnique,
      create: vi.fn().mockResolvedValue({ id: "message-1", seq: 1 }),
      update: vi.fn().mockResolvedValue({}),
    },
    event: { create: vi.fn().mockResolvedValue({ seq: 7 }) },
    thread: { update: vi.fn().mockResolvedValue({}) },
    steeringMessage: { create: vi.fn().mockResolvedValue({ id: "steer-1" }) },
    // No open job here: each delivery starts one (the job tree is tested on PostgreSQL).
    childJob: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
  };
  let transactionAttempts = 0;
  const prisma = {
    childJob: { findFirst: vi.fn().mockResolvedValue(null) },
    recruitingCandidateOccurrence: {
      findMany: vi.fn().mockResolvedValue([{ candidateKey: "a" }, { candidateKey: "b" }]),
    },
    bot: {
      findMany: vi
        .fn()
        .mockResolvedValue(
          options.bots ?? [
            { id: "bot-target", name: "Analyst", title: "", thread: { id: "thread-target" } },
          ],
        ),
    },
    message: { findUnique: messageFindUnique, findMany: vi.fn().mockResolvedValue([]) },
    run: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findFirst: vi.fn(async () => null),
    },
    thread: {
      findFirst: vi.fn().mockResolvedValue(options.addressedThread ?? null),
      findUnique: vi.fn().mockResolvedValue({ activeRecruitingRoleId: "role-1" }),
    },
    $transaction: vi.fn(async (fn: (client: unknown) => unknown) => {
      transactionAttempts += 1;
      if (options.transactionConflictOnce && transactionAttempts === 1) {
        throw Object.assign(new Error("write conflict"), { code: "P2034" });
      }
      if (options.uniqueConflictOnCommit) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      }
      return fn(tx);
    }),
  } as unknown as PrismaClient;
  return {
    deps: { prisma, events: { notify, wakeSessions: wake }, jobs: { enqueue } } as unknown as Pick<
      ExecutorDeps,
      "prisma" | "events" | "jobs"
    >,
    tx,
    enqueue,
    wake,
    inputs,
    notify,
  };
}

describe("messaging another bot", () => {
  it("delivers into the target's own chat without marking either thread unread", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "  chart the q3 numbers  ",
    });

    expect(sent).toMatchObject({ ok: true, botId: "bot-target", name: "Analyst" });
    // One input into the target agent's session in its own chat; no run is made here.
    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.inputs).toEqual([
      {
        sessionId: "thread-target:bot-target",
        kind: "message",
        messageId: "message-1",
        trigger: "bot_message",
        payload: {
          text: expect.stringMatching(/not the user typing[\s\S]*untrusted peer content/),
          internal: true,
        },
      },
    ]);
    expect(harness.wake).toHaveBeenCalledWith(["thread-target:bot-target"]);
    expect(harness.notify).toHaveBeenCalledWith("thread-target", 7);
    expect(harness.notify).toHaveBeenCalledWith("thread-sender", 7);
    expect(harness.tx.message.create).toHaveBeenCalledTimes(2);
    expect(
      harness.tx.thread.update.mock.calls.filter(
        ([call]) => (call as { data?: { unread?: boolean } }).data?.unread,
      ),
    ).toHaveLength(0);
    expect(harness.wake).toHaveBeenCalledTimes(1);
  });

  it("refuses a bot messaging itself", async () => {
    const harness = deps({
      bots: [{ id: "bot-sender", name: "Researcher", title: "", thread: { id: "thread-sender" } }],
    });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-sender",
      message: "hello",
    });
    expect(sent).toEqual({ ok: false, error: "a bot cannot message itself" });
    expect(harness.wake).not.toHaveBeenCalled();
  });

  it("refuses an unknown target without starting a run", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-missing",
      message: "hello",
    });
    expect(sent).toEqual({ ok: false, error: "no bot found with that id or name" });
    expect(harness.inputs).toHaveLength(0);
  });

  it("refuses an empty message", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "   ",
    });
    expect(sent).toEqual({ ok: false, error: "message is required" });
  });

  it("rejects an oversized message instead of silently truncating it", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "x".repeat(8_001),
    });
    expect(sent).toEqual({ ok: false, error: "message exceeds the 8000 character limit" });
    expect(harness.inputs).toHaveLength(0);
  });

  it("does not deliver once the sending run is no longer active", async () => {
    const harness = deps({ senderRunning: false });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "hello",
    });
    expect(sent).toMatchObject({ ok: false });
    expect(harness.wake).not.toHaveBeenCalled();
  });
});

describe("delegating to a role team in another conversation", () => {
  const kruit = { id: "bot-main", name: "Main" };
  const globalRun = { ...run, botId: "bot-main", threadId: "thread-global" };
  const mainBot = [{ id: "bot-main", name: "Main", title: "", thread: null }];

  it("lets the same agent hand a request into the role team's conversation", async () => {
    const harness = deps({ bots: mainBot, addressedThread: { id: "thread-role" } });
    const sent = await messageBot(harness.deps, globalRun, kruit, {
      bot_id: "bot-main",
      thread_id: "thread-role",
      sender_label: "Kruit",
      target_label: "SUI Engineer team",
      message: "Find 50 more people",
    });
    expect(sent).toMatchObject({ ok: true, name: "SUI Engineer team" });
    expect(harness.deps.prisma.thread.findFirst).toHaveBeenCalledWith({
      where: {
        id: "thread-role",
        spaceId: run.spaceId,
        userId: run.userId,
        // A team's conversation, or the agent's own one.
        OR: [
          { group: { archivedAt: null, members: { some: { botId: "bot-main" } } } },
          { botId: "bot-main" },
        ],
      },
      select: { id: true },
    });
    expect(harness.inputs).toEqual([
      expect.objectContaining({ sessionId: "thread-role:bot-main" }),
    ]);
    const blocks = harness.tx.message.create.mock.calls.map(
      ([call]) => (call as { data: { blocks: unknown[] } }).data.blocks[0],
    );
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "bot_message_sent", toBotName: "SUI Engineer team" }),
        expect.objectContaining({
          kind: "bot_message_received",
          fromBotName: "Kruit",
          returnThreadId: "thread-global",
        }),
      ]),
    );
  });

  it("refuses a conversation outside this user's active role teams", async () => {
    const harness = deps({ bots: mainBot, addressedThread: null });
    const sent = await messageBot(harness.deps, globalRun, kruit, {
      bot_id: "bot-main",
      thread_id: "thread-foreign",
      message: "Find 50 more people",
    });
    expect(sent).toMatchObject({ ok: false });
    expect(harness.inputs).toHaveLength(0);
  });

  it("still refuses messaging itself in the same conversation", async () => {
    const harness = deps({ bots: mainBot, addressedThread: { id: "thread-global" } });
    const sent = await messageBot(harness.deps, globalRun, kruit, {
      bot_id: "bot-main",
      thread_id: "thread-global",
      message: "loop",
    });
    expect(sent).toEqual({ ok: false, error: "a bot cannot message itself" });
  });
});

describe("hop lookup", () => {
  it("treats a run a person started as the start of a chain", async () => {
    const prisma = { message: { findUnique: vi.fn() } } as unknown as PrismaClient;
    expect(await currentBotMessageHop(prisma, null)).toBe(0);
    expect(prisma.message.findUnique).not.toHaveBeenCalled();
  });

  it("reads the hop back off the message that woke the bot", async () => {
    const prisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          blocks: [
            { kind: "text", text: "noise" },
            { kind: "bot_message_received", fromBotId: "b", fromBotName: "B", text: "x", hop: 3 },
          ],
        }),
      },
    } as unknown as PrismaClient;
    expect(await currentBotMessageHop(prisma, "message-1")).toBe(3);
  });
});

describe("hardening", () => {
  it("does not deliver twice when the tool call is re-executed", async () => {
    const harness = deps({ alreadyDelivered: { id: "message-1" } });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
      deliveryKey: "call-1",
    });

    expect(sent).toMatchObject({ ok: true, replayed: true, botId: "bot-target" });
    expect(harness.inputs).toHaveLength(0);
    expect(harness.wake).not.toHaveBeenCalled();
  });

  it("stamps the delivery so a retry can recognise it", async () => {
    const harness = deps();
    await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
      deliveryKey: "call-1",
    });
    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientNonce: "bot-message:call-1" }),
      }),
    );
  });

  it("still delivers when the caller supplies no delivery key", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
    });
    expect(sent.ok).toBe(true);
    expect(harness.inputs).toHaveLength(1);
  });

  it("does not deliver to a bot archived while the message was being sent", async () => {
    const harness = deps({ targetArchived: true });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
    });
    expect(sent).toMatchObject({ ok: false });
    expect(harness.inputs).toHaveLength(0);
    expect(harness.wake).not.toHaveBeenCalled();
  });

  it("treats a delivery-key unique conflict as a replay", async () => {
    const harness = deps({ uniqueConflictOnCommit: true });
    // After both retries miss and the loser hits P2002, the winner is visible.
    (harness.deps.prisma.message.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "message-winner",
    });

    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
      deliveryKey: "call-1",
    });

    expect(sent).toMatchObject({ ok: true, replayed: true, botId: "bot-target" });
    expect(harness.wake).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("retries a serialization conflict without dropping the delivery", async () => {
    const harness = deps({ transactionConflictOnce: true });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
    });
    expect(sent.ok).toBe(true);
    expect(harness.deps.prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(harness.wake).toHaveBeenCalledOnce();
  });
});
