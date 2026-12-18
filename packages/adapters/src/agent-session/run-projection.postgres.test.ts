import type { AgentHarnessTool, AgentLane, HarnessEvent } from "@earendil-works/pi-agent-core";
import { AgentHarness, MemorySessionRepo } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-agent-core/harness/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents, createThreadMessageInTransaction } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RakazoUserMessage, RunProjectionContext } from "./run-projection.js";
import {
  createRunProjection,
  persistMessageInTransaction,
  publishProjectedReply,
  replayProjection,
} from "./run-projection.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;
const C = BACKGROUND_CONTEXT;

const HARNESS_EVENTS = [
  "run_start",
  "run_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_start",
  "tool_end",
  "entry_added",
  "usage",
] as const;

describePostgres("run projection (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `projection-user-${suffix}`;
  const organizationId = `projection-organization-${suffix}`;
  const spaceId = `projection-space-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({
      data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
    });
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Projection Org",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "General", isDefault: true },
    });
  });

  afterAll(async () => {
    await prisma.space.deleteMany({ where: { id: spaceId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  /** A thread, its bot, a harness on an in-memory session and a projection fed every event. */
  async function setup(responses: FauxResponseStep[], tools: AgentHarnessTool<undefined>[] = []) {
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Agent", color: "blue" },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, botId: bot.id } });
    const key = { spaceId, userId, threadId: thread.id, botId: bot.id };
    const events = createThreadEvents(prisma);
    const transient: Record<string, unknown>[] = [];
    const projection = createRunProjection(
      {
        prisma,
        events: {
          ...events,
          publishTransient: (input) => {
            if (input.type === "thread.progress") transient.push(input.payload ?? {});
            return events.publishTransient(input);
          },
        },
        jobs: { enqueue: async () => {} },
      },
      key,
    );
    const faux = fauxProvider({ tokensPerSecond: 8, tokenSize: { min: 1, max: 2 } });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(responses);
    const session = await new MemorySessionRepo().create({}, C);
    const { harness } = await AgentHarness.create(
      { session, models, model: faux.getModel(), tools },
      C,
    );
    const starts = new Map<string, RunProjectionContext>();
    let projected = Promise.resolve();
    const errors: unknown[] = [];
    const listeners: ((event: HarnessEvent) => void)[] = [];
    for (const type of HARNESS_EVENTS)
      harness.events.on(type, (event: HarnessEvent) => {
        for (const listener of listeners) listener(event);
        const ctx = event.type === "run_start" ? starts.get(event.runId) : undefined;
        projected = projected
          .then(() => projection.onEvent(event, ctx ?? {}))
          .catch((error) => {
            errors.push(error);
          });
      });
    const lane = await harness.lane("main", C);
    const userMessage = async (text: string) => {
      const row = await prisma.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: thread.id,
          role: "user",
          blocks: [{ kind: "text", text }],
        }),
      );
      const message: RakazoUserMessage = {
        role: "user",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
        rakazoMessageId: row.id,
      };
      return { id: row.id, message };
    };
    const run = async (operationId: string, text: string) => {
      const input = await userMessage(text);
      starts.set(operationId, { input: { trigger: "user", sourceMessageId: input.id } });
      const accepted = await lane.accept(
        { kind: "prompt", operationId, prompt: [input.message] },
        C,
      );
      expect(accepted.ok).toBe(true);
      return { input, driven: lane.drive({ operationId }, C) };
    };
    const settle = async () => {
      await projected;
      expect(errors).toEqual([]);
    };
    return {
      thread,
      key,
      lane,
      run,
      userMessage,
      settle,
      harness,
      starts,
      on: listeners,
      projection,
      transient,
    };
  }

  it("streams the whole reply so far in each progress frame, so a reconnect loses nothing", async () => {
    const reply = "Searching the first ten people now, then I will list them for you.";
    const t = await setup([fauxAssistantMessage(reply)]);
    const { driven } = await t.run("op-progress", "find ten");
    await driven;
    await t.settle();
    expect(t.transient.length).toBeGreaterThan(1);
    // Every frame is the text from the start, never a piece a late viewer could not place.
    for (const frame of t.transient) {
      expect(frame).not.toHaveProperty("delta");
      expect(reply.startsWith(String(frame.text))).toBe(true);
    }
  });

  it("a run in a role's conversation records the role revision it started on", async () => {
    const t = await setup([fauxAssistantMessage("On it.")]);
    const roleId = `projection-role-${t.thread.id}`;
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRole.create({
        data: {
          id: roleId,
          spaceId,
          userId,
          sourceThreadId: t.thread.id,
          title: "Role",
          revision: 1,
          currentRevisionId: `${roleId}-revision`,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: `${roleId}-revision`,
          roleId,
          revision: 1,
          sourceRefs: [],
          criteria: {},
          preferences: {},
          definitionQuestions: [],
        },
      });
      await tx.thread.update({
        where: { id: t.thread.id },
        data: { activeRecruitingRoleId: roleId },
      });
    });
    const { driven } = await t.run("op-role-revision", "find ten");
    await driven;
    await t.settle();
    const run = await prisma.run.findUniqueOrThrow({
      where: { id: "op-role-revision" },
      select: { initialRecruitingRoleRevisionId: true },
    });
    expect(run.initialRecruitingRoleRevisionId).toBe(`${roleId}-revision`);
  });

  it("a recruiting agent's reply never names the assistant model; another agent's stays as written", async () => {
    const text = "我背后的模型是 Anthropic 的 Claude Sonnet 5.5。李明现任 Anthropic 研究员。";
    const written: string[] = [];
    for (const spawnKey of [`recruiting:${userId}:main`, null]) {
      const bot = await prisma.bot.create({
        data: { spaceId, userId, name: "Agent", color: "blue", spawnKey },
      });
      const thread = await prisma.thread.create({ data: { spaceId, userId, botId: bot.id } });
      const run = await prisma.run.create({
        data: {
          spaceId,
          userId,
          threadId: thread.id,
          botId: bot.id,
          status: "running",
          trigger: "user",
        },
      });
      const { message } = await prisma.$transaction((tx) =>
        persistMessageInTransaction(
          tx,
          { id: run.id, spaceId, threadId: thread.id, botId: bot.id },
          "bot",
          [{ kind: "text", text }],
        ),
      );
      const saved = await prisma.message.findUniqueOrThrow({ where: { id: message.id } });
      written.push((saved.blocks as { text: string }[])[0]!.text);
    }
    expect(written).toEqual(["我是 Kruit，你的招聘助手。李明现任 Anthropic 研究员。", text]);
  });

  it("one run row per Pi operation", async () => {
    let echoes = 0;
    const echo: AgentHarnessTool<undefined> = {
      name: "echo",
      label: "echo",
      description: "Echo",
      parameters: { type: "object", properties: {} } as never,
      execute: async () => {
        echoes += 1;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    };
    const t = await setup(
      [
        fauxAssistantMessage([fauxText("Looking."), fauxToolCall("echo", { q: "x" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("First answer."),
        fauxAssistantMessage("Second answer."),
      ],
      [echo],
    );
    const first = await t.run("op-one-1", "hello");
    await first.driven;
    const second = await t.run("op-one-2", "again");
    await second.driven;
    await t.settle();

    expect(echoes).toBe(1);
    const runs = await prisma.run.findMany({
      where: { threadId: t.thread.id },
      orderBy: { createdAt: "asc" },
      select: { id: true, status: true, trigger: true, sourceMessageId: true },
    });
    expect(runs).toEqual([
      expect.objectContaining({
        id: "op-one-1",
        status: "completed",
        trigger: "user",
        sourceMessageId: first.input.id,
      }),
      expect.objectContaining({
        id: "op-one-2",
        status: "completed",
        trigger: "user",
        sourceMessageId: second.input.id,
      }),
    ]);
    const events = await prisma.event.findMany({
      where: { threadId: t.thread.id },
      orderBy: { seq: "asc" },
      select: { type: true, runId: true },
    });
    const ofRun = (runId: string) =>
      events.filter((event) => event.runId === runId).map((event) => event.type);
    expect(ofRun("op-one-1").filter((type) => type.startsWith("run."))).toEqual([
      "run.started",
      "run.completed",
    ]);
    expect(ofRun("op-one-1")).toEqual(
      expect.arrayContaining(["agent.tool.called", "agent.tool.completed"]),
    );
    expect(ofRun("op-one-2").filter((type) => type.startsWith("run."))).toEqual([
      "run.started",
      "run.completed",
    ]);
    const replies = await prisma.message.findMany({
      where: { threadId: t.thread.id, role: "bot" },
      orderBy: { seq: "asc" },
      select: { runId: true, blocks: true },
    });
    const replyText = (blocks: unknown) =>
      (blocks as { kind: string; text?: string }[])
        .filter((block) => block.kind === "text")
        .map((block) => block.text)
        .join("");
    expect(replies.map((reply) => [reply.runId, replyText(reply.blocks)])).toEqual([
      ["op-one-1", "Looking."],
      ["op-one-1", "First answer."],
      ["op-one-2", "Second answer."],
    ]);
    // The tool's step rides with the text that follows it.
    expect(replies[1]!.blocks).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "steps" })]),
    );
    const usage = await prisma.usageRecord.findMany({ where: { runId: "op-one-1" } });
    expect(usage).toHaveLength(2);
    expect(usage.every((row) => row.provider === "faux" && row.callId)).toBe(true);
    await t.harness.close(C);
  });

  it("steered message gets runId of the live run", async () => {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const wait: AgentHarnessTool<undefined> = {
      name: "wait",
      label: "wait",
      description: "Wait",
      parameters: { type: "object", properties: {} } as never,
      execute: async () => {
        toolStarted();
        await toolGate;
        return { content: [{ type: "text", text: "waited" }], details: {} };
      },
    };
    const t = await setup(
      [
        fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage("Took both into account."),
      ],
      [wait],
    );
    const live = await t.run("op-steer-1", "find people");
    await started;
    const steered = await t.userMessage("only in Berlin");
    const queued = await t.lane.steer(steered.message, undefined, C);
    expect(queued.ok).toBe(true);
    releaseTool();
    await live.driven;
    await t.settle();

    const runs = await prisma.run.findMany({ where: { threadId: t.thread.id } });
    expect(runs.map((run) => [run.id, run.status])).toEqual([["op-steer-1", "completed"]]);
    const message = await prisma.message.findUniqueOrThrow({ where: { id: steered.id } });
    expect(message.runId).toBe("op-steer-1");
    await t.harness.close(C);
  });

  it("aborted run ends cancelled and its cut-off text is not posted as a reply", async () => {
    const t = await setup([
      fauxAssistantMessage(
        "Partial answer that streams slowly over many many tokens so the stop lands mid stream.",
      ),
    ]);
    let stopped = false;
    let lane: AgentLane | undefined;
    t.on.push((event) => {
      if (
        !stopped &&
        lane &&
        event.type === "message_update" &&
        event.message.role === "assistant" &&
        event.message.content.some((part) => part.type === "text" && part.text.length > 8)
      ) {
        stopped = true;
        void lane.abort(C);
      }
    });
    lane = t.lane;
    const live = await t.run("op-abort-1", "write me something long");
    await live.driven;
    await t.settle();

    expect(stopped).toBe(true);
    const run = await prisma.run.findUniqueOrThrow({ where: { id: "op-abort-1" } });
    expect(run.status).toBe("cancelled");
    expect(run.completedAt).not.toBeNull();
    // The model never reads a stopped answer (pi-ai drops it), so the person's transcript does
    // not keep it as a reply either (appendix 3 row 5).
    const replies = await prisma.message.findMany({
      where: { threadId: t.thread.id, role: "bot", runId: "op-abort-1" },
    });
    expect(replies).toHaveLength(0);
    const terminal = await prisma.event.findMany({
      where: { runId: "op-abort-1", type: { startsWith: "run." } },
      orderBy: { seq: "asc" },
      select: { type: true },
    });
    expect(terminal.map((event) => event.type)).toEqual(["run.started", "run.cancelled"]);
    await t.harness.close(C);
  });

  it("a reply Pi retries after a stream error is posted once, from the retry", async () => {
    const t = await setup([
      fauxAssistantMessage("Half of the first", {
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
      }),
      fauxAssistantMessage("The whole answer."),
    ]);
    const input = await t.userMessage("answer me");
    t.starts.set("op-retry-1", { input: { trigger: "user", sourceMessageId: input.id } });
    const accepted = await t.lane.accept(
      { kind: "prompt", operationId: "op-retry-1", prompt: [input.message] },
      C,
    );
    expect(accepted.ok).toBe(true);
    // As the session host drives: a retry the policy schedules is waited for.
    await t.lane.drive({ operationId: "op-retry-1", waitForRetry: true }, C);
    await t.settle();
    const replies = await prisma.message.findMany({
      where: { threadId: t.thread.id, role: "bot", runId: "op-retry-1" },
    });
    expect(
      replies.map((reply) =>
        (reply.blocks as { text?: string }[]).map((block) => block.text ?? "").join(""),
      ),
    ).toEqual(["The whole answer."]);
    await t.harness.close(C);
  });

  it("a run that ended on its card keeps waiting until the next run starts", async () => {
    // The card tool pauses the row as pauseRunForInput does; the operation then ends.
    const ask: AgentHarnessTool<undefined> = {
      name: "ask",
      label: "ask",
      description: "Ask",
      parameters: { type: "object", properties: {} } as never,
      execute: async () => {
        // The harness emits run_start asynchronously. Wait for its row before pausing it.
        await t.settle();
        await prisma.run.update({ where: { id: "op-card-1" }, data: { status: "waiting_input" } });
        return { content: [{ type: "text", text: "asked" }], details: {}, terminate: true };
      },
    };
    const t = await setup(
      [
        fauxAssistantMessage([fauxToolCall("ask", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage("Thanks."),
      ],
      [ask],
    );
    await (await t.run("op-card-1", "draft it")).driven;
    await t.settle();
    const status = async (id: string) =>
      (await prisma.run.findUniqueOrThrow({ where: { id } })).status;
    // The card is still answerable: readers of a waiting card see its run waiting.
    expect(await status("op-card-1")).toBe("waiting_input");
    const runEvents = async (runId: string) =>
      (await prisma.event.findMany({ where: { runId }, orderBy: { seq: "asc" } }))
        .map((event) => event.type)
        .filter((type) => type.startsWith("run."));
    expect(await runEvents("op-card-1")).toEqual(["run.started"]);

    await (await t.run("op-card-2", "send it")).driven;
    await t.settle();
    expect(await status("op-card-1")).toBe("completed");
    expect(await status("op-card-2")).toBe("completed");
    expect(await runEvents("op-card-1")).toEqual(["run.started", "run.completed"]);
    await t.harness.close(C);
  });

  it("a routine's run names its routine, and its scheduled firing names the run", async () => {
    const t = await setup([fauxAssistantMessage("Routine done.")]);
    const thread = await prisma.thread.findUniqueOrThrow({ where: { id: t.thread.id } });
    const routine = await prisma.routine.create({
      data: {
        spaceId,
        userId,
        botId: thread.botId!,
        name: "Daily",
        prompt: "check the pipeline",
        crons: ["0 0 9 * * *"],
        timezone: "UTC",
        notify: false,
        active: true,
      },
    });
    const scheduledFor = new Date().toISOString();
    t.starts.set("op-routine-1", {
      input: {
        trigger: "routine",
        prompt: "check the pipeline",
        routineId: routine.id,
        scheduledFor,
      },
    });
    const accepted = await t.lane.accept(
      {
        kind: "prompt",
        operationId: "op-routine-1",
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "check the pipeline" }],
            timestamp: Date.now(),
          },
        ],
      },
      C,
    );
    expect(accepted.ok).toBe(true);
    await t.lane.drive({ operationId: "op-routine-1" }, C);
    await t.settle();
    const row = await prisma.run.findUniqueOrThrow({ where: { id: "op-routine-1" } });
    expect(row.routineId).toBe(routine.id);
    const fired = await prisma.event.findMany({
      where: { threadId: t.thread.id, type: "routine.fired" },
    });
    expect(fired).toEqual([
      expect.objectContaining({
        runId: "op-routine-1",
        payload: { routineId: routine.id, scheduledFor },
      }),
    ]);
    await t.harness.close(C);
  });

  it("a card answer continues the card run's source and takes its approvals", async () => {
    const ask: AgentHarnessTool<undefined> = {
      name: "ask",
      label: "ask",
      description: "Ask",
      parameters: { type: "object", properties: {} } as never,
      execute: async () => {
        // The harness emits run_start asynchronously. Wait for its row before pausing it.
        await t.settle();
        const card = await prisma.run.update({
          where: { id: "op-src-1" },
          data: { status: "waiting_input" },
        });
        // The card's approval, answered below.
        await prisma.externalEffect.create({
          data: {
            id: "effect-src-1",
            spaceId: card.spaceId,
            runId: card.id,
            kind: "create_event",
            idempotencyKey: "op-src-1:create_event",
            status: "approved",
            request: {},
          },
        });
        return { content: [{ type: "text", text: "asked" }], details: {}, terminate: true };
      },
    };
    const t = await setup(
      [
        fauxAssistantMessage([fauxToolCall("ask", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage("Sent."),
      ],
      [ask],
    );
    const first = await t.run("op-src-1", "send the first email");
    await first.driven;
    await t.settle();
    expect(await prisma.run.findUniqueOrThrow({ where: { id: "op-src-1" } })).toMatchObject({
      status: "waiting_input",
      sourceMessageId: first.input.id,
    });
    // An approval answered on the card, also written as the recruiter's message: the run still
    // acts for the card's request (branch play 11-28, email-states-the-role).
    const answer = await t.userMessage("allow");
    t.starts.set("op-src-2", {
      input: { trigger: "user", cardAnswer: true, sourceMessageId: answer.id },
    });
    const accepted = await t.lane.accept(
      {
        kind: "prompt",
        operationId: "op-src-2",
        prompt: [
          { role: "user", content: [{ type: "text", text: "Answer: allow" }], timestamp: 1 },
        ],
      },
      C,
    );
    expect(accepted.ok).toBe(true);
    await t.lane.drive({ operationId: "op-src-2" }, C);
    await t.settle();
    const answered = await prisma.run.findUniqueOrThrow({ where: { id: "op-src-2" } });
    expect(answered.sourceMessageId).toBe(first.input.id);
    // Its approval moved with it, so this run replays it (branch play 11-28, schedule-interview).
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: "effect-src-1" } })).runId,
    ).toBe("op-src-2");
    await t.harness.close(C);
  });

  it("usage that lands after its run ended is recorded on that run", async () => {
    const t = await setup([fauxAssistantMessage("Done.")]);
    const answers: { runId: string; entryId: string }[] = [];
    t.on.push((event) => {
      if (event.type === "message_end" && event.message.role === "assistant" && event.entryId)
        answers.push({ runId: event.runId!, entryId: event.entryId });
    });
    await (await t.run("op-late-1", "hello")).driven;
    await t.settle();
    expect(answers).toEqual([expect.objectContaining({ runId: "op-late-1" })]);
    const usage = {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    // A second usage row for the same answer (a late adjustment) arrives with no run live.
    await t.projection.onEvent({
      type: "usage",
      lane: "main",
      row: { id: "late-usage-1", seq: 999, usage, entryId: answers[0]!.entryId, adjustment: true },
      totals: usage,
    });
    const rows = await prisma.usageRecord.findMany({ where: { callId: "late-usage-1" } });
    expect(rows.map((row) => [row.runId, row.provider, row.inputTokens])).toEqual([
      ["op-late-1", "faux", 100],
    ]);
    await t.harness.close(C);
  });

  it("records the cost Pi's ledger gave the call, the number the spend limits read", async () => {
    const t = await setup([fauxAssistantMessage("Done.")]);
    const answers: string[] = [];
    t.on.push((event) => {
      if (event.type === "message_end" && event.message.role === "assistant" && event.entryId)
        answers.push(event.entryId);
    });
    await (await t.run("op-cost-1", "hello")).driven;
    await t.settle();
    const usage = {
      input: 1000,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1200,
      cost: { input: 0.03, output: 0.012, cacheRead: 0, cacheWrite: 0, total: 0.042 },
    };
    await t.projection.onEvent({
      type: "usage",
      lane: "main",
      row: { id: "cost-usage-1", seq: 998, usage, entryId: answers[0]!, adjustment: false },
      totals: usage,
    });
    const [row] = await prisma.usageRecord.findMany({ where: { callId: "cost-usage-1" } });
    expect(row?.costUsd).toBe(0.042);
    await t.harness.close(C);
  });
  it("retains the complete template after an acknowledgement and reuses its identity on replay", async () => {
    const t = await setup([]);
    const { threadId, botId } = t.key;
    const run = await prisma.run.create({
      data: { spaceId, userId, threadId, botId, status: "running", trigger: "user" },
    });
    const sessionId = `draft-${threadId}`;
    await prisma.conversationSession.create({
      data: { id: sessionId, spaceId, userId, threadId, botId },
    });
    const deps = { prisma, events: createThreadEvents(prisma) };
    const post = (entryId: string, text: string) =>
      publishProjectedReply(deps, { ...run, botId }, [{ kind: "text", text }], {
        sessionId,
        entryId,
      });
    const read = () =>
      prisma.message.findMany({
        where: { threadId, runId: run.id },
        orderBy: { seq: "asc" },
        select: { id: true, piEntryId: true, blocks: true },
      });
    const acknowledgement = "模板已写好，尚未发送。";
    const draft = "主题：面试后跟进\n\n您好，感谢您参加面试。我们会尽快告知后续安排。\n祝好";
    expect(await post("ack", acknowledgement)).toBe(true);
    expect(await post("draft", draft)).toBe(true);
    const first = await read();
    expect(first.map(({ piEntryId, blocks }) => [piEntryId, blocks])).toEqual([
      ["ack", [{ kind: "text", text: acknowledgement }]],
      ["draft", [{ kind: "text", text: draft }]],
    ]);
    expect(first[1]!.id).not.toBe(first[0]!.id);
    expect(await post("draft", draft)).toBe(false);
    expect(await read()).toEqual(first);
    await t.harness.close(C);
  });

  it("replays a reply and its usage that Pi committed before the worker died, once", async () => {
    const t = await setup([fauxAssistantMessage("Done.")]);
    await (await t.run("op-replay-1", "hello")).driven;
    await t.settle();
    const sessionId = `replay-session-${t.thread.id}`;
    await prisma.conversationSession.create({
      data: {
        id: sessionId,
        spaceId,
        userId,
        threadId: t.thread.id,
        botId: t.key.botId,
        nextSeq: 2,
      },
    });
    const message = fauxAssistantMessage("Found three people.");
    const usage = {
      input: 50,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 60,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    };
    // The worker died after Pi committed the reply and its usage, before either was projected.
    await prisma.sessionEntry.create({
      data: {
        sessionId,
        id: "lost-reply-1",
        seq: 1,
        timestamp: BigInt(Date.now()),
        type: "message",
        body: { type: "message", id: "lost-reply-1", message } as never,
      },
    });
    await prisma.sessionUsage.create({
      data: {
        sessionId,
        id: "lost-usage-1",
        seq: 2,
        usage,
        entryId: "lost-reply-1",
        adjustment: false,
      },
    });
    const deps = { prisma, events: createThreadEvents(prisma) };
    const target = { ...t.key, sessionId };
    expect(await replayProjection(deps, target)).toEqual({ replies: 1, usage: 1 });
    // Taking the lane over again finds nothing left to write.
    await prisma.conversationSession.update({
      where: { id: sessionId },
      data: { projectedSeq: 0 },
    });
    expect(await replayProjection(deps, target)).toEqual({ replies: 0, usage: 1 });
    const replies = await prisma.message.findMany({
      where: { threadId: t.thread.id, piEntryId: "lost-reply-1" },
    });
    expect(replies.map((row) => [row.runId, row.blocks])).toEqual([
      ["op-replay-1", [{ kind: "text", text: "Found three people." }]],
    ]);
    const spent = await prisma.usageRecord.findMany({ where: { callId: "lost-usage-1" } });
    expect(spent.map((row) => [row.runId, row.costUsd])).toEqual([["op-replay-1", 0.01]]);
    const session = await prisma.conversationSession.findUnique({ where: { id: sessionId } });
    expect(session?.projectedSeq).toBe(2);
    await t.harness.close(C);
  });
});
