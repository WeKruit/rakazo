import { runInNewContext } from "node:vm";
import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "../../db/src/client.js";
import {
  findClosedAskAnswer,
  recordClosedAskAnswer,
  recordTypedCardAnswers,
} from "./closed-asks.js";

const card = {
  kind: "ask",
  text: "Remote or onsite?",
  status: "expired",
  actions: [
    { id: "remote", label: "Remote is fine" },
    { id: "onsite", label: "Onsite only" },
  ],
};

function client(options: { runStatus: string; blocks?: unknown[]; newerCard?: boolean }) {
  let blocks = options.blocks ?? [card];
  const events: Array<Record<string, unknown>> = [];
  const tx = {
    $queryRaw: vi.fn(async () => []),
    run: {
      findFirst: vi.fn(async (args: { where: { id?: string } }) =>
        args.where.id
          ? { botId: "sourcer", status: options.runStatus }
          : options.newerCard
            ? { id: "run-newer" }
            : null,
      ),
      findUnique: vi.fn(async () => ({ status: options.runStatus, startedAt: null })),
    },
    message: {
      findFirst: vi.fn(async () => ({ id: "ask-1", botId: "sourcer", blocks })),
      update: vi.fn(async (args: { data: { blocks: unknown[] } }) => {
        blocks = args.data.blocks;
        return {};
      }),
    },
    thread: { update: vi.fn(async () => ({ nextEventSeq: 42, userId: "user-1" })) },
    event: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        events.push(args.data);
        return { threadId: "thread-1", ...args.data };
      }),
    },
  };
  const prisma = {
    ...tx,
    $transaction: vi.fn(async (work: (inner: typeof tx) => unknown) => work(tx)),
  };
  return { prisma, events, blocks: () => blocks };
}

const target = { spaceId: "space-1", threadId: "thread-1", runId: "run-1", messageId: "ask-1" };

describe("closed cards", () => {
  it("only acknowledges a matching already-applied permission press, without a new conversation input", async () => {
    const permission = {
      ...card,
      approvalEffectId: "original",
      actions: [
        { id: "allow", label: "Send" },
        { id: "deny", label: "Discard" },
      ],
      status: "answered",
      answer: "allow",
    };
    const db = client({ runStatus: "completed", blocks: [permission] })
      .prisma as unknown as PrismaClient;
    expect(await findClosedAskAnswer(db, { ...target, answer: "allow" })).toMatchObject({
      alreadyApplied: true,
    });
    expect(await findClosedAskAnswer(db, { ...target, answer: "deny" })).toBeNull();
    const pending = client({ runStatus: "running", blocks: [{ ...permission, status: "pending" }] })
      .prisma as unknown as PrismaClient;
    expect(await findClosedAskAnswer(pending, { ...target, answer: "allow" })).toBeNull();
  });

  it("acknowledges the saved form submission while preserving a different answer with the same displayed words", async () => {
    const formResponse = { action: "cancel" as const };
    const form = {
      kind: "ask",
      text: "Choose a location",
      status: "answered",
      requestedSchema: { type: "object", properties: { city: { type: "string" } } },
      answer: "Cancelled",
      formResponse,
    };
    const db = client({ runStatus: "completed", blocks: [form] }).prisma as unknown as PrismaClient;
    await expect(
      findClosedAskAnswer(db, { ...target, answer: formResponse }),
    ).resolves.toMatchObject({
      alreadyApplied: true,
    });
    await expect(findClosedAskAnswer(db, { ...target, answer: "Cancelled" })).resolves.toEqual({
      botId: "sourcer",
      question: "Choose a location",
      text: "Cancelled",
      recorded: "Cancelled",
    });
  });

  it("compares form values across realms and independent of field order", async () => {
    const form = {
      kind: "ask",
      text: "Confirm details",
      status: "answered",
      requestedSchema: {
        type: "object",
        properties: { city: { type: "string" }, level: { type: "string" } },
      },
      answer: "city: Austin\nlevel: Senior",
      formResponse: runInNewContext(
        '({ action: "accept", content: { city: "Austin", level: "Senior" } })',
      ),
    };
    const db = client({ runStatus: "completed", blocks: [form] }).prisma as unknown as PrismaClient;
    await expect(
      findClosedAskAnswer(db, {
        ...target,
        answer: {
          action: "accept",
          content: { level: "Senior", city: "Austin" },
        },
      }),
    ).resolves.toMatchObject({ alreadyApplied: true });
    await expect(
      findClosedAskAnswer(db, {
        ...target,
        answer: {
          action: "accept",
          content: { level: "Senior", city: "Dallas" },
        },
      }),
    ).resolves.not.toHaveProperty("alreadyApplied");
  });

  it("reads a press on an expired card as the message the person would have typed", async () => {
    const { prisma } = client({ runStatus: "cancelled" });
    await expect(
      findClosedAskAnswer(prisma as unknown as PrismaClient, { ...target, answer: "onsite" }),
    ).resolves.toEqual({
      botId: "sourcer",
      question: "Remote or onsite?",
      text: "Onsite only",
      recorded: "onsite",
    });
  });

  it("gives a press the waiting call could not take as words, even while a run waits", async () => {
    for (const runStatus of ["waiting_input", "queued", "running"]) {
      const { prisma } = client({ runStatus, newerCard: true });
      await expect(
        findClosedAskAnswer(prisma as unknown as PrismaClient, { ...target, answer: "onsite" }),
      ).resolves.toEqual({
        botId: "sourcer",
        question: "Remote or onsite?",
        text: "Onsite only",
        recorded: "onsite",
      });
    }
  });

  it("answers a stopped run's still-pending card the same way", async () => {
    const { prisma } = client({ runStatus: "cancelled", blocks: [{ ...card, status: "pending" }] });
    await expect(
      findClosedAskAnswer(prisma as unknown as PrismaClient, { ...target, answer: "remote" }),
    ).resolves.toMatchObject({ text: "Remote is fine" });
  });

  it("passes a second press on as words but records the card's answer once", async () => {
    const { prisma } = client({
      runStatus: "cancelled",
      blocks: [{ ...card, status: "answered", answer: "remote" }],
    });
    await expect(
      findClosedAskAnswer(prisma as unknown as PrismaClient, { ...target, answer: "onsite" }),
    ).resolves.toMatchObject({ text: "Onsite only" });
    await expect(
      recordClosedAskAnswer(prisma as unknown as PrismaClient, {
        ...target,
        answer: { text: "Onsite only", recorded: "onsite" },
      }),
    ).resolves.toBeNull();
    expect(prisma.message.update).not.toHaveBeenCalled();
  });

  it("leaves verification of a reopened OAuth card to the authenticated card transaction", async () => {
    const connect = {
      kind: "ask",
      text: "Connect Gmail",
      status: "answered",
      answer: "not_connected",
      connection: { serverId: "gmail", name: "Gmail", reason: "Send mail" },
    };
    const { prisma, blocks } = client({ runStatus: "completed", blocks: [connect] });
    await expect(
      findClosedAskAnswer(prisma as unknown as PrismaClient, { ...target, answer: "connected" }),
    ).resolves.toBeNull();
    await expect(
      recordClosedAskAnswer(prisma as unknown as PrismaClient, {
        ...target,
        answer: { recorded: "connected", text: "Connected Gmail" },
      }),
    ).resolves.toBeNull();
    expect(blocks()).toEqual([connect]);
  });

  it("records the answer on the card exactly as a live answer does", async () => {
    const { prisma, events, blocks } = client({ runStatus: "cancelled" });
    await expect(
      recordClosedAskAnswer(prisma as unknown as PrismaClient, {
        ...target,
        answer: { text: "Onsite only", recorded: "onsite" },
      }),
    ).resolves.toBe(41);
    expect(blocks()).toEqual([{ ...card, status: "answered", answer: "onsite" }]);
    expect(events).toEqual([
      expect.objectContaining({
        type: "thread.message.updated",
        runId: "run-1",
        botId: "sourcer",
        payload: { messageId: "ask-1", role: "bot", blocks: blocks() },
      }),
    ]);
  });
});

describe("a typed message beside waiting cards", () => {
  function waitingClient(cards: Array<{ id: string; blocks: unknown[] }>, typed?: unknown[]) {
    const updates = new Map<string, unknown[]>();
    const events: Array<Record<string, unknown>> = [];
    const tx = {
      $queryRaw: vi.fn(async () => []),
      run: {
        findMany: vi.fn(async () => [{ id: "run-1" }]),
        findUnique: vi.fn(async () => ({ status: "waiting_input", startedAt: null })),
      },
      message: {
        findMany: vi.fn(async () => cards.map((card) => ({ ...card, runId: "run-1" }))),
        findFirst: vi.fn(async () => (typed ? { blocks: typed } : null)),
        update: vi.fn(async (args: { where: { id: string }; data: { blocks: unknown[] } }) => {
          updates.set(args.where.id, args.data.blocks);
          return {};
        }),
      },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 7, userId: "user-1" })) },
      event: {
        create: vi.fn(async (args: { data: Record<string, unknown> }) => {
          events.push(args.data);
          return { threadId: "thread-1", ...args.data };
        }),
      },
    };
    const prisma = { $transaction: vi.fn(async (work: (inner: typeof tx) => unknown) => work(tx)) };
    return { prisma: prisma as unknown as PrismaClient, updates, events };
  }
  const key = { spaceId: "space-1", threadId: "thread-1", botId: "sourcer" };

  it("records the words as the answer of a waiting question, so it reads answered", async () => {
    const { prisma, updates, events } = waitingClient([
      { id: "ask-1", blocks: [{ ...card, toolCallId: "ask-city", status: "pending" }] },
      { id: "ask-older", blocks: [{ ...card, toolCallId: "older-city", status: "pending" }] },
    ]);
    await expect(
      recordTypedCardAnswers(prisma, key, { text: "Onsite only", toolCallIds: ["ask-city"] }),
    ).resolves.toEqual(expect.any(Number));
    expect(updates.get("ask-1")).toEqual([
      {
        ...card,
        toolCallId: "ask-city",
        status: "answered",
        answer: "onsite",
        answeredInChat: true,
      },
    ]);
    expect(updates.has("ask-older")).toBe(false);
    expect(events).toEqual([expect.objectContaining({ type: "thread.message.updated" })]);
  });

  it("records the recruiter's typed words, not the UI context the agent input carries", async () => {
    // Branch play 12-06: the card read "Answered: … Workbench selection when this message was sent …".
    const { prisma, updates } = waitingClient(
      [{ id: "ask-1", blocks: [{ ...card, toolCallId: "ask-city", status: "pending" }] }],
      [{ kind: "text", text: "Onsite only", recruitingContext: { roleTitle: "Kruit" } }],
    );
    await recordTypedCardAnswers(prisma, key, {
      text: 'Onsite only\n\nWorkbench selection when this message was sent: {"roleTitle":"Kruit"}',
      toolCallIds: ["ask-city"],
      messageId: "user-1",
    });
    expect(updates.get("ask-1")).toEqual([
      expect.objectContaining({ status: "answered", answer: "onsite", answeredInChat: true }),
    ]);
  });

  it("leaves a send card waiting for its press and a secret card closed to chat text", async () => {
    const send = { ...card, status: "pending", approvalEffectId: "effect-1" };
    const secret = { kind: "ask", text: "Code", input: "secret", status: "pending" };
    const { prisma, updates } = waitingClient([
      { id: "send-1", blocks: [send] },
      { id: "secret-1", blocks: [secret] },
    ]);
    await expect(
      recordTypedCardAnswers(prisma, key, { text: "go ahead", toolCallIds: ["ask-city"] }),
    ).resolves.toBeNull();
    expect(updates.size).toBe(0);
  });
});
