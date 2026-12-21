import { createHash } from "node:crypto";
import type { RealtimeFanout } from "../ports/index.js";
import type { MessageBlock } from "@rakazo/contracts";
import { ProductEventSchema, RunCompletedPayloadSchema, RunTimingSchema } from "@rakazo/contracts";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import {
  answerRunInput,
  appendEvent,
  appendEventsInTransaction,
  clearThread,
  createThreadEvents,
  completedRunSummary,
  finalizeComputerControlRelease,
  followSidebar,
  followThreadEvents,
  MAX_PENDING_TRANSIENTS,
  pauseRunForInput,
  pauseRunForTakeover,
  publishTransientThreadEvent,
  queueTransient,
  sendUserMessage,
} from "./events.js";
import { RunHistoryWriteError } from "../../db/src/messages.js";
import * as searchProgress from "../search/recruiting-request-progress.js";
import { IsolationError } from "../../db/src/scope.js";

// These in-memory role fixtures have no sourcing requests. The PostgreSQL suites exercise resumption.
vi.spyOn(searchProgress, "continueChangedRoleDiscovery").mockResolvedValue(undefined);

afterEach(() => {
  installLogger(createLogger({ service: "rakazo-test", level: "off", sinks: [] }));
});

class TestFanout implements RealtimeFanout {
  subscriber: ((payload: string) => void) | undefined;
  unsubscribed = false;

  describe() {
    return {
      id: "test",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { distributed: false, push: true },
    };
  }

  async publish(_topic: string, payload: string) {
    this.subscriber?.(payload);
  }

  async subscribe(_topic: string, subscriber: (payload: string) => void) {
    this.subscriber = subscriber;
    return async () => {
      this.unsubscribed = true;
      this.subscriber = undefined;
    };
  }

  async close() {}
}

function event(seq: number) {
  return {
    id: `event-${seq}`,
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    seq,
    type: "run.started",
    payload: {},
    runId: null,
    createdAt: new Date("2026-08-15T12:00:00.000Z"),
  };
}

/** Inputs submitSessionInput wrote, read from the values of its one statement. */
function sessionInputs(queryRaw: ReturnType<typeof vi.fn>) {
  return queryRaw.mock.calls
    .filter(
      ([strings]) =>
        Array.isArray(strings) && strings.join("?").includes("INSERT INTO session_inputs"),
    )
    .map(([, ...values]) => ({
      sessionId: values[0],
      kind: values[3],
      messageId: values[4],
      payload: JSON.parse(String(values[5])),
      trigger: values[6],
    }));
}

async function approvalFixtureQuery(sql: TemplateStringsArray, ..._values: unknown[]) {
  const query = sql.join("");
  if (query.includes("SELECT newer.id FROM session_inputs") || query.includes("WITH received AS"))
    return [];
  return [{ id: "thread-1" }];
}

function ordinaryAnswerFixture(
  blocks: MessageBlock[] = [{ kind: "ask", text: "Which city?", status: "pending" }],
) {
  const run = {
    id: "run-1",
    status: "waiting_input",
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    userId: "user-1",
    trigger: "user",
    checkpoint: null,
  };
  const rows: Array<{
    id: string;
    threadId: string;
    role: string;
    botId: string | null;
    runId: string;
    blocks: MessageBlock[];
    externalTranscriptFor?: object | null;
  }> = [
    { id: "ask-card", threadId: "thread-1", role: "bot", botId: "bot-1", runId: "run-1", blocks },
  ];
  const tx = {
    $queryRaw: vi.fn(approvalFixtureQuery),
    conversationSession: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    run: {
      findFirst: vi.fn(async () => (run.status === "waiting_input" ? run : null)),
      findUnique: vi.fn(async () => run),
      updateMany: vi.fn(async () => {
        if (run.status !== "waiting_input") return { count: 0 };
        run.status = "queued";
        return { count: 1 };
      }),
    },
    message: {
      findFirst: vi.fn(
        async ({ where }: { where: { id: string; threadId?: string } }) =>
          rows.find(
            (row) => row.id === where.id && (!where.threadId || row.threadId === where.threadId),
          ) ?? null,
      ),
      findMany: vi.fn(async () => rows.filter((row) => row.role === "bot")),
      create: vi.fn(
        async ({
          data,
        }: {
          data: {
            threadId: string;
            role: string;
            botId?: string;
            runId: string;
            blocks: MessageBlock[];
          };
        }) => {
          const row = { ...data, id: "created-human", botId: data.botId ?? null };
          rows.push(row);
          return row;
        },
      ),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: { blocks: MessageBlock[] } }) =>
          Object.assign(rows.find((row) => row.id === where.id)!, data),
      ),
    },
    thread: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({ activeRecruitingRoleId: null }),
      update: vi.fn().mockResolvedValue({ nextMessageSeq: 3, nextEventSeq: 4 }),
    },
    event: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...event(3),
        ...data,
      })),
    },
  };
  const prisma = appendClient({
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  });
  const input = {
    spaceId: "workspace-1",
    threadId: "thread-1",
    runId: "run-1",
    messageId: "ask-card",
    answeredByUserId: "user-1",
    answer: "Paris",
  };
  return { tx, prisma, input, rows, run };
}

it("requires the owner's verified OAuth on the original expired or deferred card and resumes its exact draft", async () => {
  const drafts = [{ to: ["wei@example.test"], subject: "An opportunity", body: "Hi Wei!\nAlex" }];
  for (const status of ["expired", "answered"] as const) {
    const f = ordinaryAnswerFixture([
      {
        kind: "ask",
        text: "Connect Gmail",
        status,
        ...(status === "answered" ? { answer: "not_connected" } : {}),
        toolCallId: "original-connect",
        connection: { serverId: "gmail", name: "Gmail", reason: "Email Wei", drafts },
      },
    ]);
    const server = {
      id: "gmail",
      name: "Gmail",
      slug: "gmail",
      endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      transport: "streamable_http",
      secretId: null as string | null,
    };
    Object.assign(f.tx, {
      mcpServer: { findFirst: vi.fn(async () => server) },
      botMcpServer: { findFirst: vi.fn(async () => ({ id: "assigned" })) },
    });
    const input = { ...f.input, answer: "connected" };
    expect(
      await answerRunInput(f.prisma, { ...input, answeredByUserId: "another-recruiter" }),
    ).toBe(false);
    expect(await answerRunInput(f.prisma, input)).toBe(false);
    server.secretId = "verified-secret";
    expect(await answerRunInput(f.prisma, input)).toBe(true);
    expect(f.rows[0]!.blocks[0]).toMatchObject({ status: "answered", answer: "connected" });
    expect(sessionInputs(f.tx.$queryRaw)).toContainEqual(
      expect.objectContaining({
        kind: "cardAnswer",
        payload: expect.objectContaining({
          toolCallId: "original-connect",
          result: { app: "Gmail", connected: true, drafts },
        }),
      }),
    );
    expect(await answerRunInput(f.prisma, input)).toBe(false);
  }
});

const persistedApprovalRequest = [
  "__rakazoCatalogTool",
  "direct",
  {
    route: {
      toolName: "destination.write",
      resourceRevision: 2,
      resourceId: "server-synthetic",
      connectorId: "mcp",
    },
    args: {
      text: "synthetic-private-request",
      rows: [{ value: null, id: "row-synthetic" }],
    },
  },
];

function approvalAnswerFixture(request: unknown = persistedApprovalRequest) {
  const f = ordinaryAnswerFixture([
    { kind: "text", text: "Review this action" },
    {
      kind: "ask",
      approvalEffectId: "effect-1",
      text: "Write [redacted] to destination?",
      status: "pending",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow" },
        { id: "deny", label: "Deny" },
      ],
    },
  ]);
  const effect = {
    id: "effect-1",
    spaceId: f.input.spaceId,
    runId: f.input.runId,
    status: "intended",
    kind: "destination.write",
    request,
  };
  let seq = 10;
  f.tx.thread.update.mockImplementation(async () => ({
    nextEventSeq: ++seq,
    nextMessageSeq: 3,
  }));
  const tx = {
    ...f.tx,
    externalEffect: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async ({ where }: { where: Record<string, string> }) =>
        Object.entries(where).every(([key, value]) => effect[key as keyof typeof effect] === value)
          ? effect
          : null,
      ),
      update: vi.fn(async ({ data }: { data: { status: string } }) => Object.assign(effect, data)),
    },
    actionApprovalRule: { upsert: vi.fn().mockResolvedValue({ id: "rule-synthetic" }) },
  };
  const prisma = appendClient({
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  });
  const fanout = new TestFanout();
  const publish = vi.spyOn(fanout, "publish");
  return { ...f, tx, prisma, effect, fanout, publish };
}

/**
 * A client mock whose single-statement event append runs the statement's steps (run check,
 * sequence bump, insert) against the given transaction mock, through its $transaction.
 */
function appendClient(client: { $transaction: (...args: never[]) => unknown }): PrismaClient {
  type AppendTx = {
    thread: { update: (args: unknown) => Promise<{ nextEventSeq: number; userId?: string }> };
    run?: { findUnique: (args: unknown) => Promise<{ status: string } | null> };
    event: {
      create: (args: { data: Record<string, unknown> }) => Promise<Record<string, unknown>>;
    };
  };
  const transaction = client.$transaction as unknown as (
    callback: (tx: AppendTx) => Promise<unknown>,
  ) => Promise<unknown>;
  return {
    ...client,
    $queryRaw: (_strings: TemplateStringsArray, ...values: unknown[]) =>
      transaction(async (tx) => {
        const [
          runId,
          cancelledOnly,
          ,
          ,
          allowCancelled,
          threadId,
          ,
          spaceId,
          ,
          botId,
          type,
          payload,
        ] = values as [
          string | null,
          boolean,
          unknown,
          unknown,
          boolean,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        const run = runId
          ? await tx.run?.findUnique({ where: { id: runId }, select: { status: true } })
          : null;
        const ok =
          runId === null ||
          (cancelledOnly
            ? run?.status === "cancelled"
            : Boolean(run) && (run!.status !== "cancelled" || allowCancelled));
        if (!ok) return [{ runOk: false }];
        const thread = await tx.thread.update({
          where: { id: threadId },
          data: { nextEventSeq: { increment: 1 } },
          select: { nextEventSeq: true, userId: true },
        });
        const created = await tx.event.create({
          data: {
            spaceId,
            threadId,
            botId,
            seq: thread.nextEventSeq - 1,
            type,
            payload: JSON.parse(payload),
            runId: runId ?? undefined,
          },
        });
        return [{ createdAt: new Date(0), ...created, userId: thread.userId ?? null, runOk: true }];
      }),
  } as unknown as PrismaClient;
}

describe("native approval answer provenance", () => {
  function replyAnswerFixture() {
    const request = [
      "__rakazoCatalogTool",
      "direct",
      {
        route: {
          connectorId: "mcp",
          resourceId: "mail",
          resourceRevision: 1,
          toolName: "reply_to_email",
        },
        args: {
          reply_to_uuid: "original-email",
          eaccount: "sender@example.test",
          to: "candidate@example.test",
          subject: "Re: Original",
          body_text: "Original draft",
          body_html: "<p>Original draft</p>",
          skip_validation: false,
        },
      },
    ];
    const f = approvalAnswerFixture(request);
    const ask = f.rows[0]!.blocks[1]!;
    if (ask.kind !== "ask") throw new Error("Missing approval");
    ask.actions = [
      { id: "allow", label: "Send" },
      { id: "deny", label: "Discard" },
    ];
    ask.mailReply = {
      from: "sender@example.test",
      to: ["candidate@example.test"],
      cc: [],
      bcc: [],
      subject: "Re: Original",
      body: "Original draft",
      inReplyTo: {
        sourceId: "mail",
        emailId: "original-email",
        threadId: "original-thread",
        subject: "Original",
        sender: "candidate@example.test",
      },
      status: "needs_approval",
      sentAt: null,
    };
    return f;
  }
  it("saves a Send edit on the original effect and binds its exact effective request hash once", async () => {
    const f = replyAnswerFixture();
    const answer = { action: "send" as const, body: "Edited sentence", cc: ["copy@example.test"] };
    expect(await answerRunInput(f.prisma, { ...f.input, answer })).toBe(true);
    expect(f.effect.id).toBe("effect-1");
    expect(f.effect.request).toMatchObject([
      "__rakazoCatalogTool",
      "direct",
      {
        args: {
          body_text: "Edited sentence",
          cc_address_email_list: "copy@example.test",
          eaccount: "sender@example.test",
          to: "candidate@example.test",
          reply_to_uuid: "original-email",
        },
      },
    ]);
    expect(
      ((f.effect.request as unknown[])[2] as { args: Record<string, unknown> }).args,
    ).not.toHaveProperty("body_html");
    expect(f.effect.status).toBe("approved");
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]!.blocks[1]).toMatchObject({
      mailReply: { body: "Edited sentence", cc: ["copy@example.test"], status: "sending" },
    });
    expect(f.tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "effect.approval.answered",
          payload: expect.objectContaining({
            effectId: "effect-1",
            answer: "allow",
            requestHash: createHash("sha256")
              .update(stableJsonValue(f.effect.request))
              .digest("hex"),
          }),
        }),
      }),
    );
    expect(await answerRunInput(f.prisma, { ...f.input, answer })).toBe(false);
  });
  it.each(["allow", "always"])(
    "a reply card cannot be sent by a plain %s answer",
    async (answer) => {
      const f = replyAnswerFixture();
      expect(await answerRunInput(f.prisma, { ...f.input, answer })).toBe(false);
      expect(f.effect.status).toBe("intended");
    },
  );
  it.each([true, false])(
    "rebinds only the exact unchanged scheduling confirmation on edited Send: %s",
    async (matches) => {
      const f = replyAnswerFixture();
      const hash = (value: unknown) =>
        createHash("sha256").update(stableJsonValue(value)).digest("hex");
      const previousHash = hash(f.effect.request);
      const evidence = {
        kind: "recruiting_scheduling",
        version: 1,
        planId: "plan-1",
        operation: "confirm",
        requestHash: previousHash,
        planHash: "a".repeat(64),
        bookingEffectId: "booking-1",
      };
      Object.assign(f.effect, { result: { schedulingApprovalEvidence: evidence } });
      const ask = f.rows[0]!.blocks[1]!;
      if (ask.kind !== "ask") throw new Error("Missing approval");
      ask.approvalEvidenceHash = hash(evidence);
      f.tx.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) =>
        sql.join("").includes("UPDATE external_effects plan")
          ? matches
            ? [{ id: "plan-1" }]
            : []
          : approvalFixtureQuery(sql),
      );
      const answered = answerRunInput(f.prisma, {
        ...f.input,
        answer: { action: "send", body: "Edited confirmation", cc: ["copy@example.test"] },
      });
      if (matches) {
        expect(await answered).toBe(true);
        expect(f.effect.status).toBe("approved");
      } else {
        await expect(answered).rejects.toThrow("The bound scheduling confirmation changed");
        expect(f.tx.externalEffect.update).not.toHaveBeenCalled();
      }
      const update = f.tx.$queryRaw.mock.calls.find(([sql]) =>
        sql.join("").includes("UPDATE external_effects plan"),
      )!;
      expect(update[0].join("")).toContain('owner."threadId"=');
      expect(update[0].join("")).toContain('owner."userId"=');
      expect(update[0].join("")).toContain("plan.result->>'confirmationEffectId'=");
      expect(update[0].join("")).toContain("plan.result->>'bookingEffectId'=");
      expect(update[0].join("")).toContain("plan.request->>'mailSourceRevision'=");
      expect(update[0].join("")).toContain(
        "plan.request->'input'->'originalEmail'->>'providerMessageId'=",
      );
      expect(update.slice(1)).toEqual([
        expect.any(String),
        "plan-1",
        "workspace-1",
        "workspace-1",
        "user-1",
        "thread-1",
        "effect-1",
        "booking-1",
        previousHash,
        "mail",
        "1",
        "original-email",
      ]);
      if (matches) expect(update[1]).toBe(hash(f.effect.request));
    },
  );
  it("discard keeps the original message and marks the same effect denied", async () => {
    const f = replyAnswerFixture();
    expect(await answerRunInput(f.prisma, { ...f.input, answer: "deny" })).toBe(true);
    expect(f.effect.status).toBe("denied");
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]!.blocks[1]).toMatchObject({ mailReply: { status: "discarded" } });
  });
  it.each(["valid", "changed-plan", "changed-request", "missing-hash", "missing-booking"])(
    "binds specific scheduling evidence: %s",
    async (mode) => {
      const f = approvalAnswerFixture();
      const hash = (value: unknown) =>
        createHash("sha256").update(stableJsonValue(value)).digest("hex");
      const evidence = {
        kind: "recruiting_scheduling",
        version: 1,
        planId: "plan-1",
        operation: "confirm",
        requestHash: hash(f.effect.request),
        planHash: "a".repeat(64),
        bookingEffectId: "booking-1" as string | null,
      };
      const ask = f.rows[0]!.blocks[1]!;
      if (ask.kind !== "ask") throw new Error("missing ask");
      if (mode !== "missing-hash") ask.approvalEvidenceHash = hash(evidence);
      if (mode === "changed-plan") evidence.planId = "different";
      if (mode === "changed-request") evidence.requestHash = "b".repeat(64);
      if (mode === "missing-booking") evidence.bookingEffectId = null;
      Object.assign(f.effect, { result: { schedulingApprovalEvidence: evidence } });
      expect(await answerRunInput(f.prisma, { ...f.input, answer: "allow" })).toBe(
        mode === "valid",
      );
      if (mode !== "valid") expect(f.tx.externalEffect.update).not.toHaveBeenCalled();
    },
  );

  it.each(["allow", "always"])(
    "refuses %s on a waiting card of the retired recruiting approval step, which can still be declined",
    async (answer) => {
      const f = approvalAnswerFixture({ stage: "brief", roleId: "role" });
      f.effect.kind = "recruiting_request_approval";
      await expect(answerRunInput(f.prisma, { ...f.input, answer })).resolves.toBe(false);
      expect(f.tx.externalEffect.update).not.toHaveBeenCalled();
      expect(f.tx.actionApprovalRule.upsert).not.toHaveBeenCalled();
      await expect(answerRunInput(f.prisma, { ...f.input, answer: "deny" })).resolves.toBe(true);
      expect(f.effect.status).toBe("denied");
    },
  );

  it("hashes persisted plain JSON canonically rather than the redacted card or property order", async () => {
    const request = { z: [2, { b: false, a: null }], a: "synthetic-private-request" };
    const canonical = '{"a":"synthetic-private-request","z":[2,{"a":null,"b":false}]}';
    const f = approvalAnswerFixture(request);
    await expect(answerRunInput(f.prisma, { ...f.input, answer: "allow" })).resolves.toBe(true);
    expect(f.tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "effect.approval.answered",
        payload: expect.objectContaining({
          requestHash: createHash("sha256").update(canonical).digest("hex"),
        }),
      }),
    });
    expect(createHash("sha256").update(JSON.stringify(request)).digest("hex")).not.toBe(
      createHash("sha256").update(canonical).digest("hex"),
    );
  });

  it.each([
    ["id", "different-effect"],
    ["spaceId", "different-space"],
    ["runId", "different-run"],
    ["status", "approved"],
  ])("writes no proof when the persisted effect has a mismatched %s", async (key, value) => {
    const f = approvalAnswerFixture();
    Object.assign(f.effect, { [key]: value });
    await expect(answerRunInput(f.prisma, { ...f.input, answer: "allow" }, f.fanout)).resolves.toBe(
      false,
    );
    expect(f.tx.externalEffect.findFirst).toHaveBeenCalledWith({
      where: { id: "effect-1", spaceId: f.input.spaceId, runId: f.input.runId, status: "intended" },
    });
    expect(f.tx.run.updateMany).not.toHaveBeenCalled();
    expect(f.tx.event.create).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });

  // R1: every send card saves its request's hash; a card whose request no longer matches it
  // cannot be approved, and an edited reply's card is rebound to the edited request.
  it.each([
    ["matches", true],
    ["differs", false],
  ])("a send card's saved request hash that %s its effect decides the press", async (_, ok) => {
    const request = { body: "Hello", to: "candidate@example.test" };
    const f = approvalAnswerFixture(request);
    const ask = f.rows[0]!.blocks[1]!;
    if (ask.kind !== "ask") throw new Error("Missing approval");
    ask.approvalEvidenceHash = createHash("sha256")
      .update(JSON.stringify(ok ? request : { ...request, body: "Other" }))
      .digest("hex");
    await expect(answerRunInput(f.prisma, { ...f.input, answer: "allow" })).resolves.toBe(ok);
    if (ok) expect(f.effect.status).toBe("approved");
    else expect(f.tx.externalEffect.update).not.toHaveBeenCalled();
  });

  it("writes no proof for an absent effect", async () => {
    const f = approvalAnswerFixture();
    f.tx.externalEffect.findFirst.mockResolvedValue(null);
    await expect(answerRunInput(f.prisma, { ...f.input, answer: "allow" }, f.fanout)).resolves.toBe(
      false,
    );
    expect(f.tx.event.create).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });

  it("writes no proof for an unoffered answer", async () => {
    const f = approvalAnswerFixture();
    await expect(
      answerRunInput(f.prisma, { ...f.input, answer: "accept" }, f.fanout),
    ).resolves.toBe(false);
    expect(f.tx.externalEffect.findFirst).not.toHaveBeenCalled();
    expect(f.tx.event.create).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });

  it("writes no proof when a teammate tries to always-allow for the run owner", async () => {
    const f = approvalAnswerFixture();
    await expect(
      answerRunInput(
        f.prisma,
        { ...f.input, answer: "always", answeredByUserId: "teammate-approver" },
        f.fanout,
      ),
    ).resolves.toBe(false);
    expect(f.tx.run.updateMany).not.toHaveBeenCalled();
    expect(f.tx.actionApprovalRule.upsert).not.toHaveBeenCalled();
    expect(f.tx.event.create).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });

  it("rejects the answer call and publishes nothing when appending its proof fails", async () => {
    const f = approvalAnswerFixture();
    f.tx.event.create.mockImplementation(async ({ data }) => {
      if (data.type === "effect.approval.answered") throw new Error("proof append failed");
      return { ...event(10), ...data };
    });
    await expect(
      answerRunInput(f.prisma, { ...f.input, answer: "allow" }, f.fanout),
    ).rejects.toThrow("proof append failed");
    expect(f.tx.event.create).toHaveBeenCalledTimes(2);
    expect(f.publish).not.toHaveBeenCalled();
  });

  it("validates an exact approval proof payload without raw requests or application timestamps", () => {
    const payload = {
      effectId: "effect-1",
      messageId: "ask-card",
      askIndex: 1,
      answeredByUserId: "teammate-approver",
      answer: "allow",
      requestHash: "a".repeat(64),
    };
    const proof = {
      ...event(11),
      runId: "run-1",
      createdAt: event(11).createdAt.toISOString(),
      type: "effect.approval.answered",
      payload,
    };
    expect(ProductEventSchema.safeParse(proof).success).toBe(true);
    for (const invalid of [
      {},
      { ...payload, effectId: "" },
      { ...payload, messageId: "" },
      { ...payload, askIndex: -1 },
      { ...payload, askIndex: 0.5 },
      { ...payload, answeredByUserId: "" },
      { ...payload, answer: "unoffered" },
      { ...payload, requestHash: "wrong" },
      { ...payload, request: persistedApprovalRequest },
      { ...payload, approvedAt: proof.createdAt },
    ]) {
      expect(ProductEventSchema.safeParse({ ...proof, payload: invalid }).success).toBe(false);
    }
  });
});

describe("ordinary native Ask answer provenance", () => {
  it("does not turn a structured form response into approval or secret input", async () => {
    for (const block of [
      {
        kind: "ask" as const,
        text: "Approve?",
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow" },
          { id: "deny", label: "Deny" },
        ],
      },
      { kind: "ask" as const, text: "Code?", input: "secret" as const },
    ]) {
      const f = ordinaryAnswerFixture([block]);
      const store = vi.fn();
      expect(
        await answerRunInput(
          f.prisma,
          { ...f.input, answer: { action: "accept", content: { decision: "allow" } } },
          undefined,
          { store },
        ),
      ).toBe(false);
      expect(f.tx.run.updateMany).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    }
  });
  it("records the visible selected label as a human message and links the exact answered Ask block", async () => {
    const f = ordinaryAnswerFixture([
      { kind: "text", text: "Choose a location" },
      {
        kind: "ask",
        text: "Which city?",
        toolCallId: "model-ask-city",
        status: "pending",
        actions: [
          { id: "one", label: "Paris" },
          { id: "two", label: "Berlin" },
        ],
      },
    ]);
    await expect(answerRunInput(f.prisma, { ...f.input, answer: "one" })).resolves.toBe(true);
    expect(sessionInputs(f.tx.$queryRaw)).toMatchObject([
      {
        kind: "cardAnswer",
        payload: { toolCallId: "model-ask-city", result: { answer: "Paris" } },
      },
    ]);
    expect(f.rows.find((row) => row.id === "created-human")).toMatchObject({
      role: "user",
      botId: null,
      runId: "run-1",
      blocks: [{ kind: "text", text: "Paris" }],
    });
    expect(f.tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        botId: "bot-1",
        type: "thread.choice",
        payload: {
          messageId: "ask-card",
          askIndex: 1,
          answerMessageId: "created-human",
          answeredByUserId: "user-1",
        },
      }),
    });
    await expect(answerRunInput(f.prisma, f.input)).resolves.toBe(false);
    expect(f.tx.message.create).toHaveBeenCalledOnce();
  });

  it.each([" ", "\n\t"])("rejects an ordinary blank-only answer %j", async (answer) => {
    const f = ordinaryAnswerFixture();
    expect(await answerRunInput(f.prisma, { ...f.input, answer })).toBe(false);
    expect(f.tx.run.updateMany).not.toHaveBeenCalled();
    expect(f.tx.message.create).not.toHaveBeenCalled();
  });

  it.each(["", "missing-message"])(
    "rejects an unavailable supplied answer message %j",
    async (answerMessageId) => {
      const f = ordinaryAnswerFixture();
      await expect(answerRunInput(f.prisma, { ...f.input, answerMessageId })).resolves.toBe(false);
      expect(f.tx.run.updateMany).not.toHaveBeenCalled();
      expect(f.tx.message.create).not.toHaveBeenCalled();
      expect(f.tx.event.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    { threadId: "foreign-thread" },
    { role: "bot" },
    { botId: "peer-bot" },
    { externalTranscriptFor: { id: "external-message" } },
    { blocks: [{ kind: "text", text: "Different answer" }] },
    {
      blocks: [
        { kind: "bot_message_received", fromBotId: "peer", fromBotName: "Peer", text: "Paris" },
      ],
    },
  ])("rejects a supplied answer message with invalid native provenance %j", async (invalid) => {
    const f = ordinaryAnswerFixture();
    f.rows.push({
      id: "composer-human",
      threadId: "thread-1",
      role: "user",
      botId: null,
      runId: "primary-run",
      blocks: [{ kind: "text", text: "Paris" }],
      externalTranscriptFor: null,
      ...invalid,
    } as (typeof f.rows)[number]);
    await expect(
      answerRunInput(f.prisma, { ...f.input, answerMessageId: "composer-human" }),
    ).resolves.toBe(false);
    expect(f.tx.run.updateMany).not.toHaveBeenCalled();
    expect(f.tx.message.create).not.toHaveBeenCalled();
    expect(f.tx.message.update).not.toHaveBeenCalled();
    expect(f.tx.event.create).not.toHaveBeenCalled();
  });
});

describe("completedRunSummary", () => {
  it("summarizes active time and finished steps by category for run.completed", () => {
    const blocks = [
      { kind: "steps" as const, steps: [{ label: "Recruiting candidates", count: 2 }] },
      { kind: "text" as const, text: "Checked." },
      {
        kind: "steps" as const,
        steps: [
          { label: "recruiting_shortlist", count: 1 },
          { label: "Shell exec", count: 1 },
        ],
      },
    ];
    expect(
      completedRunSummary(
        blocks,
        new Date("2026-09-01T12:00:00.000Z"),
        new Date("2026-09-01T12:01:43.000Z"),
      ),
    ).toEqual({
      startedAt: "2026-09-01T12:00:00.000Z",
      activeMs: 103_000,
      steps: [
        { category: "candidates", count: 3 },
        { category: "working", count: 1 },
      ],
    });
    expect(completedRunSummary([], null, new Date())).toEqual({ steps: [] });
  });

  it("adds activeSince and resumedAt to the run.completed summary", () => {
    const completedAt = new Date("2026-09-01T12:01:43.000Z");
    const timing = {
      activeSince: "2026-09-01T12:00:30.000Z",
      resumedAt: "2026-09-01T12:00:30.000Z",
    };
    const summary = completedRunSummary(
      [],
      new Date("2026-09-01T12:00:00.000Z"),
      completedAt,
      timing,
    );
    expect(summary).toMatchObject(timing);
    expect(RunCompletedPayloadSchema.safeParse(summary).success).toBe(true);
    const fresh = { activeSince: "2026-09-01T12:00:00.000Z", resumedAt: null };
    expect(completedRunSummary([], null, completedAt, fresh)).toEqual({ steps: [], ...fresh });
    expect(RunTimingSchema.safeParse({ ...fresh, text: "x" }).success).toBe(true);
  });
});

describe("queueTransient", () => {
  const progress = (payload: Record<string, unknown>) => ({
    id: "live",
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    runId: "run-1",
    seq: 0,
    type: "thread.progress" as const,
    createdAt: new Date(0).toISOString(),
    payload,
  });

  it("stays bounded for a slow reader and keeps streamed text whole", () => {
    const queue = [progress({ text: "Hel", streaming: true })];
    for (let index = 2; index < MAX_PENDING_TRANSIENTS; index += 1) {
      queue.push(progress({ text: "Searching", activity: true }));
    }
    queue.push(progress({ text: "Saved", streaming: true }));
    queueTransient(queue, progress({ delta: "lo", streaming: true }));
    queueTransient(queue, progress({ delta: "!", streaming: true }));

    expect(queue).toHaveLength(MAX_PENDING_TRANSIENTS);
    expect(queue.at(-1)?.payload.text).toBe("Savedlo!");
  });

  it("replaces the oldest preview when the new event cannot be merged", () => {
    const queue = Array.from({ length: MAX_PENDING_TRANSIENTS }, (_, index) =>
      progress({ text: `step ${index}`, activity: true }),
    );
    queueTransient(queue, progress({ text: "latest", activity: true }));

    expect(queue).toHaveLength(MAX_PENDING_TRANSIENTS);
    expect(queue[0]?.payload.text).toBe("step 1");
    expect(queue.at(-1)?.payload.text).toBe("latest");
  });
});

describe("followThreadEvents", () => {
  it("replays a stored handoff edit on the original message without a second run finalizer", async () => {
    const history = ["created", "updated"].map((action, seq) => ({
      ...event(seq),
      type: `thread.message.${action}`,
      runId: seq ? "teammate" : "main",
      payload: { messageId: "answer", role: "bot", blocks: [{ kind: "text", text: action }] },
    }));
    const events = createThreadEvents({
      event: { findMany: async () => history },
    } as unknown as PrismaClient);
    expect(events).not.toHaveProperty("finalizeRun");
    const stream = events.follow("thread-1", -1, new AbortController().signal);
    for (const { type, runId, payload } of history) {
      await expect(stream.next()).resolves.toMatchObject({ value: { type, runId, payload } });
    }
    await stream.return(undefined);
  });

  it("does not lose a notification that arrives while querying", async () => {
    const fanout = new TestFanout();
    const findMany = vi
      .fn()
      .mockImplementationOnce(async () => {
        await fanout.publish("thread:thread-1", "wake");
        return [];
      })
      .mockResolvedValueOnce([event(0)])
      .mockResolvedValue([]);
    const prisma = { event: { findMany } } as unknown as PrismaClient;
    const abort = new AbortController();
    const stream = followThreadEvents(prisma, "thread-1", -1, fanout, abort.signal, 10_000);

    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 0 }, done: false });
    expect(findMany).toHaveBeenCalledTimes(2);
    abort.abort();
    await stream.return(undefined);
    expect(fanout.unsubscribed).toBe(true);
  });

  it("periodically catches up when a signal is missed", async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([event(0)]);
    const prisma = { event: { findMany } } as unknown as PrismaClient;
    const abort = new AbortController();
    const stream = followThreadEvents(prisma, "thread-1", -1, undefined, abort.signal, 1);

    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 0 }, done: false });
    abort.abort();
    await stream.return(undefined);
  });

  it("yields transient events after the durable ones they arrived with, stamped with the cursor", async () => {
    const fanout = new TestFanout();
    const findMany = vi
      .fn()
      .mockImplementationOnce(async () => {
        await publishTransientThreadEvent(
          appendClient({ $transaction: vi.fn() }),
          {
            spaceId: "workspace-1",
            threadId: "thread-1",
            botId: "bot-1",
            runId: "run-1",
            type: "thread.progress",
            payload: { delta: "hel", streaming: true },
          },
          fanout,
        );
        await fanout.publish(
          "thread:other",
          JSON.stringify({ transient: { ...event(9), threadId: "other" } }),
        );
        return [event(3)];
      })
      .mockResolvedValueOnce([event(4)])
      .mockResolvedValue([]);
    const prisma = { event: { findMany } } as unknown as PrismaClient;
    const abort = new AbortController();
    const stream = followThreadEvents(prisma, "thread-1", 2, fanout, abort.signal, 10_000);

    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 3 } });
    const transient = (await stream.next()).value;
    expect(transient).toMatchObject({
      type: "thread.progress",
      threadId: "thread-1",
      runId: "run-1",
      seq: 3,
      payload: { delta: "hel", streaming: true },
    });
    expect(ProductEventSchema.safeParse(transient).success).toBe(true);
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 4 } });
    expect(findMany).toHaveBeenCalledTimes(2);
    abort.abort();
    await stream.return(undefined);
  });
});

describe("publishTransientThreadEvent", () => {
  const progress = {
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    runId: "run-1",
    type: "thread.progress" as const,
    payload: { delta: "x", streaming: true },
  };

  it("sends the event over realtime with seq 0 and never writes it to the events table", async () => {
    const fanout = new TestFanout();
    const received: string[] = [];
    await fanout.subscribe("thread:thread-1", (payload) => received.push(payload));
    const transaction = vi.fn();
    await publishTransientThreadEvent(
      appendClient({ $transaction: transaction }),
      progress,
      fanout,
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]!)).toMatchObject({
      transient: { ...progress, seq: 0, id: expect.any(String), createdAt: expect.any(String) },
    });
  });

  it("falls back to the durable event when the signal is too large for NOTIFY", async () => {
    const fanout = new TestFanout();
    const published: string[] = [];
    fanout.publish = async (_topic, payload) => {
      published.push(payload);
      if (Buffer.byteLength(payload, "utf8") > 7_900) throw new Error("payload too large");
    };
    let nextEventSeq = 0;
    const tx = {
      thread: { update: vi.fn(async () => ({ nextEventSeq: ++nextEventSeq })) },
      run: { findUnique: vi.fn(async () => ({ status: "running", startedAt: null })) },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> & { seq: number } }) => ({
          ...event(data.seq),
          ...data,
        })),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
        callback(tx),
      ),
    });
    const large = { ...progress, payload: { delta: "y".repeat(9_000), streaming: true } };
    await publishTransientThreadEvent(prisma, large, fanout);
    expect(tx.event.create).toHaveBeenCalledTimes(1);
    expect(tx.event.create.mock.calls[0]![0].data).toMatchObject({
      type: "thread.progress",
      seq: 0,
    });
    // The failed transient signal, then the durable cursor notification.
    expect(published).toHaveLength(2);
    expect(JSON.parse(published[1]!)).toEqual({ cursor: 0 });
  });

  it("stores the event durably when no push fanout exists", async () => {
    const tx = {
      thread: { update: vi.fn(async () => ({ nextEventSeq: 1 })) },
      run: { findUnique: vi.fn(async () => ({ status: "running", startedAt: null })) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number } }) => ({ ...event(data.seq) })),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
        callback(tx),
      ),
    });
    await publishTransientThreadEvent(prisma, progress, undefined);
    expect(tx.event.create).toHaveBeenCalledTimes(1);
  });
});

describe("finalizeComputerControlRelease", () => {
  it("clears the matching lease and appends its release event in one transaction", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          computerId: "computer-1",
          thread: { id: "thread-1" },
        }),
      },
      run: {
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn().mockResolvedValue({
          ...event(7),
          type: "computer.takeover.released",
          payload: { holder: "none", leaseId: "lease-1", reason: "expired" },
        }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeComputerControlRelease(
        prisma,
        {
          spaceId: "workspace-1",
          computerId: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          leaseId: "lease-1",
          holder: "none",
          reason: "expired",
        },
        fanout,
      ),
    ).resolves.toEqual({ runId: "run-1" });

    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        spaceId: "workspace-1",
        controlBotId: "bot-1",
        controlLeaseId: "lease-1",
        controlRunId: "run-1",
      },
      data: {
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: null,
      },
    });
    expect(tx.run.updateMany).toHaveBeenCalledWith({
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        status: "waiting_takeover",
      },
      data: { status: "queued", checkpoint: "takeover-skipped" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "computer.takeover.released",
          runId: "run-1",
          payload: { holder: "none", leaseId: "lease-1", reason: "expired" },
        }),
      }),
    );
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 7 }));
  });

  it("stamps a takeover checkpoint on a steered running run without clearing its lease", async () => {
    const tx = {
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          computerId: "computer-1",
          thread: { id: "thread-1" },
        }),
      },
      run: {
        findUnique: vi.fn().mockResolvedValue({ status: "running" }),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn().mockResolvedValue({
          ...event(7),
          type: "computer.takeover.released",
          payload: { holder: "bot", leaseId: "lease-1", reason: "released" },
        }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeComputerControlRelease(prisma, {
        spaceId: "workspace-1",
        computerId: "computer-1",
        botId: "bot-1",
        runId: "run-1",
        leaseId: "lease-1",
        holder: "bot",
        reason: "released",
      }),
    ).resolves.toEqual({ runId: "run-1" });

    expect(tx.run.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        status: "waiting_takeover",
      },
      data: { status: "queued", checkpoint: "takeover" },
    });
    expect(tx.run.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        status: { in: ["leased", "running"] },
      },
      data: { checkpoint: "takeover" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "computer.takeover.released",
          runId: "run-1",
        }),
      }),
    );
  });

  it("clears the lease even if its controlling bot was deleted", async () => {
    const tx = {
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      bot: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeComputerControlRelease(prisma, {
        spaceId: "workspace-1",
        computerId: "computer-1",
        botId: "deleted-bot",
        runId: null,
        leaseId: "lease-1",
        holder: "none",
        reason: "expired",
      }),
    ).resolves.toEqual({ runId: null });

    expect(tx.computer.updateMany).toHaveBeenCalledOnce();
  });
});

describe("pauseRunForInput", () => {
  function pendingApprovalFixture() {
    const run = {
      id: "run-1",
      spaceId: "workspace-1",
      threadId: "thread-1",
      botId: "bot-1",
      status: "running",
      checkpoint: "original-checkpoint",
    };
    const effect = {
      id: "effect-1",
      runId: run.id,
      spaceId: run.spaceId,
      status: "intended",
      request: { draft: "original" },
    };
    const card = {
      id: "message-1",
      threadId: run.threadId,
      runId: run.id,
      botId: run.botId,
      role: "bot",
      blocks: [
        {
          kind: "ask",
          text: "Approve the original draft",
          approvalEffectId: effect.id,
          status: "pending",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      ],
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: run.threadId }]),
      externalEffect: { findFirst: vi.fn(async () => effect), updateMany: vi.fn() },
      message: {
        findMany: vi.fn(async () => [card]),
        create: vi.fn(async () => ({ id: "new-card" })),
        update: vi.fn(),
      },
      run: {
        updateMany: vi.fn(async ({ where, data }) => {
          if (
            Object.entries(where).some(([key, value]) => {
              return run[key as keyof typeof run] !== value;
            })
          )
            return { count: 0 };
          Object.assign(run, data);
          return { count: 1 };
        }),
        findUnique: vi.fn(async () => run),
      },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 9, nextMessageSeq: 4 })) },
      event: {
        create: vi.fn(async ({ data }) => ({ ...event(data.seq), ...data })),
        deleteMany: vi.fn(async () => ({ count: 1 })),
        findFirst: vi.fn(async () => null as object | null),
      },
    };
    const prisma = appendClient({ $transaction: vi.fn(async (fn) => fn(tx)) });
    const input = {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      blocks: [] as MessageBlock[],
      existingApprovalEffectId: effect.id,
    };
    return { prisma, tx, run, effect, card, input };
  }
  it("reuses an original pending approval card and durably pauses its run", async () => {
    const f = pendingApprovalFixture();
    const original = structuredClone({ card: f.card, effect: f.effect });
    await expect(pauseRunForInput(f.prisma, f.input)).resolves.toBe(true);
    expect(f.run.status).toBe("waiting_input");
    expect(f.run.checkpoint).toBe("original-checkpoint");
    expect({ card: f.card, effect: f.effect }).toEqual(original);
    expect(f.tx.message.create).not.toHaveBeenCalled();
    expect(f.tx.message.update).not.toHaveBeenCalled();
    expect(f.tx.externalEffect.updateMany).not.toHaveBeenCalled();
    expect(f.tx.event.create.mock.calls.map(([input]) => input.data.type)).toEqual([
      "run.waiting_input",
    ]);
    const waitAt = f.tx.run.updateMany.mock.calls[0]![0].data.updatedAt as Date;
    expect(f.tx.event.create.mock.calls[0]![0].data.payload).toMatchObject({
      updatedAt: waitAt.toISOString(),
    });
  });
  it.each([
    "space",
    "thread",
    "bot",
    "effect-run",
    "effect-status",
    "answered",
    "answer-event",
    "card-actions",
  ])("does not reuse a pending approval across the %s boundary", async (boundary) => {
    const f = pendingApprovalFixture();
    if (boundary === "space") f.effect.spaceId = "another-space";
    if (boundary === "thread") f.card.threadId = "another-thread";
    if (boundary === "bot") f.card.botId = "another-bot";
    if (boundary === "effect-run") f.effect.runId = "another-run";
    if (boundary === "effect-status") f.effect.status = "denied";
    if (boundary === "answered") f.card.blocks[0]!.status = "answered";
    if (boundary === "answer-event") f.tx.event.findFirst.mockResolvedValue({ id: "answer" });
    if (boundary === "card-actions")
      f.card.blocks[0]!.actions = [{ id: "continue", label: "Continue" }];
    await expect(pauseRunForInput(f.prisma, f.input)).resolves.toBe(false);
    expect(f.run.status).toBe("running");
    expect(f.tx.message.create).not.toHaveBeenCalled();
    expect(f.tx.message.update).not.toHaveBeenCalled();
    expect(f.tx.externalEffect.updateMany).not.toHaveBeenCalled();
    expect(f.tx.event.create).not.toHaveBeenCalled();
  });
  it("stores the paused run, prompt, and status event in one transaction", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "running",
          createdAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 4 })
          .mockResolvedValueOnce({ nextEventSeq: 8 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: { create: vi.fn().mockResolvedValue({ id: "message-1" }) },
      event: {
        create: vi.fn(
          async ({ data }: { data: { seq: number; type: string; payload: unknown } }) => ({
            ...event(data.seq),
            type: data.type,
          }),
        ),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      pauseRunForInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-1",
          blocks: [{ kind: "ask", text: "Which city?" }],
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          botId: "bot-1",
          runId: "run-1",
          role: "bot",
        }),
      }),
    );
    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "running" }),
        data: {
          status: "waiting_input",
          updatedAt: expect.any(Date),
        },
      }),
    );
    expect(tx.event.create.mock.calls.map(([input]) => input.data.type)).toEqual([
      "thread.message.created",
      "run.waiting_input",
    ]);
    const waitAt = tx.run.updateMany.mock.calls[0]![0].data.updatedAt as Date;
    expect(tx.event.create.mock.calls[1]![0].data.payload).toMatchObject({
      updatedAt: waitAt.toISOString(),
    });
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 8 }));
  });

  it("stores offered choice actions on the run checkpoint for resume", async () => {
    const fanout = new TestFanout();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "running",
          createdAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 4 })
          .mockResolvedValueOnce({ nextEventSeq: 8 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: { create: vi.fn().mockResolvedValue({ id: "message-1" }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      pauseRunForInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-1",
          blocks: [
            {
              kind: "ask",
              text: "Which token?",
              status: "pending",
              actions: [
                { id: "choice-1", label: "use [redacted]" },
                { id: "choice-2", label: "use plain" },
              ],
            },
          ],
          offeredActions: [
            { id: "choice-1", label: "use sk-live-choice-secret" },
            { id: "choice-2", label: "use plain" },
          ],
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          status: "waiting_input",
          updatedAt: expect.any(Date),
          checkpoint: JSON.stringify({
            kind: "choice_ask_v1",
            actions: [
              { id: "choice-1", label: "use sk-live-choice-secret" },
              { id: "choice-2", label: "use plain" },
            ],
          }),
        },
      }),
    );
  });
});

describe("pauseRunForTakeover", () => {
  it("stores the paused run, computer takeover mark, and event in one transaction", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
      },
      computer: {
        findFirst: vi.fn().mockResolvedValue({
          controlHolder: "none",
          controlBotId: null,
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      pauseRunForTakeover(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-1",
          reason: "Sign in",
          computerId: "computer-1",
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "running" }),
        data: {
          status: "waiting_takeover",
          checkpoint: null,
        },
      }),
    );
    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: { id: "computer-1", spaceId: "workspace-1" },
      data: {
        state: "running",
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: "run-1",
      },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "computer.takeover.requested",
          payload: {
            reason: "Sign in",
            takeoverRequested: true,
            retainedControl: false,
          },
        }),
      }),
    );
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 7 }));
  });

  it("keeps an active user control lease and only binds controlRunId", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
      },
      computer: {
        findFirst: vi.fn().mockResolvedValue({
          controlHolder: "user",
          controlBotId: "bot-1",
          controlLeaseId: "lease-1",
          controlLeaseExpiresAt: expiresAt,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      pauseRunForTakeover(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "run-1",
        reason: "Sign in",
        computerId: "computer-1",
      }),
    ).resolves.toBe(true);

    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: { id: "computer-1", spaceId: "workspace-1" },
      data: { state: "running", controlRunId: "run-1" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          payload: expect.objectContaining({ retainedControl: true, takeoverRequested: true }),
        }),
      }),
    );
  });

  it("preserves another bot's active user lease without binding this run to it", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "computer-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
      },
      computer: {
        findFirst: vi.fn().mockResolvedValue({
          controlHolder: "user",
          controlBotId: "other-bot",
          controlLeaseId: "lease-other",
          controlLeaseExpiresAt: expiresAt,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      pauseRunForTakeover(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "run-1",
        reason: "Sign in",
        computerId: "computer-1",
      }),
    ).resolves.toBe(true);

    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: { id: "computer-1", spaceId: "workspace-1" },
      data: { state: "running" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          payload: expect.objectContaining({ retainedControl: false, takeoverRequested: true }),
        }),
      }),
    );
  });
});

describe("sendUserMessage", () => {
  function routineDeliveryFixture(admitted = true) {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "input-1", seq: 1 }]),
      thread: {
        findFirst: vi.fn().mockResolvedValue({ id: "crew-1" }),
        update: vi.fn().mockResolvedValue({ nextMessageSeq: 5, nextEventSeq: 9 }),
      },
      routine: {
        updateMany: vi.fn().mockResolvedValue({ count: admitted ? 1 : 0 }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          modelProvider: "openai-compatible",
          modelId: "saved-model",
          thinkingLevel: "high",
        }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
        update: vi.fn(),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      conversationSession: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
      sessionInput: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { create: vi.fn(), findMany: vi.fn(), findUnique: vi.fn().mockResolvedValue(null) },
      steeringMessage: { create: vi.fn() },
      event: { create: vi.fn().mockResolvedValue(event(8)) },
    };
    const prisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionInput: { findFirst: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const input = {
      spaceId: "workspace-1",
      threadId: "crew-1",
      botId: "bot-1",
      userId: "owner-1",
      blocks: [{ kind: "text" as const, text: "Review the event" }],
      prompt: "Review the event",
      trigger: "webhook" as const,
      clientNonce: "webhook:bot-1:event-1:routine:routine-1",
      routineEvent: {
        routineId: "routine-1",
        source: "webhook" as const,
        webhookSecretId: "secret-1",
      },
    };
    return { tx, prisma, input };
  }

  it("queues an after-you-finish message as a follow-up and keeps a transcript-only one out", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    const send = { ...input, routineEvent: undefined, trigger: "user" as const };
    await sendUserMessage(prisma as unknown as PrismaClient, { ...send, queueMode: "follow_up" });
    expect(sessionInputs(tx.$queryRaw)).toMatchObject([{ kind: "followUp" }]);
    tx.$queryRaw.mockClear();
    await sendUserMessage(prisma as unknown as PrismaClient, { ...send, createRun: false });
    expect(sessionInputs(tx.$queryRaw)).toEqual([]);
    expect(tx.message.create).toHaveBeenCalledTimes(2);
  });

  it("persists internal follow-ups as system messages without inventing a human author", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    const owner = { spaceId: input.spaceId, userId: input.userId };
    tx.thread.findFirst.mockResolvedValue({
      ...owner,
      id: input.threadId,
      botId: input.botId,
    } as never);
    Object.assign(tx, { bot: { findFirst: vi.fn(async () => owner) } });
    await sendUserMessage(prisma as unknown as PrismaClient, {
      ...input,
      routineEvent: undefined,
      trigger: "follow_up",
      internal: true,
      clientNonce: "follow-up:run:1",
    });
    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ role: "system", clientNonce: "follow-up:run:1" }),
      }),
    );
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ payload: expect.objectContaining({ role: "system" }) }),
      }),
    );
    expect(sessionInputs(tx.$queryRaw)[0]?.trigger).toBe("follow_up");
    expect(sessionInputs(tx.$queryRaw)[0]?.payload).toEqual({
      text: "Review the event",
      internal: true,
    });
  });

  it("persists authored candidate feedback in the native message transaction and rejects stale metadata before admission", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    const owner = { spaceId: input.spaceId, userId: input.userId };
    tx.thread.findFirst.mockResolvedValue({
      ...owner,
      id: input.threadId,
      botId: input.botId,
      activeRecruitingRoleId: "role",
    } as never);
    Object.assign(tx, {
      $executeRaw: vi.fn().mockResolvedValue(1),
      bot: { findFirst: vi.fn(async () => owner) },
      recruitingRole: {
        findFirst: vi.fn(async () => ({
          ...owner,
          id: "role",
          sourceThreadId: input.threadId,
          revision: 1,
          currentRevisionId: "revision",
        })),
      },
      recruitingCandidate: { findMany: vi.fn(async () => [{ candidateKey: "candidate" }]) },
    });
    const recruitingFeedback = {
      roleId: "role",
      roleRevisionId: "revision",
      expectedRoleRevision: 1,
      candidateKeys: ["candidate"],
      choice: "not_fit" as const,
    };
    const feedback = {
      ...input,
      routineEvent: undefined,
      trigger: "follow_up" as const,
      blocks: [
        { kind: "text" as const, text: "Not a fit: no systems ownership", recruitingFeedback },
      ],
    };
    await sendUserMessage(prisma as unknown as PrismaClient, feedback);
    expect(sessionInputs(tx.$queryRaw)).toMatchObject([
      { kind: "message", trigger: "user", messageId: "message-1" },
    ]);
    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ blocks: feedback.blocks }) }),
    );
    tx.$queryRaw.mockClear();
    await expect(
      sendUserMessage(prisma as unknown as PrismaClient, {
        ...feedback,
        blocks: [
          {
            ...feedback.blocks[0]!,
            recruitingFeedback: { ...recruitingFeedback, expectedRoleRevision: 2 },
          },
        ],
      }),
    ).rejects.toThrow("Recruiting revision changed");
    expect(sessionInputs(tx.$queryRaw)).toEqual([]);
  });

  it("atomically admits an event routine as an input with the routine's saved model", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    await sendUserMessage(prisma as unknown as PrismaClient, {
      ...input,
      modelPin: { modelProvider: "stale-provider", modelId: "stale-model", thinkingLevel: "low" },
    });
    expect(tx.routine.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "routine-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        userId: "owner-1",
        active: true,
        webhookEnabled: true,
        bot: expect.objectContaining({ archivedAt: null, webhookSecretId: "secret-1" }),
        OR: [{ threadId: "crew-1" }, { threadId: null, bot: { thread: { id: "crew-1" } } }],
      }),
      data: { lastRunAt: expect.any(Date) },
    });
    expect(tx.run.create).not.toHaveBeenCalled();
    const sessionId = sessionInputs(tx.$queryRaw)[0]?.sessionId;
    expect(tx.conversationSession.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ id: sessionId, threadId: "crew-1", botId: "bot-1" })],
      skipDuplicates: true,
    });
    expect(sessionInputs(tx.$queryRaw)).toEqual([
      {
        sessionId,
        kind: "message",
        messageId: "message-1",
        trigger: "webhook",
        payload: {
          text: "Review the event",
          routineId: "routine-1",
          modelPin: {
            modelProvider: "openai-compatible",
            modelId: "saved-model",
            thinkingLevel: "high",
          },
        },
      },
    ]);
    expect(tx.thread.findFirst).toHaveBeenCalledWith({
      where: {
        id: "crew-1",
        spaceId: "workspace-1",
        userId: "owner-1",
        OR: [
          { botId: "bot-1" },
          { group: { archivedAt: null, members: { some: { botId: "bot-1" } } } },
          { externalConversation: { botId: "bot-1", spaceId: "workspace-1", userId: "owner-1" } },
        ],
      },
      select: { id: true },
    });
  });

  it("keeps an inbound sender's agreed model on the input", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    const modelPin = {
      modelProvider: "openai-compatible",
      modelId: "private-model",
      thinkingLevel: "low",
    };
    await sendUserMessage(prisma as unknown as PrismaClient, {
      ...input,
      routineEvent: undefined,
      modelPin,
    });
    expect(sessionInputs(tx.$queryRaw)[0]?.payload).toEqual({ text: "Review the event", modelPin });
  });

  it.each(["github", "messaging"] as const)(
    "rechecks the exact %s source at durable admission",
    async (source) => {
      const { tx, prisma, input } = routineDeliveryFixture();
      await sendUserMessage(prisma as unknown as PrismaClient, {
        ...input,
        routineEvent: { ...input.routineEvent, source, provider: "slack" },
      });
      const where = tx.routine.updateMany.mock.calls[0]?.[0].where;
      expect(where).toMatchObject(
        source === "github" ? { githubEnabled: true } : { messageProvider: "slack" },
      );
      if (source === "messaging") expect(where.bot).not.toHaveProperty("webhookSecretId");
      else expect(where.bot).toHaveProperty("webhookSecretId", "secret-1");
    },
  );

  it("keeps a message routine in its owned native external conversation", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    tx.thread.findFirst.mockImplementation(
      async ({
        where,
      }: {
        where: {
          OR: Array<{ externalConversation?: { botId: string; spaceId: string; userId: string } }>;
        };
      }) =>
        where.OR.some(
          (target) =>
            target.externalConversation?.botId === input.botId &&
            target.externalConversation.spaceId === input.spaceId &&
            target.externalConversation.userId === input.userId,
        )
          ? { id: input.threadId }
          : null,
    );
    await sendUserMessage(prisma as unknown as PrismaClient, {
      ...input,
      routineEvent: { routineId: "routine-1", source: "messaging", provider: "slack" },
    });
    const sessionId = sessionInputs(tx.$queryRaw)[0]?.sessionId;
    expect(tx.conversationSession.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ id: sessionId, threadId: input.threadId, botId: "bot-1" })],
      skipDuplicates: true,
    });
    expect(sessionInputs(tx.$queryRaw)).toMatchObject([
      { sessionId, payload: { routineId: "routine-1" } },
    ]);
    expect(tx.routine.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ OR: [{ threadId: input.threadId }, { threadId: null }] }),
      data: { lastRunAt: expect.any(Date) },
    });
  });

  it("rejects a paused, revoked or changed event routine before writing history", async () => {
    const { tx, prisma, input } = routineDeliveryFixture(false);
    await expect(sendUserMessage(prisma as unknown as PrismaClient, input)).rejects.toBeInstanceOf(
      IsolationError,
    );
    expect(tx.message.create).not.toHaveBeenCalled();
    expect(sessionInputs(tx.$queryRaw)).toEqual([]);
    expect(tx.event.create).not.toHaveBeenCalled();
  });

  it("rejects a stale saved room instead of redirecting to the bot's room", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    tx.thread.findFirst.mockResolvedValue(null);
    await expect(sendUserMessage(prisma as unknown as PrismaClient, input)).rejects.toBeInstanceOf(
      IsolationError,
    );
    expect(tx.message.create).not.toHaveBeenCalled();
    expect(tx.routine.updateMany).not.toHaveBeenCalled();
  });

  it("replays the persisted event receipt without advancing lastRunAt or creating another run", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    prisma.message.findFirst.mockResolvedValue({
      id: "message-1",
      seq: 4,
      threadId: "old-crew",
      sourceRuns: [{ id: "run-1" }],
    });
    await expect(sendUserMessage(prisma as unknown as PrismaClient, input)).resolves.toEqual({
      messageId: "message-1",
      seq: 4,
      runId: "run-1",
      replayed: true,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          clientNonce: input.clientNonce,
          sourceRuns: {
            some: {
              routineId: "routine-1",
              spaceId: "workspace-1",
              botId: "bot-1",
              userId: "owner-1",
            },
          },
        },
      }),
    );
    expect(tx.routine.updateMany).not.toHaveBeenCalled();
  });

  it("replays an event admitted as a session input", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    prisma.message.findMany.mockResolvedValue([{ id: "message-1" }]);
    prisma.sessionInput.findFirst.mockResolvedValue({ messageId: "message-1" });
    prisma.message.findUnique.mockResolvedValue({ id: "message-1", seq: 4, sourceRuns: [] });
    await expect(sendUserMessage(prisma as unknown as PrismaClient, input)).resolves.toEqual({
      messageId: "message-1",
      seq: 4,
      runId: null,
      replayed: true,
    });
    expect(prisma.sessionInput.findFirst).toHaveBeenCalledWith({
      where: {
        messageId: { in: ["message-1"] },
        payload: { path: ["routineId"], equals: "routine-1" },
        session: { spaceId: "workspace-1", botId: "bot-1", userId: "owner-1" },
      },
      select: { messageId: true },
    });
    expect(tx.routine.updateMany).not.toHaveBeenCalled();
  });

  it("rechecks a raced receipt under the routine lock before updating lastRunAt", async () => {
    const { tx, prisma, input } = routineDeliveryFixture();
    tx.message.findFirst.mockResolvedValue({
      id: "old-message",
      seq: 2,
      sourceRuns: [{ id: "old-run" }],
    });
    await expect(sendUserMessage(prisma as unknown as PrismaClient, input)).resolves.toMatchObject({
      messageId: "old-message",
      runId: "old-run",
      replayed: true,
    });
    expect(tx.routine.updateMany).not.toHaveBeenCalled();
    expect(tx.message.create).not.toHaveBeenCalled();
  });
});

describe("clearThread", () => {
  it("releases the computer execution lease without dropping the computer", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 42, historyCompactionGeneration: 0 })
          .mockResolvedValue({ nextEventSeq: 1 }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "run-1" }]),
        updateMany: vi.fn(),
      },
      computerExecutionLease: { updateMany: vi.fn() },
      computer: { updateMany: vi.fn() },
      message: { deleteMany: vi.fn() },
      conversationSession: { deleteMany: vi.fn() },
      event: {
        deleteMany: vi.fn(),
        create: vi.fn().mockResolvedValue({
          ...event(0),
          type: "thread.cleared",
        }),
      },
      bot: { update: vi.fn() },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      clearThread(prisma, { spaceId: "workspace-1", threadId: "thread-1", botId: "bot-1" }, fanout),
    ).resolves.toMatchObject({
      event: { type: "thread.cleared" },
      cancelledRunIds: ["run-1"],
    });
    expect(tx.computerExecutionLease.updateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-1"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["run-1"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
    // Every deleted message counts as compacted, so compaction cannot summarize cleared history.
    expect(tx.thread.update).toHaveBeenCalledWith({
      where: { id: "thread-1" },
      data: {
        historyCompactedUpToSeq: 41,
        historyCompactionSummary: null,
        historyCompactionGeneration: { increment: 1 },
      },
    });
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 0 }));
    expect(tx.conversationSession.deleteMany).toHaveBeenCalledWith({
      where: { threadId: "thread-1", botId: "bot-1" },
    });
  });

  it("scopes group clear lease cleanup to cancelled run ids", async () => {
    const fanout = new TestFanout();
    const tx = {
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 3, historyCompactionGeneration: 0 })
          .mockResolvedValue({ nextEventSeq: 1 }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "group-run-1" }, { id: "group-run-2" }]),
        updateMany: vi.fn(),
      },
      computerExecutionLease: { updateMany: vi.fn() },
      computer: { updateMany: vi.fn() },
      message: { deleteMany: vi.fn() },
      conversationSession: { deleteMany: vi.fn() },
      event: {
        deleteMany: vi.fn(),
        create: vi.fn().mockResolvedValue({
          ...event(0),
          type: "thread.cleared",
        }),
      },
      chatGroup: { update: vi.fn() },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      clearThread(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-group",
          botId: "bot-1",
          groupId: "group-1",
        },
        fanout,
      ),
    ).resolves.toMatchObject({ cancelledRunIds: ["group-run-1", "group-run-2"] });
    // Every agent session of the conversation goes with its transcript.
    expect(tx.conversationSession.deleteMany).toHaveBeenCalledWith({
      where: { threadId: "thread-group" },
    });

    expect(tx.run.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          threadId: "thread-group",
          spaceId: "workspace-1",
        }),
      }),
    );
    expect(tx.computerExecutionLease.updateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["group-run-1", "group-run-2"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["group-run-1", "group-run-2"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
    expect(tx.computerExecutionLease.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ botId: expect.anything() }) }),
    );
  });
});

describe("appendEvent", () => {
  function appendFixture() {
    let nextEventSeq = 0;
    const tx = {
      thread: { update: vi.fn(async () => ({ nextEventSeq: ++nextEventSeq })) },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> & { seq: number } }) => ({
          ...event(data.seq),
          ...data,
        })),
      },
    };
    const transaction = vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
      callback(tx),
    );
    return { tx, transaction, prisma: appendClient({ $transaction: transaction }) };
  }

  const progress = {
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    type: "thread.progress" as const,
    payload: {},
  };

  it("admits only one transaction for twelve concurrent appends in one client and thread", async () => {
    const f = appendFixture();
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let maximum = 0;
    f.transaction.mockImplementation(async (callback) => {
      active += 1;
      maximum = Math.max(maximum, active);
      try {
        await blocked;
        return await callback(f.tx);
      } finally {
        active -= 1;
      }
    });
    const writes = Array.from({ length: 12 }, (_, index) =>
      appendEvent(f.prisma, { ...progress, payload: { index } }, fanout),
    );
    try {
      await Promise.resolve();
      expect(f.transaction).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.all(writes);
    }
    expect(maximum).toBe(1);
    expect((await Promise.all(writes)).map((item) => item.payload)).toEqual(
      Array.from({ length: 12 }, (_, index) => ({ index })),
    );
    expect(publish.mock.calls).toEqual(
      Array.from({ length: 12 }, (_, cursor) => ["thread:thread-1", JSON.stringify({ cursor })]),
    );
  });

  it("lets queued and later appends continue after a transaction rejects", async () => {
    const f = appendFixture();
    const failure = new Error("Transaction rejected");
    f.transaction.mockRejectedValueOnce(failure);
    const first = expect(appendEvent(f.prisma, progress)).rejects.toBe(failure);
    const second = appendEvent(f.prisma, progress);
    await first;
    await expect(second).resolves.toMatchObject({ seq: 0 });
    await expect(appendEvent(f.prisma, progress)).resolves.toMatchObject({ seq: 1 });
    expect(f.transaction).toHaveBeenCalledTimes(3);
  });

  it("keeps other threads and clients moving while one thread transaction is blocked", async () => {
    const first = appendFixture();
    const otherClient = appendFixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.transaction.mockImplementationOnce(async (callback) => {
      await blocked;
      return callback(first.tx);
    });
    let firstFinished = false;
    const pending = appendEvent(first.prisma, progress).then(() => {
      firstFinished = true;
    });
    const independent = Promise.all([
      appendEvent(first.prisma, { ...progress, threadId: "other-thread" }),
      appendEvent(otherClient.prisma, progress),
    ]);
    let independentFinished = false;
    void independent.then(() => {
      independentFinished = true;
    });
    try {
      await vi.waitFor(() => expect(independentFinished).toBe(true));
      expect(firstFinished).toBe(false);
    } finally {
      release();
      await Promise.all([pending, independent]);
    }
  });

  it("does not persist output from a cancelled run after history was cleared", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }) },
      event: { create: vi.fn() },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-1",
          payload: { text: "stale" },
        },
        fanout,
      ),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(tx.event.create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("reruns the whole transaction after a mid-write deadlock and publishes once", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const deadlock = Object.assign(new Error("write conflict or a deadlock"), { code: "P2034" });
    const created = { ...event(4), type: "thread.progress", runId: "run-1" };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 5 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      // The sequence already advanced when the insert deadlocks; Postgres rolls both back.
      event: { create: vi.fn().mockRejectedValueOnce(deadlock).mockResolvedValue(created) },
    };
    const transaction = vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await expect(
      appendEvent(
        appendClient({ $transaction: transaction }),
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-1",
          payload: { text: "progress" },
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "thread.progress", runId: "run-1" });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(tx.thread.update).toHaveBeenCalledTimes(2);
    expect(tx.event.create).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("does not retry a run that can no longer write history", async () => {
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 5 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }) },
      event: { create: vi.fn() },
    };
    const transaction = vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await expect(
      appendEvent(appendClient({ $transaction: transaction }), {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        type: "thread.progress",
        runId: "run-1",
        payload: { text: "stale" },
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("lets a new active run write after the thread was cleared", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const created = {
      ...event(8),
      type: "thread.progress",
      runId: "run-2",
    };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 9 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      event: { create: vi.fn().mockResolvedValue(created) },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-2",
          payload: { text: "fresh" },
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "thread.progress", runId: "run-2" });
    expect(tx.event.create).toHaveBeenCalled();
    expect(publish).toHaveBeenCalled();
  });

  it("does not persist a split-emoji high surrogate that would crash JSON insert", async () => {
    const fanout = new TestFanout();
    const created = {
      ...event(3),
      type: "thread.progress",
      runId: "run-3",
      payload: { delta: "hello \uFFFD", streaming: true },
    };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 4 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      event: { create: vi.fn().mockResolvedValue(created) },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    // Orphaned UTF-16 high surrogate (e.g. 😀 split across stream chunks as \uD83D alone).
    const orphanedHigh = "hello \uD83D";
    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-3",
          payload: { delta: orphanedHigh, streaming: true },
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "thread.progress", runId: "run-3" });

    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: { delta: "hello \uFFFD", streaming: true },
      }),
    });
    const persisted = tx.event.create.mock.calls[0]![0].data.payload as { delta: string };
    // Postgres rejects unpaired surrogates in json; the sanitized form must not contain any.
    expect(persisted.delta).not.toMatch(/[\uD800-\uDFFF]/);
    expect(() => JSON.stringify(persisted)).not.toThrow();
  });

  it("persists run.cancelled for a run that is already cancelled", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const created = { ...event(7), type: "run.cancelled", runId: "run-1" };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }) },
      event: { create: vi.fn().mockResolvedValue(created) },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "run.cancelled",
          runId: "run-1",
          payload: {},
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "run.cancelled", runId: "run-1" });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: "run.cancelled", runId: "run-1", seq: 7 }),
    });
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 7 }));
  });

  it("rejects run.cancelled while the run is not cancelled", async () => {
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      event: { create: vi.fn() },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      appendEvent(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        type: "run.cancelled",
        runId: "run-1",
        payload: {},
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(tx.event.create).not.toHaveBeenCalled();
  });

  it("rejects run.cancelled without a run", async () => {
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn() },
      event: { create: vi.fn() },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    });

    await expect(
      appendEvent(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        type: "run.cancelled",
        payload: {},
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(tx.run.findUnique).not.toHaveBeenCalled();
    expect(tx.event.create).not.toHaveBeenCalled();
  });
});

describe("appendEventsInTransaction", () => {
  function countingTx() {
    const calls: string[] = [];
    const record =
      <T>(name: string, impl: (...args: never[]) => T) =>
      (...args: never[]) => {
        calls.push(name);
        return impl(...args);
      };
    const createMany = vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
    const tx = {
      thread: {
        update: vi.fn(
          record(
            "thread.update",
            async ({ data }: { data: { nextEventSeq: { increment: number } } }) => ({
              nextEventSeq: 5 + data.nextEventSeq.increment,
            }),
          ),
        ),
      },
      run: {
        findUnique: vi.fn(
          record("run.findUnique", async () => ({ status: "running", startedAt: null })),
        ),
      },
      event: {
        create: vi.fn(record("event.create", async ({ data }: { data: { seq: number } }) => data)),
        createMany: vi.fn(record("event.createMany", createMany)),
      },
    };
    return { tx, calls, createMany };
  }
  const base = { spaceId: "space-1", threadId: "thread-1", botId: "bot-1", runId: "run-1" };

  it("reserves the sequence range once and inserts the rows in order with sanitized payloads", async () => {
    const { tx, calls } = countingTx();
    const rows = await appendEventsInTransaction(tx as never, [
      { ...base, type: "thread.message.created", payload: { messageId: "m-1", text: "a\ud83d" } },
      { ...base, type: "thread.progress", payload: { text: "b" } },
      { ...base, type: "run.completed", payload: {} },
    ]);
    expect(calls).toEqual(["thread.update", "run.findUnique", "event.createMany"]);
    expect(tx.thread.update).toHaveBeenCalledWith({
      where: { id: "thread-1" },
      data: { nextEventSeq: { increment: 3 } },
      select: { nextEventSeq: true, userId: true },
    });
    expect(rows.map((row) => [row.seq, row.type])).toEqual([
      [5, "thread.message.created"],
      [6, "thread.progress"],
      [7, "run.completed"],
    ]);
    expect(tx.event.createMany).toHaveBeenCalledWith({ data: rows });
    expect(JSON.stringify(rows[0]!.payload)).not.toContain("\\ud83d");
    expect((rows[0]!.payload as { messageId: string }).messageId).toBe("m-1");
  });

  it("takes the single-row path for one event and refuses mixed threads", async () => {
    const { tx, calls } = countingTx();
    const [row] = await appendEventsInTransaction(tx as never, [
      { ...base, type: "run.failed", payload: { error: "x" } },
    ]);
    expect(row!.seq).toBe(5);
    expect(calls).toEqual(["thread.update", "run.findUnique", "event.create"]);
    await expect(
      appendEventsInTransaction(tx as never, [
        { ...base, type: "run.failed", payload: {} },
        { ...base, threadId: "thread-2", type: "run.failed", payload: {} },
      ]),
    ).rejects.toThrow(/one thread/);
    expect(await appendEventsInTransaction(tx as never, [])).toEqual([]);
  });

  it("raises an alert when a seq collides, then still fails the write", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-test", sinks: [sink] }));
    const { tx } = countingTx();
    const conflict = Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    tx.event.createMany.mockRejectedValueOnce(conflict);
    await expect(
      appendEventsInTransaction(tx as never, [
        { ...base, type: "thread.progress", payload: {} },
        { ...base, type: "run.completed", payload: {} },
      ]),
    ).rejects.toBe(conflict);
    expect(sink.events.map((entry) => entry.message)).toContain("event.seq.conflict");
  });
});

describe("sidebar signal", () => {
  /** Topic-aware fanout: the shared TestFanout ignores topics. */
  class TopicFanout implements RealtimeFanout {
    readonly subscribers = new Map<string, Set<(payload: string) => void>>();
    readonly published: [string, string][] = [];
    describe() {
      return {
        id: "test",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { distributed: false, push: true },
      };
    }
    async publish(topic: string, payload: string) {
      this.published.push([topic, payload]);
      for (const subscriber of this.subscribers.get(topic) ?? []) subscriber(payload);
    }
    async subscribe(topic: string, subscriber: (payload: string) => void) {
      const set = this.subscribers.get(topic) ?? new Set();
      set.add(subscriber);
      this.subscribers.set(topic, set);
      return async () => {
        set.delete(subscriber);
      };
    }
    async close() {}
  }

  function fixture() {
    let nextEventSeq = 0;
    const tx = {
      thread: { update: vi.fn(async () => ({ nextEventSeq: ++nextEventSeq, userId: "user-1" })) },
      event: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> & { seq: number } }) => ({
          ...event(data.seq),
          ...data,
        })),
      },
    };
    const prisma = appendClient({
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
        callback(tx),
      ),
    });
    return { prisma, fanout: new TopicFanout() };
  }

  const started = {
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    type: "run.started" as const,
    payload: {},
  };

  it("publishes a space+user signal after a sidebar-relevant append, and nothing for others", async () => {
    const f = fixture();
    await appendEvent(f.prisma, started, f.fanout);
    expect(f.fanout.published).toEqual([
      ["thread:thread-1", JSON.stringify({ cursor: 0 })],
      ["space:workspace-1:user:user-1", JSON.stringify({ botId: "bot-1", type: "run.started" })],
    ]);
    await appendEvent(f.prisma, { ...started, type: "thread.progress" }, f.fanout);
    expect(f.fanout.published).toHaveLength(3);
    expect(f.fanout.published[2]?.[0]).toBe("thread:thread-1");
    // The recruiting tables' trigger signals the role; the thread event only reaches the thread.
    await appendEvent(
      f.prisma,
      { ...started, type: "recruiting.changed", payload: { roleId: "role-1" } },
      f.fanout,
    );
    expect(f.fanout.published).toHaveLength(4);
    expect(f.fanout.published[3]?.[0]).toBe("thread:thread-1");
    // A held-open question can be answered after the run has already ended.
    await appendEvent(f.prisma, {
      ...started,
      type: "thread.message.updated",
      payload: { messageId: "question", role: "bot", blocks: [{ kind: "ask", status: "answered" }] },
    }, f.fanout);
    expect(f.fanout.published.at(-1)).toEqual([
      "space:workspace-1:user:user-1",
      JSON.stringify({ botId: "bot-1", type: "thread.message.updated" }),
    ]);
  });

  it.each([
    ["thread.choice", "Paris"],
    ["effect.approval.answered", "deny"],
  ])("notifies the sidebar at the final %s cursor when a card closes", async (type, answer) => {
    const f = type === "thread.choice" ? ordinaryAnswerFixture() : approvalAnswerFixture();
    let seq = 10;
    f.tx.thread.update.mockImplementation(async () => ({
      nextEventSeq: ++seq, nextMessageSeq: 3, userId: f.run.userId,
    }));
    const fanout = new TopicFanout();
    expect(await answerRunInput(f.prisma, { ...f.input, answer }, fanout)).toBe(true);
    expect(fanout.published.filter(([topic]) => topic.startsWith("space:"))).toEqual([
      ["space:workspace-1:user:user-1", JSON.stringify({ botId: f.run.botId, type })],
    ]);
  });

  it("wakes the owning user's follower and never another user's in the same space", async () => {
    const f = fixture();
    const abort = new AbortController();
    const mine = followSidebar(
      { spaceId: "workspace-1", userId: "user-1" },
      f.fanout,
      abort.signal,
    );
    const theirs = followSidebar(
      { spaceId: "workspace-1", userId: "user-2" },
      f.fanout,
      abort.signal,
    );
    await expect(mine.next()).resolves.toEqual({ value: undefined, done: false });
    await expect(theirs.next()).resolves.toEqual({ value: undefined, done: false });

    const theirsNext = theirs.next();
    await appendEvent(f.prisma, started, f.fanout);
    await expect(mine.next()).resolves.toEqual({
      value: { botId: "bot-1", type: "run.started" },
      done: false,
    });
    const outcome = await Promise.race([
      theirsNext.then(() => "woke" as const),
      new Promise<"idle">((resolve) => setTimeout(() => resolve("idle"), 20)),
    ]);
    expect(outcome).toBe("idle");
    abort.abort();
    await mine.return(undefined);
    await theirs.return(undefined);
    expect(f.fanout.subscribers.get("space:workspace-1:user:user-1")?.size ?? 0).toBe(0);
  });

  it("passes on the recruiting tables' own change signal, which names a role and no bot", async () => {
    const f = fixture();
    const abort = new AbortController();
    const stream = followSidebar(
      { spaceId: "workspace-1", userId: "user-1" },
      f.fanout,
      abort.signal,
    );
    await stream.next();
    // The shape the migration's trigger sends at commit; repeats queued together arrive once.
    const change = (table: string, candidateKey: string | null, person?: unknown) =>
      f.fanout.publish(
        "space:workspace-1:user:user-1",
        JSON.stringify({ type: "recruiting.changed", roleId: "role-1", table, candidateKey, person }),
      );
    await change("recruiting_candidates", "person-a", { grade: "Strong" });
    await change("recruiting_candidates", "person-a", { grade: "Strong", shortlisted: false });
    await change("recruiting_candidate_pages", null);
    await change("recruiting_candidate_occurrences", "person-b", {
      name: "Person B",
      title: null,
      linkedinUrl: "https://example.com/in/b",
      unknown: "dropped",
    });
    await change("recruiting_candidates", "person-a", { grade: "Promising" });
    for (const [table, candidateKey, person] of [
      ["recruiting_candidates", "person-a", { grade: "Strong", shortlisted: false }],
      ["recruiting_candidate_pages", null, null],
      [
        "recruiting_candidate_occurrences",
        "person-b",
        { name: "Person B", title: null, linkedinUrl: "https://example.com/in/b" },
      ],
      ["recruiting_candidates", "person-a", { grade: "Promising" }],
    ])
      await expect(stream.next()).resolves.toEqual({
        value: { type: "recruiting.changed", roleId: "role-1", table, candidateKey, person },
        done: false,
      });
    abort.abort();
    await stream.return(undefined);
  });

  it("ticks on its own when no signal arrives", async () => {
    const abort = new AbortController();
    const stream = followSidebar(
      { spaceId: "workspace-1", userId: "user-1" },
      undefined,
      abort.signal,
      1,
    );
    await expect(stream.next()).resolves.toEqual({ value: undefined, done: false });
    await expect(stream.next()).resolves.toEqual({ value: undefined, done: false });
    abort.abort();
    await stream.return(undefined);
  });
});
