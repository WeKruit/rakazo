import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { currentBotMessageHop, messageBot, teamProgress } from "./bot-messages.js";
import { returnChildJob } from "./child-jobs.js";
import type { ExecutorDeps } from "./executor.js";
import * as mailReplies from "./mail-reply.js";

// The role team's live turns come from the conversation's one list of live work.
const { conversationWork } = vi.hoisted(() => ({ conversationWork: vi.fn() }));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/db")>()),
  conversationWork,
}));
/** A live turn as the one list reports it. */
function turn(fields: Record<string, unknown>) {
  return {
    status: "running",
    trigger: "bot_message",
    returnThreadId: "thread-global",
    createdAt: new Date(),
    startedAt: null,
    bot: { name: "Lead" },
    ...fields,
  };
}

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
    /** The role team's turn still working on an earlier request from the same conversation. */
    teamWorking?: unknown;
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
      findFirst: vi.fn(async (args: { where: { trigger?: string; OR?: unknown } }) =>
        // The team's earlier turn for this conversation; otherwise the sender's own run.
        args.where.OR
          ? (options.teamWorking ?? null)
          : options.senderRunning === false
            ? null
            : { id: "run-1" },
      ),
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
  };
  conversationWork.mockReset();
  conversationWork.mockResolvedValue({
    turns: options.teamWorking ? [turn(options.teamWorking as Record<string, unknown>)] : [],
  });
  let transactionAttempts = 0;
  const prisma = {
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
      findFirst: vi.fn(async (args?: { where?: { OR?: unknown } }) =>
        args?.where?.OR ? (options.teamWorking ?? null) : null,
      ),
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

  it("stops a chain that has volleyed too many times", async () => {
    const harness = deps({
      hopBlocks: [
        { kind: "bot_message_received", fromBotId: "b", fromBotName: "B", text: "hi", hop: 6 },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "again" },
    );
    expect(sent.ok).toBe(false);
    expect(harness.inputs).toHaveLength(0);
  });

  // Branch play 11-28 (candidate-long-conversation): the recruiter's message, already with the role,
  // was given again at hop 7 and refused as "not delivered", which Kruit told the recruiter.
  it("says a delivery made before was made, even past the hop limit", async () => {
    const harness = deps({
      hopBlocks: [
        { kind: "bot_message_received", fromBotId: "b", fromBotName: "B", text: "hi", hop: 6 },
      ],
      alreadyDelivered: { id: "message-delivered" },
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "again", deliveryKey: "recruiter-words:m1" },
    );
    expect(sent).toMatchObject({ ok: true, replayed: true });
    expect(harness.inputs).toHaveLength(0);
  });

  it("keeps a person-started chain going", async () => {
    const harness = deps({
      hopBlocks: [
        { kind: "bot_message_received", fromBotId: "b", fromBotName: "B", text: "hi", hop: 1 },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "carry on" },
    );
    expect(sent.ok).toBe(true);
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

  it("replaces an earlier request from the same conversation that has not started", async () => {
    // Staging 11-14: each "where's the new round?" queued as its own turn behind the round and
    // they ran one after another, so the recruiter's new instruction waited minutes.
    const harness = deps({ bots: mainBot, addressedThread: { id: "thread-role" } });
    harness.tx.run.findMany.mockResolvedValue([{ id: "run-stale", taskId: "task-stale" }]);
    harness.tx.run.findUnique.mockImplementation(async (args: { where: { id: string } }) => ({
      status: args.where.id === "run-stale" ? "cancelled" : "running",
    }));
    const sent = await messageBot(harness.deps, globalRun, kruit, {
      bot_id: "bot-main",
      thread_id: "thread-role",
      message: "Redo the ones without Kafka",
    });
    expect(sent).toMatchObject({ ok: true });
    expect(harness.tx.run.findMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        threadId: "thread-role",
        botId: "bot-main",
        status: "queued",
        sourceMessage: {
          is: {
            blocks: {
              array_contains: [{ kind: "bot_message_received", returnThreadId: "thread-global" }],
            },
          },
        },
      }),
      select: { id: true, taskId: true },
    });
    expect(harness.tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["run-stale"] } },
        data: expect.objectContaining({ status: "cancelled" }),
      }),
    );
    expect(harness.inputs).toHaveLength(1);
  });

  it("tells Kruit the team is still on its earlier request instead of a fresh start", async () => {
    // Staging 11-14: asked "where are they?" mid-search, Kruit read the role status, saw no new
    // round and told the recruiter three times that the search had not started.
    const harness = deps({
      bots: mainBot,
      addressedThread: { id: "thread-role" },
      teamWorking: {
        id: "run-team",
        botId: "bot-sourcer",
        createdAt: new Date(Date.now() - 5 * 60_000),
        startedAt: new Date(Date.now() - 3 * 60_000),
        bot: { name: "Sourcer" },
      },
    });
    const sent = await messageBot(harness.deps, globalRun, kruit, {
      bot_id: "bot-main",
      thread_id: "thread-role",
      message: "Where are the new people?",
    });
    expect(sent).toMatchObject({ ok: true });
    if (!sent.ok) throw new Error("not sent");
    // Staging 11-15: queued behind the round, the request ran a second paid search after it.
    // A message mid-run steers the teammate's own session instead of queueing a second turn.
    expect(harness.inputs).toEqual([
      expect.objectContaining({
        sessionId: "thread-role:bot-sourcer",
        messageId: "message-1",
        kind: "message",
        trigger: "bot_message",
      }),
    ]);
    expect(harness.wake).toHaveBeenCalledWith(["thread-role:bot-sourcer"]);
    expect(sent.note).toContain("Sourcer has been working on the recruiter's request for 3 min");
    expect(conversationWork).toHaveBeenCalledWith(harness.tx, "thread-role");
  });

  it("steers into the teammate the work was handed to, and never into a queued turn", async () => {
    // With one lane per agent, a request that missed the handed-to teammate would start a second
    // search beside it (reliability plan S3/S4).
    const harness = deps({ bots: mainBot, addressedThread: { id: "thread-role" } });
    conversationWork.mockResolvedValue({
      turns: [
        turn({ id: "run-queued", botId: "bot-other", status: "queued" }),
        turn({ id: "run-other", botId: "bot-other", returnThreadId: "thread-elsewhere" }),
        turn({
          id: "run-handed",
          botId: "bot-sourcer",
          trigger: "follow_up",
          returnThreadId: null,
        }),
      ],
    });
    await messageBot(harness.deps, globalRun, kruit, {
      bot_id: "bot-main",
      thread_id: "thread-role",
      message: "Where are the new people?",
    });
    expect(harness.inputs).toEqual([
      expect.objectContaining({ sessionId: "thread-role:bot-sourcer", kind: "message" }),
    ]);
  });

  it("says nothing about earlier work when the team is idle", async () => {
    const harness = deps({ bots: mainBot, addressedThread: { id: "thread-role" } });
    const sent = await messageBot(harness.deps, globalRun, kruit, {
      bot_id: "bot-main",
      thread_id: "thread-role",
      message: "Find more like the rest",
    });
    if (!sent.ok) throw new Error("not sent");
    expect(sent.note).toMatch(/^Given to /);
  });

  it("never replaces a request inside the same conversation", async () => {
    const harness = deps();
    await messageBot(harness.deps, run, sender, { bot_id: "bot-target", message: "hello" });
    expect(harness.tx.run.findMany).not.toHaveBeenCalled();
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

describe("child job return", () => {
  // Kruit gave a role's team work; the team's run ended. The run's own hook and the reconciler's
  // sweep both reach the one return path, at the same time.
  function childJob() {
    const request = {
      id: "request-1",
      seq: 3,
      createdAt: new Date(),
      blocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-kruit",
          fromBotName: "Kruit",
          text: "Find ten backend engineers.",
          hop: 1,
          intent: "request",
          returnThreadId: "thread-global",
          returnToMessageId: "echo-1",
        },
      ],
    };
    const ended = {
      id: "run-child",
      spaceId: "workspace-1",
      userId: "user-1",
      threadId: "thread-role",
      botId: "bot-main",
      status: "completed",
      error: null,
      bot: { name: "Main" },
    };
    const parentMessages: Array<{ id: string; clientNonce: string; blocks: unknown }> = [];
    const wakeKeys: string[] = [];
    const byNonce = (nonce: string) => parentMessages.find((m) => m.clientNonce === nonce) ?? null;
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (!strings.join("?").includes("INSERT INTO session_inputs")) return [{ id: "thread" }];
        wakeKeys.push(JSON.parse(String(values[5])).wakeKey);
        return [{ id: `input-${wakeKeys.length}`, seq: wakeKeys.length }];
      }),
      conversationSession: { createMany: vi.fn(async () => ({ count: 1 })) },
      sessionInput: {
        findFirst: vi.fn(async (args: { where: { payload: { equals: string } } }) =>
          wakeKeys.includes(args.where.payload.equals) ? { id: "input-earlier" } : null,
        ),
      },
      bot: { findFirst: vi.fn(async () => ({ id: "bot-kruit" })) },
      run: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => ({ status: "running" })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      message: {
        findUnique: vi.fn(
          async (args: { where: { threadId_clientNonce: { clientNonce: string } } }) =>
            byNonce(args.where.threadId_clientNonce.clientNonce),
        ),
        findMany: vi.fn(async () => []),
        create: vi.fn(async (args: { data: { clientNonce: string; blocks: unknown } }) => {
          const row = { id: `return-${parentMessages.length + 1}`, ...args.data };
          parentMessages.push(row);
          return { ...row, seq: 10 + parentMessages.length };
        }),
      },
      thread: {
        update: vi.fn(async () => ({ nextMessageSeq: 11, nextEventSeq: 11 })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      event: { create: vi.fn(async () => ({ seq: 11 })) },
    };
    // Each transaction runs alone, as the conversations' row locks make it.
    let held: Promise<unknown> = Promise.resolve();
    const prisma = {
      run: {
        findUnique: vi.fn(async () => ended),
        findMany: vi.fn(async () => [{ id: "run-child" }]),
        findFirst: vi.fn(async () => ended),
        count: vi.fn(async () => 0),
      },
      sessionInput: { count: vi.fn(async () => 0) },
      thread: {
        findFirst: vi.fn(async () => ({ groupId: "role-group", group: { name: "Backend" } })),
      },
      message: {
        findMany: vi.fn(async () => [request]),
        findFirst: vi.fn(async (args: { where: { clientNonce?: { in: string[] } } }) => {
          const nonces = args.where.clientNonce?.in;
          if (nonces) return nonces.map(byNonce).find(Boolean) ?? null;
          return { blocks: [{ kind: "text", text: "Ten people are saved for the role." }] };
        }),
      },
      $transaction: vi.fn((fn: (client: unknown) => Promise<unknown>) => {
        const result = held.then(() => fn(tx));
        held = result.catch(() => undefined);
        return result;
      }),
    } as unknown as PrismaClient;
    const notify = vi.fn(async () => undefined);
    const wake = vi.fn(async () => undefined);
    return {
      deps: { prisma, events: { notify, wakeSessions: wake }, jobs: { enqueue: vi.fn() } },
      parentMessages,
      wakeKeys,
      wake,
    };
  }

  it("delivers the child's final answer to the parent exactly once", async () => {
    vi.spyOn(mailReplies, "readMailReplyOutcomeReport").mockResolvedValue(undefined);
    const job = childJob();
    const deps = job.deps as unknown as Pick<ExecutorDeps, "prisma" | "events" | "jobs">;

    await Promise.all([returnChildJob(deps, "run-child"), returnChildJob(deps, "run-child")]);
    await returnChildJob(deps, "run-child");

    expect(job.parentMessages).toHaveLength(1);
    expect(job.parentMessages[0]).toMatchObject({
      clientNonce: "child-job:request-1",
      blocks: [
        expect.objectContaining({
          kind: "bot_message_received",
          intent: "result",
          text: expect.stringContaining("Its final answer:\nTen people are saved for the role."),
        }),
      ],
    });
    expect(job.wakeKeys).toEqual(["child-job:request-1"]);
    expect(job.wake).toHaveBeenCalledTimes(1);
  });
});

describe("teamProgress", () => {
  it("says a round recorded while the team works is already shown (staging 2026-11-15)", async () => {
    // Global Kruit said "the new ten aren't finalized yet" a minute after round 2 was recorded.
    const startedAt = new Date(Date.now() - 3 * 60_000);
    conversationWork.mockResolvedValue({
      turns: [
        turn({
          id: "run-team",
          botId: "bot-lead",
          returnThreadId: "global",
          createdAt: startedAt,
          startedAt,
        }),
      ],
    });
    const prisma = {
      thread: { findUnique: vi.fn() },
      recruitingCandidateOccurrence: { findMany: vi.fn(async () => [{ candidateKey: "a" }]) },
      recruitingCalibrationRound: {
        findFirst: vi.fn(async () => ({ round: 2, createdAt: new Date(Date.now() - 60_000) })),
      },
    } as unknown as PrismaClient;
    const progress = await teamProgress(prisma, {
      threadId: "role-thread",
      returnThreadId: "global",
      roleId: "role",
    });
    expect(progress?.note).toContain("Round 2 is recorded");
  });

  it("counts a team turn requeued after a follow-up as still working (staging 2026-11-15)", async () => {
    // A follow-up steered into the team's turn requeued it for 50 s; in between Kruit listed
    // three pages of unchecked people from Results with repeats.
    conversationWork.mockResolvedValue({
      turns: [
        turn({ id: "run-team", botId: "bot-lead", status: "queued", returnThreadId: "global" }),
      ],
    });
    const findFirst = vi.fn(async () => null);
    const prisma = {
      run: { findFirst },
      thread: { findUnique: vi.fn() },
      recruitingCandidateOccurrence: { findMany: vi.fn(async () => []) },
      recruitingCalibrationRound: { findFirst: vi.fn(async () => null) },
    } as unknown as PrismaClient;
    const progress = await teamProgress(prisma, {
      threadId: "role-thread",
      returnThreadId: "global",
      roleId: "r",
    });
    expect(progress?.name).toBe("Lead");
    // The finished-turn fallback is not read: the requeued turn is the team still working.
    expect(findFirst).not.toHaveBeenCalled();
  });
});
