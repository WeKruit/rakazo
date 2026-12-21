import type { SandboxProvider } from "@rakazo/adapter-kit";
import { appContract, AI_DISCLOSURE_VERSION, type Actor, type MessageBlock } from "@rakazo/contracts";
import { callClientNonce } from "@rakazo/core";
import type * as MessageQuoteModule from "@rakazo/core/message-quote";
import type * as DbModule from "@rakazo/db";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ThreadTarget } from "./thread-target.js";
import {
  cancelSupersededQueuedRuns,
  latestReplySuggestion,
  reactToThreadMessage,
  sendThreadMessage,
  stoppedNotice,
  stopThreadRuns,
  threadHead,
  threadSnapshot,
} from "./thread-target.js";

// Projection reads have their own deterministic receipt tests; these suites isolate the thread paths.
vi.mock("./thread-work-timing.js", () => ({ loadBackgroundWorkTiming: vi.fn(async () => []) }));

// The session-input storage has its own tests in @rakazo/db; here each submitted input is recorded.
const sessions = vi.hoisted(() => ({
  inputs: [] as Array<{
    sessionId: string;
    kind: string;
    trigger: string;
    messageId?: string;
    payload: { text: string };
  }>,
  owned: false,
}));
vi.mock("@rakazo/domain/conversations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/conversations")>()),
  submitConversationInput: vi.fn(
      async (
        _tx: unknown,
        key: { threadId: string; botId: string },
        input: Omit<(typeof sessions.inputs)[number], "sessionId">,
      ) => {
        const sessionId = `${key.threadId}:${key.botId}`;
        sessions.inputs.push({ sessionId, ...input });
        return {
          sessionId,
          inputId: `input-${sessions.inputs.length}`,
          seq: sessions.inputs.length,
        };
      },
    ),
}));
beforeEach(() => {
  sessions.inputs.length = 0;
  sessions.owned = false;
});

// Passthrough mock: every hint derives for real except the sentinel that
// exercises the "derivation must never cost the send" path.
vi.mock("@rakazo/core/message-quote", async (importOriginal) => {
  const actual = await importOriginal<typeof MessageQuoteModule>();
  return {
    ...actual,
    deriveMessageQuote: (
      blocks: MessageBlock[],
      hint: string,
      format: "markdown" | "plain-text",
    ) => {
      if (hint === "explode derivation") throw new Error("derivation blew up");
      return actual.deriveMessageQuote(blocks, hint, format);
    },
  };
});

describe("threadHead", () => {
  it("returns the durable cursor without loading a snapshot", async () => {
    const findFirst = vi.fn().mockResolvedValue({ seq: 12 });
    const prisma = { event: { findFirst } } as unknown as PrismaClient;
    const target = { threadId: "thread-1" } as ThreadTarget;

    await expect(threadHead(prisma, target)).resolves.toEqual({
      threadId: "thread-1",
      cursor: 12,
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { threadId: "thread-1" },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
  });
});

describe("reaction messages", () => {
  it("appends repeated reactions as quiet replies and deduplicates retries", async () => {
    const messages = new Map<string, { id: string }>();
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({ id: "parent" }),
        findUnique: vi.fn(
          async ({ where }: { where: { threadId_clientNonce: { clientNonce: string } } }) =>
            messages.get(where.threadId_clientNonce.clientNonce) ?? null,
        ),
        create: vi.fn(async ({ data }: { data: { clientNonce: string } }) => {
          const message = { id: `reaction-${messages.size}`, ...data };
          messages.set(data.clientNonce, message);
          return message;
        }),
        update: vi.fn(),
      },
      messageFeedback: { upsert: vi.fn() },
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: `event-${eventSeq}`,
          createdAt: new Date(),
          ...data,
        })),
      },
      task: { create: vi.fn() },
      run: { create: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "space-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;
    for (const [clientNonce, reaction] of [
      ["first", "❤️"],
      ["second", "👍"],
      ["third", "❤️"],
      ["third", "❤️"],
    ] as const) {
      await reactToThreadMessage({ prisma }, actor, target, {
        messageId: "parent",
        reaction,
        clientNonce,
      });
    }
    expect(tx.message.create).toHaveBeenCalledTimes(3);
    expect(tx.event.create).toHaveBeenCalledTimes(3);
    // Only the 👍 rates the reply; resending its nonce with reasons adds them to that rating.
    expect(tx.messageFeedback.upsert).toHaveBeenCalledTimes(1);
    expect(tx.messageFeedback.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { reactionMessageId: "reaction-1" },
        create: expect.objectContaining({ rating: "up", messageId: "parent", userId: "user-1" }),
      }),
    );
    await reactToThreadMessage({ prisma }, actor, target, {
      messageId: "parent",
      reaction: "👍",
      clientNonce: "second",
      feedback: { reasons: ["unclear"], note: "Too long" },
    });
    expect(tx.messageFeedback.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ update: { reasons: ["unclear"], note: "Too long" } }),
    );
    expect(tx.message.create).toHaveBeenCalledTimes(3);
    expect(tx.message.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        role: "user",
        blocks: [{ kind: "text", text: "❤️" }],
        replyToMessageId: "parent",
        clientNonce: "third",
      }),
    });
    expect(tx.event.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        type: "thread.message.created",
        payload: {
          messageId: "reaction-2",
          role: "user",
          blocks: [{ kind: "text", text: "❤️" }],
          replyToMessageId: "parent",
        },
      }),
    });
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.message.findFirst).toHaveBeenCalledWith({
      where: { id: "parent", threadId: "thread-1" },
      select: { id: true },
    });
    tx.message.findFirst.mockResolvedValueOnce(null);
    await expect(
      reactToThreadMessage({ prisma }, actor, target, {
        messageId: "elsewhere",
        reaction: "❤️",
        clientNonce: "fourth",
      }),
    ).rejects.toThrow();
    expect(tx.message.create).toHaveBeenCalledTimes(3);
  });
});

function isTerminalRunQuery(where: { status?: { in?: string[] } } | undefined) {
  const statuses = where?.status?.in;
  return Array.isArray(statuses) && statuses.includes("failed") && statuses.includes("completed");
}

type TriggerFilter = { not?: string; notIn?: string[] };

function matchesTriggerFilter(trigger: string | undefined, filter: TriggerFilter | undefined) {
  if (!filter) return true;
  if (filter.not !== undefined && trigger === filter.not) return false;
  if (filter.notIn !== undefined && trigger !== undefined && filter.notIn.includes(trigger)) {
    return false;
  }
  return true;
}

function matchesPeerActiveFilter(
  row: { trigger?: string; status?: string },
  where:
    | {
        trigger?: TriggerFilter;
        OR?: Array<{ trigger?: TriggerFilter; status?: { in?: string[] } }>;
      }
    | undefined,
) {
  if (where?.trigger) return matchesTriggerFilter(row.trigger, where.trigger);
  if (!where?.OR) return true;
  return where.OR.some((clause) => {
    if (!matchesTriggerFilter(row.trigger, clause.trigger)) return false;
    if (clause.status?.in) return clause.status.in.includes(row.status ?? "");
    return true;
  });
}

function botRunFindFirst(
  rows: Array<{
    id: string;
    status: string;
    trigger?: string;
    createdAt?: Date;
  }>,
) {
  return vi.fn().mockImplementation(
    async (args: {
      where?: {
        status?: { in?: string[] };
        trigger?: TriggerFilter;
      };
      select?: { id?: boolean };
    }) => {
      const statuses = args.where?.status?.in;
      const matched = rows
        .filter((row) => !statuses || statuses.includes(row.status))
        .filter((row) => matchesTriggerFilter(row.trigger, args.where?.trigger))
        .sort((a, b) => {
          const byCreated = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
          return byCreated !== 0 ? byCreated : b.id.localeCompare(a.id);
        });
      const row = matched[0] ?? null;
      if (!row) return null;
      return args.select?.id ? { id: row.id } : row;
    },
  );
}

function groupRunFindMany(input: { active?: unknown[]; terminals?: unknown[] }) {
  return vi.fn().mockImplementation(
    async (args: {
      where?: {
        status?: { in?: string[] };
        trigger?: { not?: string };
        OR?: Array<{ trigger?: { not?: string }; status?: { in?: string[] } }>;
      };
    }) => {
      const rows = isTerminalRunQuery(args.where) ? (input.terminals ?? []) : (input.active ?? []);
      return rows.filter((row) =>
        matchesPeerActiveFilter(row as { trigger?: string; status?: string }, args.where),
      );
    },
  );
}

function groupPrisma(findManyRuns: ReturnType<typeof groupRunFindMany>) {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
    message: { findMany: vi.fn().mockResolvedValue([]) },
    event: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    run: { findMany: findManyRuns },
  };
  return {
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  } as unknown as PrismaClient;
}

function groupTarget() {
  return {
    kind: "group",
    groupId: "group-1",
    groupName: "Group",
    members: [],
    threadId: "thread-1",
  } as unknown as ThreadTarget;
}

describe("sendThreadMessage", () => {
  it("waits for a still-working teammate when a follow-up arrives after the coordinator finished", async () => {
    let seq = 0;
    const teammate = {
      id: "run-2",
      taskId: "task-2",
      botId: "bot-2",
      trigger: "follow_up",
      status: "running",
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
      thread: {
        findFirst: vi.fn().mockResolvedValue({ id: "thread-1" }),
        update: vi.fn(async () => ({ nextMessageSeq: ++seq, nextEventSeq: seq })),
      },
      chatGroup: {
        findFirst: vi.fn().mockResolvedValue({
          id: "group-1",
          members: [
            { bot: { id: "bot-1", name: "Main", color: null } },
            { bot: { id: "bot-2", name: "Sourcer", color: null } },
          ],
        }),
        update: vi.fn(),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn(async ({ data }) => ({ ...data, id: "message-1", seq: 1 })),
        update: vi.fn(),
      },
      task: { create: vi.fn(async ({ data }) => ({ ...data, id: "task-1" })) },
      run: {
        // The coordinator has nothing running; only the teammate it handed the search to does.
        findMany: vi.fn(async ({ where }: { where: { botId: { in: string[] } } }) =>
          where.botId.in.includes("bot-2") && !where.botId.in.includes("bot-1") ? [teammate] : [],
        ),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn(async ({ data }) => ({ ...data, id: "run-1" })),
      },
      event: { create: vi.fn(async ({ data }) => ({ ...data, seq })) },
    };
    const deps = {
      prisma: {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (fn) => fn(tx)),
      } as unknown as PrismaClient,
      events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
      jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
    };
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Role",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-1", "bot-2"],
    } as unknown as ThreadTarget;
    const actor = { spaceId: "space-1", userId: "user-1" } as Actor;
    await sendThreadMessage(deps, actor, target, {
      text: "When everything is done, tell me the total in one sentence.",
      queueMode: "follow_up",
    });
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(sessions.inputs).toEqual([
      expect.objectContaining({ sessionId: "thread-1:bot-2", kind: "followUp", trigger: "user" }),
    ]);
  });

  it.each([
    { kind: "bot", queueMode: undefined },
    { kind: "group", queueMode: undefined },
    { kind: "bot", queueMode: "follow_up" as const },
    { kind: "group", queueMode: "follow_up" as const },
  ])(
    "preserves selected mail in %s initial messages and active steering while rejecting a changed role",
    async ({ kind, queueMode }) => {
      const reference = {
        threadId: "thread-1",
        roleId: "role-1",
        emailId: "email-1",
        sourceId: "mailbox-1",
        providerMessageId: "provider-message-1",
        savedRead: null,
        sourceName: "Mailbox",
        sender: null,
        subject: "A reply",
        date: null,
        snippet: true,
      };
      let seq = 0;
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
        thread: {
          findFirst: vi.fn().mockResolvedValue({ id: "thread-1" }),
          update: vi.fn(async () => ({ nextMessageSeq: ++seq, nextEventSeq: seq })),
        },
        chatGroup: {
          findFirst: vi.fn().mockResolvedValue({
            id: "group-1",
            members: [
              { bot: { id: "bot-1", name: "Main", color: null } },
              { bot: { id: "bot-2", name: "Sourcer", color: null } },
            ],
          }),
          update: vi.fn(),
        },
        message: {
          findMany: vi.fn().mockResolvedValue([]),
          create: vi.fn(async ({ data }) => ({ ...data, id: "message-1", seq: 1 })),
          update: vi.fn(),
        },
        task: { create: vi.fn(async ({ data }) => ({ ...data, id: "task-1" })) },
        run: {
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
          count: vi.fn().mockResolvedValue(0),
          create: vi.fn(async ({ data }) => ({ ...data, id: "run-1" })),
        },
        event: { create: vi.fn(async ({ data }) => ({ ...data, seq })) },
      };
      const deps = {
        prisma: {
          message: { findUnique: vi.fn().mockResolvedValue(null) },
          $transaction: vi.fn(async (fn) => fn(tx)),
        } as unknown as PrismaClient,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      };
      const target = (
        kind === "bot"
          ? { kind, botId: "bot-1", threadId: "thread-1" }
          : {
              kind,
              groupId: "group-1",
              groupName: "Role",
              threadId: "thread-1",
              members: [],
              memberBotIds: ["bot-1"],
            }
      ) as ThreadTarget;
      const actor = { spaceId: "space-1", userId: "user-1" } as Actor;
      for (const status of [undefined, "queued", "running"] as const) {
        tx.run.findMany.mockResolvedValue(
          status
            ? [{ id: "run-1", taskId: "task-1", botId: "bot-1", trigger: "user", status }]
            : [],
        );
        await sendThreadMessage(deps, actor, target, {
          text: "Read, don't send.",
          correspondenceReference: reference,
          queueMode,
        });
        const blocks = tx.message.create.mock.lastCall![0].data.blocks;
        expect(blocks).toEqual([
          { kind: "text", text: "Read, don't send.", correspondenceReference: reference },
        ]);
        expect(tx.event.create.mock.lastCall![0].data.payload.blocks).toEqual(blocks);
      }
      // Each send, beside a live run or not, is one input carrying the selected mail.
      expect(sessions.inputs).toHaveLength(3);
      for (const input of sessions.inputs) {
        expect(input).toMatchObject({
          sessionId: "thread-1:bot-1",
          kind: queueMode === "follow_up" ? "followUp" : "message",
        });
        expect(input.payload.text).toContain(JSON.stringify(reference));
      }
      expect(tx.thread.findFirst).toHaveBeenLastCalledWith({
        where: {
          id: "thread-1",
          spaceId: actor.spaceId,
          activeRecruitingRoleId: reference.roleId,
          activeRecruitingRole: { userId: actor.userId, spaceId: actor.spaceId },
        },
        select: { id: true },
      });
      tx.thread.findFirst.mockResolvedValue(null);
      const eventCount = tx.event.create.mock.calls.length;
      await expect(
        sendThreadMessage(deps, actor, target, {
          text: "Read, don't send.",
          correspondenceReference: reference,
          queueMode,
        }),
      ).rejects.toThrow("Open the current role");
      expect(tx.event.create).toHaveBeenCalledTimes(eventCount);
      tx.thread.findFirst.mockResolvedValue({ id: "thread-1" });
      await expect(
        sendThreadMessage(deps, actor, target, {
          text: "Read, don't send.",
          correspondenceReference: { ...reference, threadId: "other-thread" },
        }),
      ).rejects.toThrow("Open the current role");
      expect(tx.event.create).toHaveBeenCalledTimes(eventCount);
    },
  );
  it.each([
    { text: "Find candidates for this role.", mentions: undefined, expected: ["bot-a"] },
    { text: "/Daily\nthe notes", mentions: undefined, expected: ["bot-a"] },
    { text: "Read this exact email.", mentions: undefined, expected: ["bot-a"] },
    {
      text: "@Sourcer please review the saved evidence.",
      mentions: ["bot-b"],
      expected: ["bot-b"],
    },
    {
      text: "@Sourcer please review the saved evidence.",
      mentions: undefined,
      expected: ["bot-a"],
    },
    { text: "@everyone compare these candidates.", mentions: undefined, expected: ["bot-a"] },
    {
      text: "Draft a reply to recruiter@Sourcer.example, not a send.",
      mentions: undefined,
      expected: ["bot-a"],
    },
  ] as const)(
    "routes a group message by its chips only while preserving $text",
    async ({ text, mentions, expected }) => {
      const correspondenceReference =
        text === "Read this exact email."
          ? {
              threadId: "thread-1",
              roleId: "role-1",
              emailId: "email-1",
              sourceId: "mailbox-1",
              providerMessageId: "provider-message-1",
              savedRead: null,
              sourceName: "Mailbox",
              sender: null,
              subject: "A reply",
              date: null,
              snippet: true,
            }
          : undefined;
      let sequence = 0;
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
        thread: {
          findFirst: vi.fn().mockResolvedValue({ id: "thread-1" }),
          update: vi.fn(async () => ({ nextMessageSeq: ++sequence, nextEventSeq: sequence })),
        },
        chatGroup: {
          findFirst: vi.fn().mockResolvedValue({
            id: "group-1",
            members: [
              { bot: { id: "bot-a", name: "Main", color: null } },
              { bot: { id: "bot-b", name: "Sourcer", color: null } },
            ],
          }),
          update: vi.fn(),
        },
        message: {
          findMany: vi.fn().mockResolvedValue([]),
          create: vi.fn(
            async ({ data }: { data: { threadId: string; blocks: MessageBlock[] } }) => ({
              ...data,
              id: "message-1",
              seq: 1,
            }),
          ),
          update: vi.fn(),
        },
        run: {
          findMany: vi.fn().mockResolvedValue([]),
          create: vi.fn(
            async ({ data }: { data: { botId: string; taskId: string; status: string } }) => ({
              ...data,
              id: `run-${data.botId}`,
            }),
          ),
          findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
        },
        task: {
          create: vi.fn(async ({ data }: { data: { botId: string; prompt: string } }) => ({
            ...data,
            id: `task-${data.botId}`,
          })),
        },
        event: {
          create: vi.fn(async ({ data }: { data: { threadId: string } }) => ({ ...data, seq: 2 })),
        },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const actor = { spaceId: "space-1", userId: "user-1" } as Actor;
      const target = {
        kind: "group",
        groupId: "group-1",
        groupName: "Role",
        threadId: "thread-1",
        members: [],
        memberBotIds: ["bot-b", "bot-a"],
      } satisfies ThreadTarget;
      const enqueue = vi.fn().mockResolvedValue(undefined);

      const skillSelection = text === "/Daily\nthe notes" ? { id: "private-row", revision: 2 } : undefined;
      const result = await sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
          jobs: { enqueue } as never,
        },
        actor,
        target,
        {
          ...appContract.threads.send["~orpc"].inputSchema!.parse({
            groupId: target.groupId, text, skillSelection, clientNonce: "send-1",
          }),
          correspondenceReference,
          mentions: mentions ? [...mentions] : undefined,
        },
      );

      expect(result).toMatchObject({ runId: null });
      expect(sessions.inputs.map((input) => input.sessionId)).toEqual(
        expected.map((id) => `thread-1:${id}`),
      );
      for (const input of sessions.inputs) {
        if (skillSelection) expect(input.payload).toEqual({ text, skillSelection });
        expect(input.payload.text).toEqual(
          correspondenceReference
            ? expect.stringContaining(JSON.stringify(correspondenceReference))
            : text,
        );
      }
      expect(tx.message.create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({
          threadId: "thread-1",
          blocks: [
            { kind: "text", text, ...(correspondenceReference ? { correspondenceReference } : {}) },
          ],
        }),
      });
      expect(tx.chatGroup.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "group-1",
            spaceId: actor.spaceId,
            userId: actor.userId,
            archivedAt: null,
            thread: { id: "thread-1" },
          },
        }),
      );
      // The sender's echo settles by this nonce.
      expect(tx.event.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: "thread.message.created",
          payload: expect.objectContaining({ messageId: "message-1", clientNonce: "send-1" }),
        }),
      });
      // The only job is the judge's reading of the person's own message.
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "user_message.flag", payload: { messageId: "message-1" } }),
      );
    },
  );

  it("does not route coordinator messages into a group outside the actor scope", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      chatGroup: { findFirst: vi.fn() },
      message: { create: vi.fn() },
      task: { create: vi.fn() },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn(), wakeSessions: vi.fn() } as never,
          jobs: { enqueue: vi.fn() } as never,
        },
        { spaceId: "other-space", userId: "other-user" } as Actor,
        {
          kind: "group",
          groupId: "group-1",
          groupName: "Role",
          threadId: "thread-1",
          members: [],
          memberBotIds: ["bot-a", "bot-b"],
        },
        { text: "@everyone review the saved evidence" },
      ),
    ).rejects.toThrow();
    expect(tx.$queryRaw).toHaveBeenCalledWith(
      expect.anything(),
      "group-1",
      "other-space",
      "other-user",
    );
    expect(tx.chatGroup.findFirst).not.toHaveBeenCalled();
    expect(tx.message.create).not.toHaveBeenCalled();
  });

  it("rejects a quote excerpt without a reply target", async () => {
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    await expect(
      sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn(), wakeSessions: vi.fn() } as never,
          jobs: { enqueue: vi.fn() } as never,
        },
        actor,
        target,
        { text: "hi", replyQuote: "just this span", clientNonce: "nonce-1" },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("persists the quote excerpt alongside the reply target", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [{ kind: "text", text: "the parent says just this span inside it" }],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: "just this span",
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "parent",
        replyQuote: "just this span",
        clientNonce: "nonce-1",
      },
    );

    expect(result).toMatchObject({ runId: null });
    expect(tx.message.findFirst).toHaveBeenCalledWith({
      where: { id: "parent", threadId: "thread-1" },
      select: { id: true, blocks: true, role: true, botId: true },
    });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        replyToMessageId: "parent",
        replyQuote: "just this span",
      }),
    });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: expect.objectContaining({ replyQuote: "just this span" }),
      }),
    });
  });

  it("stamps the call id on the live event so the bubble joins the call card at once", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const clientNonce = callClientNonce("call-7");
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue(null),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "book the flight" }],
          botId: null,
          runId: null,
          clientNonce,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      { spaceId: "workspace-1", userId: "user-1" } as Actor,
      { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget,
      { text: "book the flight", clientNonce },
    );

    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "thread.message.created",
        payload: expect.objectContaining({ callId: "call-7" }),
      }),
    });
  });

  it.each([undefined, "words the parent never said"])(
    "sends an unavailable reply to malformed blocks (quote: %s)",
    async (quote) => {
      let messageSeq = 0;
      let eventSeq = 0;
      const tx = {
        thread: {
          update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
            data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
          ),
        },
        message: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue({
            id: "parent",
            role: "bot",
            blocks: [null],
          }),
          update: vi.fn(),
          create: vi.fn().mockResolvedValue({
            id: "msg-1",
            threadId: "thread-1",
            seq: 1,
            role: "user",
            blocks: [{ kind: "text", text: "why this?" }],
            botId: null,
            replyToMessageId: "parent",
            replyQuote: null,
            runId: null,
            createdAt: new Date(),
          }),
        },
        run: {
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
          create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
        },
        task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
        event: {
          create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
        },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
      const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

      const result = await sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
          jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
        },
        actor,
        target,
        {
          text: "why this?",
          replyToMessageId: "parent",
          replyQuote: quote,
          clientNonce: "nonce-1",
        },
      );

      // The send still lands as a plain reply — the fabricated excerpt is dropped.
      expect(result).toMatchObject({ runId: null });
      expect(tx.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          replyToMessageId: "parent",
          replyQuote: undefined,
        }),
      });
      expect(tx.event.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          payload: expect.objectContaining({ replyPreview: null, replyToMessageId: "parent" }),
        }),
      });
    },
  );

  it("sends a plain reply when the reply target no longer exists", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        // The parent was deleted (or paged out) between arming and send.
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: null,
          replyQuote: null,
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "deleted-parent",
        replyQuote: "the span that was quoted",
        clientNonce: "nonce-1",
      },
    );

    // The send lands with an unavailable marker and no dangling target.
    expect(result).toMatchObject({ runId: null });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        replyToMessageId: undefined,
        replyQuote: "",
      }),
    });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: expect.not.objectContaining({ replyToMessageId: expect.anything() }),
      }),
    });
  });

  it("accepts a quote excerpt that matches formatted parent text", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          // Rendered as "42% growth", stored with markdown source.
          blocks: [{ kind: "text", text: "we saw **42%** growth last week" }],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: "42% growth",
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "parent",
        replyQuote: "42% growth",
        clientNonce: "nonce-1",
      },
    );

    expect(result).toMatchObject({ runId: null });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ replyQuote: "42% growth" }),
    });
  });

  it.each([
    ["table cells", "| Name | Value |\n|:-----|------:|\n| Alice | 5 |", "Alice 5", "Alice 5"],
    ["indented code", "    2. restart()", "2. restart()", "2. restart()"],
    ["fenced code", "```text\n2. restart()\n```", "2. restart()", "2. restart()"],
    [
      "lists after code fences",
      "```text\n1. code\n```\n1. First\n2. Second",
      "First\nSecond",
      "First\nSecond",
    ],
    ["tab-indented code", "\t2. restart()", "2. restart()", "2. restart()"],
    ["three-space lists", "   1. First\n   2. Second", "First\nSecond", "First\nSecond"],
    [
      "ordered list items",
      "1. Review the diff\n2. Run the tests",
      "Review the diff Run the tests",
      "Review the diff\nRun the tests",
    ],
    [
      "parenthesized list items",
      "1) Review the diff\n2) Run the tests",
      "Review the diff\nRun the tests",
      "Review the diff\nRun the tests",
    ],
    [
      "quoted list items",
      "> 1. Review the diff\n> 2. Run the tests",
      "Review the diff\nRun the tests",
      "Review the diff\nRun the tests",
    ],
  ])(
    "derives a quote excerpt spanning rendered %s",
    async (_name, parentText, requestedQuote, expectedQuote) => {
      let messageSeq = 0;
      let eventSeq = 0;
      const tx = {
        thread: {
          update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
            data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
          ),
        },
        message: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue({
            id: "parent",
            role: "bot",
            blocks: [
              {
                kind: "text",
                text: parentText,
              },
            ],
          }),
          update: vi.fn(),
          create: vi.fn().mockResolvedValue({
            id: "msg-1",
            threadId: "thread-1",
            seq: 1,
            role: "user",
            blocks: [{ kind: "text", text: "why this?" }],
            botId: null,
            replyToMessageId: "parent",
            replyQuote: expectedQuote,
            runId: null,
            createdAt: new Date(),
          }),
        },
        run: {
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
          create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
        },
        task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
        event: {
          create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
        },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
      const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

      const result = await sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
          jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
        },
        actor,
        target,
        {
          text: "why this?",
          replyToMessageId: "parent",
          replyQuote: requestedQuote,
          clientNonce: "nonce-1",
        },
      );

      expect(result).toMatchObject({ runId: null });
      expect(tx.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ replyQuote: expectedQuote }),
      });
      expect(tx.event.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          payload: expect.objectContaining({ replyQuote: expectedQuote }),
        }),
      });
    },
  );

  it.each([
    [
      "image only",
      [{ kind: "image", artifactId: "photo", name: "", mimeType: "image/png" }],
      undefined,
      undefined,
      "",
      { kind: "image", artifactId: "photo", name: "", mimeType: "image/png" },
    ],
    [
      "file only",
      [{ kind: "file", artifactId: "file", name: "notes.txt", mimeType: "text/plain", size: 12 }],
      undefined,
      undefined,
      "notes.txt",
      { kind: "file", artifactId: "file", name: "notes.txt", mimeType: "text/plain" },
    ],
    [
      "caption and selection",
      [
        { kind: "image", artifactId: "photo", name: "photo.png", mimeType: "image/png" },
        { kind: "text", text: "Caption selected text" },
      ],
      "selected text",
      "selected text",
      "Caption selected text",
      { kind: "image", artifactId: "photo", name: "photo.png", mimeType: "image/png" },
    ],
  ])(
    "derives live reply metadata for %s from the same-thread parent",
    async (_name, parentBlocks, requestedQuote, expectedQuote, expectedText, expectedAttachment) => {
      let messageSeq = 0;
      let eventSeq = 0;
      const tx = {
        thread: {
          update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
            data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
          ),
        },
        message: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue({
            id: "parent",
            role: "bot",
            blocks: parentBlocks,
          }),
          update: vi.fn(),
          create: vi.fn().mockResolvedValue({
            id: "msg-1",
            threadId: "thread-1",
            seq: 1,
            role: "user",
            blocks: [{ kind: "text", text: "why this?" }],
            botId: null,
            replyToMessageId: "parent",
            replyQuote: expectedQuote,
            runId: null,
            createdAt: new Date(),
          }),
        },
        run: {
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
          create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
        },
        task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
        event: {
          create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
        },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
      const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

      const result = await sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
          jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
        },
        actor,
        target,
        {
          text: "why this?",
          replyToMessageId: "parent",
          replyQuote: requestedQuote,
          clientNonce: "nonce-1",
        },
      );

      expect(tx.message.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "parent", threadId: "thread-1" } }),
      );
      expect(tx.event.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          payload: expect.objectContaining({
            replyPreview: { role: "bot", text: expectedText, attachment: expectedAttachment },
          }),
        }),
      });
      expect(result).toMatchObject({ runId: null });
      expect(tx.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ replyQuote: expectedQuote }),
      });
      expect(tx.event.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          payload: expect.objectContaining({ replyQuote: expectedQuote }),
        }),
      });
    },
  );

  it("drops a quote excerpt that only matches after stripping punctuation", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [
            {
              kind: "text",
              text: "C++ is fast and key:value pairs; version 1.2 and 2. items\n    2. restart()\n```text\n1. alpha\n2. beta\n```\n~~~text\n1. gamma\n2. delta\n~~~\n```text\n> ```\n1. epsilon\n2. zeta\n```\n> ```text\n> > ```\n> 1. eta\n> 2. theta\n> ```\n```text\nalpha\n---\nomega\n```\nRead [docs](https://example.test/private)\nAlice\n# 1. heading\n# 2. another heading\n\n    > 1. literal\n    > 2. another literal",
            },
          ],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: null,
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    for (const replyQuote of [
      "C is fast",
      "key value pairs",
      "version 12",
      "and items",
      "3. restart()",
      "    3. restart()",
      "99. C++ is fast",
      "alpha\nbeta",
      "gamma\ndelta",
      "epsilon\nzeta",
      "eta\ntheta",
      "alpha\nomega",
      "text",
      "https://example.test/private",
      "alice",
      "heading\nanother heading",
      "literal\nanother literal",
    ]) {
      await sendThreadMessage(
        {
          prisma,
          events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
          jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
        },
        actor,
        target,
        { text: "why this?", replyToMessageId: "parent", replyQuote },
      );
    }

    for (const call of tx.message.create.mock.calls) {
      expect(call[0].data.replyQuote).toBeUndefined();
    }
  });

  it("still sends a plain reply when quote derivation throws", async () => {
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [{ kind: "text", text: "the parent says just this span inside it" }],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: null,
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    const result = await sendThreadMessage(
      {
        prisma,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
        jobs: { enqueue: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        replyToMessageId: "parent",
        replyQuote: "explode derivation",
        clientNonce: "nonce-1",
      },
    );

    expect(result).toMatchObject({ runId: null });
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ replyToMessageId: "parent" }),
    });
    expect(tx.message.create.mock.calls[0][0].data.replyQuote).toBeUndefined();
  });

  it("commits a directed group send beyond the default transaction deadline", async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const completionOrder: string[] = [];
    let messageSeq = 0;
    let eventSeq = 0;
    const tx = {
      thread: {
        update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
          data.nextMessageSeq ? { nextMessageSeq: ++messageSeq } : { nextEventSeq: ++eventSeq },
        ),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({
          id: "parent",
          role: "bot",
          blocks: [{ kind: "text", text: "the parent says just this span inside it" }],
        }),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "msg-1",
          threadId: "thread-1",
          seq: 1,
          role: "user",
          blocks: [{ kind: "text", text: "why this?" }],
          botId: null,
          replyToMessageId: "parent",
          replyQuote: "just this span",
          runId: null,
          createdAt: new Date(),
        }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
        create: vi.fn(async () => {
          // Virtual elapsed DB work, not a claim about any one production query.
          await new Promise((resolve) => setTimeout(resolve, 6_000));
          return { id: "run-1", taskId: "task-1", botId: "bot-a", status: "queued" };
        }),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      event: {
        create: vi.fn().mockResolvedValue({ id: "event-1", seq: 1, createdAt: new Date() }),
      },
      chatGroup: {
        findFirst: vi.fn().mockResolvedValue({
          id: "group-1",
          members: [
            { bot: { id: "bot-a", name: "Alpha", color: null } },
            { bot: { id: "bot-b", name: "Beta", color: null } },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "group-1" }),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(
        async (
          callback: (client: typeof tx) => Promise<unknown>,
          options?: { timeout?: number; maxWait?: number },
        ) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const result = await Promise.race([
              callback(tx),
              new Promise((_, reject) => {
                timer = setTimeout(
                  () => reject(Object.assign(new Error("Transaction expired"), { code: "P2028" })),
                  options?.timeout ?? 5_000,
                );
              }),
            ]);
            completionOrder.push("commit");
            return result;
          } finally {
            clearTimeout(timer);
          }
        },
      ),
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;

    const notify = vi.fn(async () => {
      completionOrder.push("notify");
    });
    const wakeSessions = vi.fn(async () => {
      completionOrder.push("wake");
    });
    const sending = sendThreadMessage(
      {
        prisma,
        events: { notify, wakeSessions } as never,
        jobs: { enqueue: vi.fn() } as never,
      },
      actor,
      target,
      {
        text: "why this?",
        mentions: ["bot-a"],
        replyToMessageId: "parent",
        replyQuote: "just this span",
        clientNonce: "nonce-1",
      },
    );

    expect(notify).not.toHaveBeenCalled();
    expect(wakeSessions).not.toHaveBeenCalled();
    const [result] = await Promise.all([sending, vi.advanceTimersByTimeAsync(6_000)]);

    expect(result).toMatchObject({ runId: null });
    expect(prisma.$transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
      timeout: 15_000,
      maxWait: 5_000,
    });
    expect(sessions.inputs.map((input) => input.sessionId)).toEqual(["thread-1:bot-a"]);
    expect(completionOrder).toEqual(["commit", "notify", "wake"]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(wakeSessions).toHaveBeenCalledExactlyOnceWith(["thread-1:bot-a"]);
    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        replyToMessageId: "parent",
        replyQuote: "just this span",
      }),
    });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: expect.objectContaining({ replyQuote: "just this span" }),
      }),
    });
  });
});

describe("stopThreadRuns", () => {
  const stopAllTables = () => ({
    // By default no session exists yet, as for a run created before sessions.
    conversationSession: {
      findMany: vi.fn(
        async ({ where }: { where: { OR: Array<{ threadId: string; botId: string }> } }) =>
          sessions.owned
            ? where.OR.map((key) => ({ id: `${key.threadId}:${key.botId}`, ...key }))
            : [],
      ),
    },
    externalEffect: {
      updateManyAndReturn: vi.fn(async (): Promise<Array<{ idempotencyKey: string | null }>> => []),
    },
    cloudAgent: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    task: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    attempt: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    routine: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  });
  it.each(["run-a", "run-foreign", "run-unknown"])(
    "stops only the requested run in the authorized thread: %s",
    async (runId) => {
      const rows = [
        { id: "run-a", botId: "bot-a", threadId: "thread-1" },
        { id: "run-b", botId: "bot-b", threadId: "thread-1" },
        { id: "run-foreign", botId: "bot-a", threadId: "other-thread" },
      ];
      const cancelled = runId === "run-a" ? ["run-a"] : [];
      const execute = vi.fn(async function* () {
        yield { type: "exit", code: 0 };
      });
      const releaseScreen = vi.fn().mockResolvedValue(undefined);
      const tx = {
        $queryRaw: vi.fn(),
        ...stopAllTables(),
        thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 2 }) },
        run: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          findMany: vi.fn(async ({ where }: { where: { threadId: string; id?: string } }) =>
            rows.filter(
              (row) =>
                row.threadId === where.threadId && (where.id === undefined || row.id === where.id),
            ),
          ),
          updateManyAndReturn: vi.fn(
            async ({ where }: { where: { threadId: string; id: { in: string[] } } }) =>
              rows.filter((row) => row.threadId === where.threadId && where.id.in.includes(row.id)),
          ),
          findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }),
        },
        computerExecutionLease: {
          findMany: vi
            .fn()
            .mockResolvedValue([{ computerId: "team", botId: "bot-a", runId: "run-a", fence: 2 }]),
        },
        computer: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: "team",
              homeKey: "home",
              kind: "fake",
              providerRef: "team-provider",
              executionBotId: "bot-b",
              executionRunId: "run-b",
            },
          ]),
        },
        event: {
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
          callback(tx),
        ),
        computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
        computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      } as unknown as PrismaClient;
      const notify = vi.fn().mockResolvedValue(undefined);
      await stopThreadRuns(
        {
          prisma,
          sandbox: { execute, releaseScreen } as unknown as SandboxProvider,
          events: { notify, wakeSessions: vi.fn() } as never,
        },
        { spaceId: "space-1", userId: "user-1" } as Actor,
        {
          kind: "group",
          groupId: "group-1",
          groupName: "Crew",
          threadId: "thread-1",
          members: [],
          memberBotIds: ["bot-a", "bot-b"],
        },
        runId,
      );
      expect(tx.run.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            threadId: "thread-1",
            userId: "user-1",
            spaceId: "space-1",
            id: runId,
            status: expect.anything(),
          },
        }),
      );
      expect(tx.run.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            threadId: "thread-1",
            userId: "user-1",
            spaceId: "space-1",
            id: { in: cancelled },
            status: expect.anything(),
          },
        }),
      );
      expect(tx.event.create).toHaveBeenCalledTimes(cancelled.length);
      expect(execute).toHaveBeenCalledTimes(cancelled.length);
      if (cancelled.length) {
        expect(execute).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ runId: "run-a", botId: "bot-a", screenLeaseId: "run-a:2" }),
        );
        expect(tx.event.deleteMany).toHaveBeenCalledWith({
          where: { type: "thread.progress", runId: { in: cancelled } },
        });
      } else {
        expect(tx.computerExecutionLease.findMany).not.toHaveBeenCalled();
        expect(tx.event.deleteMany).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
      }
      expect(prisma.computerExecutionLease.updateMany).toHaveBeenCalledWith({
        where: { runId: { in: cancelled } },
        data: { expiresAt: new Date(0) },
      });
      expect(prisma.computer.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { executionRunId: { in: cancelled } },
        }),
      );
      expect(releaseScreen).toHaveBeenCalledTimes(cancelled.length);
    },
  );

  it("snapshots every lease when group members share a team computer", async () => {
    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn(async function* () {
      yield { type: "exit", code: 0 };
    });
    let nextEventSeq = 0;
    const transaction = {
      $queryRaw: vi.fn(),
      ...stopAllTables(),
      thread: {
        update: vi.fn(async () => ({ nextEventSeq: ++nextEventSeq })),
      },
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([
          { id: "run-a", botId: "bot-a" },
          { id: "run-b", botId: "bot-b" },
        ]),
        updateManyAndReturn: vi.fn().mockResolvedValue([
          { id: "run-a", botId: "bot-a" },
          { id: "run-b", botId: "bot-b" },
        ]),
        findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }),
      },
      computer: {
        // Production team ownership is lease-only: Computer.executionRunId stays null.
        findMany: vi.fn().mockImplementation(async ({ where }: { where: { OR?: unknown[] } }) => {
          expect(where.OR).toEqual(
            expect.arrayContaining([
              { id: { in: ["computer-db-team"] } },
              { executionRunId: { in: ["run-a", "run-b"] } },
            ]),
          );
          return [
            {
              id: "computer-db-team",
              homeKey: "home-team",
              kind: "fake",
              providerRef: "computer-team",
              executionBotId: null,
              executionRunId: null,
            },
          ];
        }),
      },
      computerExecutionLease: {
        findMany: vi.fn().mockResolvedValue([
          { computerId: "computer-db-team", botId: "bot-a", runId: "run-a", fence: 2 },
          { computerId: "computer-db-team", botId: "bot-b", runId: "run-b", fence: 4 },
        ]),
      },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        deleteMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      // Simulate workers clearing leases / execution columns as soon as the
      // transaction commits. A post-commit lookup would now miss both sandboxes.
      computer: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      computerExecutionLease: {
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
    } as unknown as PrismaClient;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
    } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Test group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;

    await stopThreadRuns(
      {
        prisma,
        sandbox: { releaseScreen, execute } as unknown as SandboxProvider,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
      },
      actor,
      target,
    );

    expect(transaction.computerExecutionLease.findMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-a", "run-b"] } },
      select: { computerId: true, botId: true, runId: true, fence: true },
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        argv: expect.arrayContaining(["rakazo-cancel-run-work", "computer-db-team", "run-a"]),
      }),
      expect.objectContaining({ cancelRunWork: true, runId: "run-a", botId: "bot-a" }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        argv: expect.arrayContaining(["rakazo-cancel-run-work", "computer-db-team", "run-b"]),
      }),
      expect.objectContaining({ cancelRunWork: true, runId: "run-b", botId: "bot-b" }),
    );
    expect(releaseScreen).toHaveBeenCalledTimes(2);
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        spaceId: "workspace-1",
        userId: "user-1",
        botId: "bot-a",
        cancelRunWork: true,
        runId: "run-a",
        screenLeaseId: "run-a:2",
      }),
    );
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        spaceId: "workspace-1",
        userId: "user-1",
        botId: "bot-b",
        cancelRunWork: true,
        runId: "run-b",
        screenLeaseId: "run-b:4",
      }),
    );
    expect(prisma.computer.findMany).not.toHaveBeenCalled();
    expect(prisma.computerExecutionLease.updateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-a", "run-b"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(prisma.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { executionRunId: { in: ["run-a", "run-b"] } } }),
    );
  });

  it("does not tear down a stale legacy execution run when the lease owns a cancelled run", async () => {
    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn(async function* () {
      yield { type: "exit", code: 0 };
    });
    const transaction = {
      $queryRaw: vi.fn(),
      ...stopAllTables(),
      thread: {
        update: vi.fn().mockResolvedValue({ nextEventSeq: 5 }),
      },
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([{ id: "run-a", botId: "bot-a" }]),
        updateManyAndReturn: vi.fn().mockResolvedValue([{ id: "run-a", botId: "bot-a" }]),
        findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }),
      },
      computer: {
        // Selected via lease for cancelled run A, but legacy columns still name
        // unrelated live run B. Legacy teardown must not cancel/release B.
        findMany: vi.fn().mockResolvedValue([
          {
            id: "computer-db-a",
            homeKey: "home-a",
            kind: "fake",
            providerRef: "computer-a",
            executionBotId: "bot-b",
            executionRunId: "run-b",
          },
        ]),
      },
      computerExecutionLease: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { computerId: "computer-db-a", botId: "bot-a", runId: "run-a", fence: 2 },
          ]),
      },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      computerExecutionLease: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    } as unknown as PrismaClient;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
    } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Test group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;

    await stopThreadRuns(
      {
        prisma,
        sandbox: { releaseScreen, execute } as unknown as SandboxProvider,
        events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
      },
      actor,
      target,
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-a" }),
      expect.objectContaining({
        argv: expect.arrayContaining(["rakazo-cancel-run-work", "computer-db-a", "run-a"]),
      }),
      expect.objectContaining({ cancelRunWork: true, runId: "run-a", botId: "bot-a" }),
    );
    expect(execute).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        argv: expect.arrayContaining(["rakazo-cancel-run-work", "computer-db-a", "run-b"]),
      }),
      expect.anything(),
    );
    expect(releaseScreen).toHaveBeenCalledTimes(1);
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-a" }),
      expect.objectContaining({
        botId: "bot-a",
        runId: "run-a",
        screenLeaseId: "run-a:2",
      }),
    );
    expect(releaseScreen).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runId: "run-b" }),
    );
  });

  it("writes a run.cancelled event per cancelled run ahead of the progress purge", async () => {
    // Two earlier progress events already hold seqs 0 and 1; a client may have
    // applied cursor 1 before Stop deletes those rows.
    let nextEventSeq = 2;
    const writes: string[] = [];
    const created: Array<Record<string, unknown>> = [];
    const transaction = {
      $queryRaw: vi.fn(),
      ...stopAllTables(),
      thread: {
        update: vi.fn(async () => ({ nextEventSeq: ++nextEventSeq })),
      },
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([
          { id: "run-a", botId: "bot-a" },
          { id: "run-b", botId: "bot-b" },
        ]),
        updateManyAndReturn: vi.fn().mockResolvedValue([
          { id: "run-a", botId: "bot-a", threadId: "thread-1" },
          { id: "run-b", botId: "bot-b", threadId: "thread-1" },
        ]),
        // appendEventInTransaction re-reads the run after the flip.
        findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }),
      },
      computer: { findMany: vi.fn().mockResolvedValue([]) },
      computerExecutionLease: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          writes.push("event.create");
          created.push(data);
          return data;
        }),
        deleteMany: vi.fn(async () => {
          writes.push("event.deleteMany");
          return { count: 4 };
        }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
      // No event delegate: a post-commit progress delete would throw here.
    } as unknown as PrismaClient;
    const notify = vi.fn().mockResolvedValue(undefined);
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
    } as Actor;
    const target = {
      kind: "group",
      groupId: "group-1",
      groupName: "Test group",
      threadId: "thread-1",
      members: [],
      memberBotIds: ["bot-a", "bot-b"],
    } satisfies ThreadTarget;

    await stopThreadRuns(
      {
        prisma,
        sandbox: {} as SandboxProvider,
        events: { notify, wakeSessions: vi.fn() } as never,
      },
      actor,
      target,
    );

    expect(created).toEqual([
      expect.objectContaining({
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-a",
        type: "run.cancelled",
        runId: "run-a",
        payload: { stoppedByUserId: "user-1" },
        seq: 2,
      }),
      expect.objectContaining({
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-b",
        type: "run.cancelled",
        runId: "run-b",
        payload: { stoppedByUserId: "user-1" },
        seq: 3,
      }),
    ]);
    // The terminal seqs sit above every deleted progress seq, so max(seq) never
    // rewinds below an applied cursor — the freeze regression.
    expect(Math.max(...created.map((data) => data.seq as number))).toBeGreaterThan(1);
    expect(writes.lastIndexOf("event.create")).toBeLessThan(writes.indexOf("event.deleteMany"));
    expect(transaction.event.deleteMany).toHaveBeenCalledWith({
      where: { type: "thread.progress", runId: { in: ["run-a", "run-b"] } },
    });
    expect(notify).toHaveBeenCalledWith("thread-1", 3);
  });

  it("tells the conversation who stopped the assistant", async () => {
    const messages: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      ...stopAllTables(),
      thread: {
        findUnique: vi.fn().mockResolvedValue({ spaceId: "workspace-1" }),
        update: vi.fn().mockResolvedValue({ nextEventSeq: 9, nextMessageSeq: 4 }),
      },
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([{ id: "run-a", botId: "bot-a" }]),
        updateManyAndReturn: vi.fn().mockResolvedValue([{ id: "run-a", botId: "bot-a" }]),
        findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }),
      },
      user: { findUnique: vi.fn().mockResolvedValue({ name: "Dana" }) },
      message: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          messages.push(data);
          return { id: "message-1", ...data };
        }),
        findFirst: vi.fn().mockResolvedValue({ blocks: [{ kind: "text", text: "Find SWE" }] }),
      },
      computer: { findMany: vi.fn().mockResolvedValue([]) },
      computerExecutionLease: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          events.push(data);
          return data;
        }),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;
    const actor = { spaceId: "workspace-1", userId: "user-1" } as Actor;
    const target = {
      kind: "bot",
      botId: "bot-a",
      botName: "Main",
      threadId: "thread-1",
    } as unknown as ThreadTarget;
    const deps = {
      prisma,
      sandbox: {} as SandboxProvider,
      events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() } as never,
    };

    await stopThreadRuns(deps, actor, target, undefined, "turn", true);

    expect(messages).toEqual([
      expect.objectContaining({
        role: "system",
        blocks: [
          {
            kind: "meta",
            text: "Dana stopped the assistant. Nothing else is running.",
            resume: true,
          },
        ],
      }),
    ]);
    expect(events.map((event) => event.type)).toEqual(["run.cancelled", "thread.message.created"]);

    // A background task cancelled from its panel is not announced.
    messages.length = 0;
    await stopThreadRuns(deps, actor, target, "run-a");
    expect(messages).toEqual([]);
    expect(stoppedNotice("  ")).toBe("The assistant was stopped");
    expect(stoppedNotice("Dana", true)).toBe("Dana 停下了助手");
    expect(stoppedNotice(null, true)).toBe("助手已停止");
    // M8: what the stop ended and what still runs, as facts.
    expect(stoppedNotice("Dana", false, { searchStopped: true, stillRunning: 2 })).toBe(
      "Dana stopped the assistant. Further searches for this role were stopped. People already saved have been kept. 2 other tasks are still running in the background.",
    );
    expect(stoppedNotice("Dana", true, { searchStopped: false, stillRunning: 0 })).toBe(
      "Dana 停下了助手。后台没有别的在进行。",
    );
  });

  it("ends reminders only for Stop everything", async () => {
    const tables = stopAllTables();
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      ...tables,
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([]),
        updateManyAndReturn: vi.fn().mockResolvedValue([]),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      sandbox: {} as SandboxProvider,
      events: { notify: vi.fn(), wakeSessions: vi.fn() } as never,
    };
    const actor = { spaceId: "space-1", userId: "user-1" } as Actor;
    const target = { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget;

    await stopThreadRuns(deps, actor, target, "run-1");
    expect(tables.routine.updateMany).not.toHaveBeenCalled();

    await stopThreadRuns(deps, actor, target);
    expect(tables.routine.updateMany).not.toHaveBeenCalled();

    // The conversation's search still running at the provider is cancelled there after commit.
    transaction.externalEffect.updateManyAndReturn.mockResolvedValueOnce([
      { idempotencyKey: "work_estimate:agent_run_left" },
    ]);
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("EXA_API_KEY", "key");
    await stopThreadRuns(deps, actor, target, undefined, "all");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.exa.ai/agent/runs/agent_run_left/cancel",
      expect.objectContaining({ method: "POST" }),
    );
    expect(transaction.externalEffect.updateManyAndReturn).toHaveBeenCalledWith({
      where: {
        kind: "work_estimate",
        status: "running",
        spaceId: "space-1",
        run: { is: { threadId: "thread-1", userId: "user-1" } },
      },
      data: { status: "cancelled" },
      select: { idempotencyKey: true },
    });
    // Pending one-shot wakes in this conversation are disarmed; repeating routines are kept.
    expect(tables.routine.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { threadId: "thread-1", active: true, crons: { equals: ["@once"] } },
      data: { active: false, nextRunAt: null },
    });
    // Queued follow-ups and handoffs are active runs, cancelled in the same commit.
    expect(transaction.run.updateManyAndReturn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          threadId: "thread-1",
          status: { in: expect.arrayContaining(["queued"]) },
          spaceId: "space-1",
          userId: "user-1",
          id: { in: [] },
        },
      }),
    );
  });

  it("emits no event and skips the wake when nothing was running", async () => {
    const transaction = {
      $queryRaw: vi.fn(),
      ...stopAllTables(),
      thread: { update: vi.fn() },
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([]),
        updateManyAndReturn: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn(),
      },
      computer: { findMany: vi.fn() },
      computerExecutionLease: { findMany: vi.fn() },
      event: { create: vi.fn(), deleteMany: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;
    const notify = vi.fn().mockResolvedValue(undefined);
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
    } as Actor;
    const target = {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null },
    } as ThreadTarget;

    await stopThreadRuns(
      {
        prisma,
        sandbox: {} as SandboxProvider,
        events: { notify, wakeSessions: vi.fn() } as never,
      },
      actor,
      target,
    );

    expect(transaction.event.create).not.toHaveBeenCalled();
    expect(transaction.event.deleteMany).not.toHaveBeenCalled();
    expect(transaction.thread.update).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  function sessionStop(live: Array<{ id: string; botId: string; status: string }>) {
    const transaction = {
      // The thread lock, then each stop input's insert.
      $queryRaw: vi.fn().mockResolvedValue([{ id: "input-1", seq: 1 }]),
      ...stopAllTables(),
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 3 }) },
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn(async () => live.map((run) => ({ ...run, threadId: "thread-1" }))),
        updateManyAndReturn: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          live.filter((run) => where.id.in.includes(run.id)),
        ),
        findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }),
      },
      computer: { findMany: vi.fn().mockResolvedValue([]) },
      computerExecutionLease: { findMany: vi.fn().mockResolvedValue([]) },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
      ),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      sandbox: {} as SandboxProvider,
      events: { notify: vi.fn().mockResolvedValue(undefined), wakeSessions: vi.fn() },
    };
    return { transaction, deps };
  }

  it("stop on idle lane is a no-op", async () => {
    sessions.owned = true;
    const { transaction, deps } = sessionStop([]);
    await stopThreadRuns(
      deps as never,
      { spaceId: "space-1", userId: "user-1" } as Actor,
      { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget,
    );
    // Nothing is running: no stop input, no cancelled run, no event and nothing to wake.
    expect(transaction.conversationSession.findMany).not.toHaveBeenCalled();
    expect(transaction.run.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: [] } }) }),
    );
    expect(transaction.event.create).not.toHaveBeenCalled();
    expect(deps.events.notify).not.toHaveBeenCalled();
    expect(deps.events.wakeSessions).toHaveBeenCalledWith([]);
  });

  it("stops a session's runs, started or not, only through stop inputs", async () => {
    sessions.owned = true;
    const { transaction, deps } = sessionStop([
      { id: "run-live", botId: "bot-1", status: "running" },
      { id: "run-queued", botId: "bot-1", status: "queued" },
    ]);
    await stopThreadRuns(
      deps as never,
      { spaceId: "space-1", userId: "user-1" } as Actor,
      { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget,
    );
    // The owner aborts its live turn and ends the one not yet started; neither is flipped here.
    const inserts = transaction.$queryRaw.mock.calls.filter(([sql]) =>
      String(sql).includes("session_inputs"),
    );
    expect(inserts).toHaveLength(2);
    expect(transaction.run.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: [] } }) }),
    );
    expect(transaction.event.create).not.toHaveBeenCalled();
    expect(deps.events.wakeSessions).toHaveBeenCalledWith(["thread-1:bot-1"]);
  });
});

describe("send path round trips", () => {
  // Every Prisma model call is one database round trip; the count is the regression check.
  function countingPrisma() {
    const calls: string[] = [];
    let seq = 0;
    const impl: Record<string, Record<string, (args: never) => unknown>> = {
      message: {
        findUnique: async () => null,
        findMany: async () => [],
        create: async ({ data }: { data: object }) => ({ ...data, id: "message-1", seq: 1 }),
        update: async () => ({}),
      },
      thread: { update: async () => ({ nextMessageSeq: ++seq, nextEventSeq: seq }) },
      run: {
        findMany: async () => [],
        findUnique: async () => ({ status: "queued" }),
        create: async ({ data }: { data: object }) => ({ ...data, id: "run-1" }),
      },
      task: { create: async ({ data }: { data: object }) => ({ ...data, id: "task-1" }) },
      event: { create: async ({ data }: { data: object }) => ({ ...data, seq }) },
    };
    const model = (name: string) =>
      new Proxy({} as Record<string, unknown>, {
        get: (_target, method: string) => (args: never) => {
          calls.push(`${name}.${method}`);
          const fn = impl[name]?.[method];
          if (!fn) throw new Error(`unexpected ${name}.${method}`);
          return fn(args);
        },
      });
    const tx = new Proxy({} as Record<string, unknown>, { get: (_t, name: string) => model(name) });
    const prisma = new Proxy({} as Record<string, unknown>, {
      get: (_t, name: string) =>
        name === "$transaction" ? async (fn: (tx: unknown) => unknown) => fn(tx) : model(name),
    });
    return { prisma: prisma as unknown as PrismaClient, calls };
  }

  it("person message creates one session input and no run", async () => {
    const { prisma, calls } = countingPrisma();
    const order: string[] = [];
    const deps = {
      prisma,
      events: {
        notify: vi.fn(async () => void order.push("notify")),
        wakeSessions: vi.fn(async () => void order.push("wake")),
      } as never,
      jobs: { enqueue: vi.fn() } as never,
    };
    const result = await sendThreadMessage(
      deps,
      { spaceId: "space-1", userId: "user-1" } as Actor,
      { kind: "bot", botId: "bot-1", threadId: "thread-1" } as ThreadTarget,
      { text: "hello", clientNonce: "nonce-1" },
    );
    expect(result).toEqual({ runId: null, seq: expect.any(Number) });
    // No run lookup, task or run: the session takes the message, steering a live turn.
    expect(calls).toEqual([
      "message.findUnique",
      "thread.update",
      "message.create",
      "thread.update",
      "event.create",
    ]);
    expect(sessions.inputs).toEqual([
      expect.objectContaining({
        sessionId: "thread-1:bot-1",
        kind: "message",
        trigger: "user",
        messageId: "message-1",
      }),
    ]);
    expect(order).toEqual(["notify", "wake"]);
    // No run job: the only job is the judge's reading of the person's own message.
    expect(deps.jobs.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "user_message.flag" }),
    );
  });
});

describe("latestReplySuggestion", () => {
  function prismaWith(payload: unknown) {
    const findFirst = vi.fn(async () =>
      payload === undefined
        ? null
        : { payload, createdAt: new Date(2000), thread: { spaceId: "s", userId: "u" } },
    );
    const grant = vi
      .fn()
      .mockResolvedValue({ version: AI_DISCLOSURE_VERSION, grantedAt: new Date(1000) });
    const prisma = {
      event: { findFirst },
      aiDataConsent: { findUnique: grant },
    } as unknown as PrismaClient;
    return { prisma, findFirst, grant };
  }

  const reply = [{ id: "b1", role: "bot", runId: "run-2" }];

  it("never restores a prediction after revocation, a new grant or a failed consent read", async () => {
    const { prisma, grant } = prismaWith({ text: "Show the criteria", messageId: "b1" });
    grant
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ version: AI_DISCLOSURE_VERSION, grantedAt: new Date(3000) })
      .mockResolvedValueOnce({ version: "old", grantedAt: new Date(1000) })
      .mockRejectedValueOnce(new Error("unavailable"));
    for (let i = 0; i < 4; i++) expect(await latestReplySuggestion(prisma, reply)).toBeNull();
    expect(grant).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_spaceId_recipientKey: {
            userId: "u",
            spaceId: "s",
            recipientKey: expect.any(String),
          },
        },
      }),
    );
  });

  it("keeps the exact answer identity on hydration for later same-run updates", async () => {
    const { prisma } = prismaWith({ text: "Compare?", messageId: "b1" });
    expect(await latestReplySuggestion(prisma, reply)).toEqual({
      runId: "run-2", messageId: "b1", text: "Compare?",
    });
  });

  it("restores the exact prediction past its own trailing tool receipt", async () => {
    const { prisma } = prismaWith({ text: "Compare?", messageId: "b1" });
    const last = { ...reply[0]!, botId:"bot",blocks:[{kind:"text",text:"Three."}] };
    const receipt = { ...last, id:"work", blocks:[{kind:"steps",steps:[]}] };
    expect(await latestReplySuggestion(prisma, [last, receipt])).toMatchObject({messageId:"b1"});
    expect(await latestReplySuggestion(prisma, [last, {...receipt, botId:"other"}])).toBeNull();
  });

  it("does not move a prediction to a later reply from the same run", async () => {
    const { prisma } = prismaWith({ text: "Show the criteria", messageId: "earlier" });
    expect(await latestReplySuggestion(prisma, reply)).toBeNull();
  });

  it("keeps legacy answers to question cards independent of predictive text", async () => {
    const { prisma, grant } = prismaWith({ text: "Show the criteria", card: true });
    expect(await latestReplySuggestion(prisma, reply)).toEqual({
      runId: "run-2",
      text: "Show the criteria",
      card: true,
    });
    expect(grant).not.toHaveBeenCalled();
  });

  it("returns the saved suggestion for the newest reply", async () => {
    const { prisma, findFirst } = prismaWith({ text: "下一步做什么？" });
    const result = await latestReplySuggestion(prisma, [
      { id: "u1", role: "user", runId: null },
      { id: "b1", role: "bot", runId: "run-2" },
      { id: "u2", role: "user", runId: null, internal: true },
      { id: "s1", role: "system", runId: "run-bg" },
      // A background search's live progress doesn't count as a newer message.
      { id: "progress:run-bg", role: "bot", runId: "run-bg" },
    ]);
    expect(result).toEqual({ runId: "run-2", text: "下一步做什么？" });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { runId: "run-2", type: "thread.suggestion" } }),
    );
  });

  it("returns nothing once the person has written again", async () => {
    const { prisma, findFirst } = prismaWith({ text: "x" });
    expect(
      await latestReplySuggestion(prisma, [
        { id: "b1", role: "bot", runId: "run-1" },
        { id: "u1", role: "user", runId: null },
      ]),
    ).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });
});
