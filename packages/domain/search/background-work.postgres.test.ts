import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conversationWork, conversationWorkFor } from "../../db/src/background-work.js";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb } from "../../db/src/client.js";
import { createThreadMessage, nativeRecruiterDeliveryKey, roleSourceNonce } from "../../db/src/messages.js";
import { threadStopRunWhere } from "../jobs/cancel-runs.js";
import { stopRunsInTransaction } from "../jobs/stop-runs.js";
import { ensureConversationSession } from "../conversations/conversation-session.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

// Branch play 11-29: a role's search ran as a teammate's run that some views left out, so the
// role looked idle and its search was stopped. Every view now reads this one list.
describePostgres("conversationWork (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `work-user-${suffix}`;
  const organizationId = `work-organization-${suffix}`;
  const spaceId = `work-space-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  const conversation = async (name: string) => {
    const bot = await prisma.bot.create({ data: { spaceId, userId, name, color: "blue" } });
    const thread = await prisma.thread.create({ data: { spaceId, userId, botId: bot.id } });
    return { botId: bot.id, threadId: thread.id };
  };
  const startRun = async (
    at: { botId: string; threadId: string },
    fields: { status: string; trigger: string; sourceMessageId?: string },
  ) => {
    return prisma.run.create({ data: { spaceId, userId, ...at, ...fields } });
  };
  const userMessage = async (threadId: string, blocks: unknown[]) =>
    createThreadMessage(prisma, { threadId, role: "user", blocks: blocks as never });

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
      data: { id: organizationId, name: "Work Org", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "General", isDefault: true },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("counts a teammate's run in the role and in the conversation that sent the request", async () => {
    const main = await conversation("Kruit");
    const role = await conversation("Lead");
    const request = await userMessage(role.threadId, [
      { kind: "bot_message_received", text: "Find ten", returnThreadId: main.threadId },
    ]);
    const teammate = await startRun(role, {
      status: "running",
      trigger: "bot_message",
      sourceMessageId: request.id,
    });
    // The recruiter's own turn in the role is not work of the conversation that gave the job.
    const recruiter = await conversation("Recruiter turn");
    const own = await userMessage(role.threadId, [{ kind: "text", text: "Also Munich" }]);
    await startRun(
      { ...recruiter, threadId: role.threadId },
      {
        status: "running",
        trigger: "user",
        sourceMessageId: own.id,
      },
    );
    await prisma.childJob.create({
      data: {
        id: `job-${suffix}`,
        spaceId,
        userId,
        parentThreadId: main.threadId,
        parentBotId: main.botId,
        childThreadId: role.threadId,
        childBotId: role.botId,
        messageIds: [request.id],
        requestSeq: request.seq,
        depth: 1,
      },
    });
    const work = await conversationWorkFor(prisma, [main.threadId, role.threadId]);
    expect(work.get(role.threadId)).toMatchObject({
      working: true,
      waitingInput: false,
      running: expect.arrayContaining([
        { id: teammate.id, kind: "run", threadId: role.threadId, botId: role.botId },
      ]),
      turns: expect.arrayContaining([
        expect.objectContaining({ id: teammate.id, returnThreadId: main.threadId, handoff: false }),
      ]),
    });
    // The conversation that gave the job sees the job's work as its own, and its stop reaches it.
    expect(work.get(main.threadId)).toMatchObject({
      working: true,
      turns: [],
      elsewhere: [{ id: teammate.id, kind: "run", threadId: role.threadId, status: "running" }],
    });
  });

  it("stops the role turn working on a forwarded recruiter request before it can publish old progress", async () => {
    const main = await conversation("Main");
    const role = await conversation("Role");
    const original = await userMessage(main.threadId, [{ kind: "text", text: "Find people" }]);
    const forwarded = await createThreadMessage(prisma, {
      threadId: role.threadId, role: "user", blocks: [{ kind: "text", text: "Find people" }],
      clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(original.id)),
    });
    const work = await startRun(role, { trigger: "bot_message", status: "running", sourceMessageId: forwarded.id });
    const other = await startRun(main, { trigger: "bot_message", status: "running", sourceMessageId: original.id });
    const scheduler = await conversation("Scheduler");
    const routine = await startRun({ threadId: role.threadId, botId: scheduler.botId }, { trigger: "routine", status: "running" });
    const stopped = await prisma.$transaction(tx => stopRunsInTransaction(tx,
      { ...threadStopRunWhere(role.threadId), spaceId, userId }, { spaceId, stoppedByUserId: userId, error: null }));
    expect(stopped.live.map(run => run.id)).toEqual([work.id]);
    await expect(createThreadMessage(prisma, {
      threadId: role.threadId, botId: role.botId, runId: work.id, role: "bot",
      blocks: [{ kind: "text", text: "Search is running" }],
    })).rejects.toThrow();
    expect(await prisma.run.count({ where: { id: { in: [other.id, routine.id] }, status: "running" } })).toBe(2);

    const live = await startRun(role, { trigger: "bot_message", status: "running", sourceMessageId: forwarded.id });
    const session = await ensureConversationSession(prisma, { ...role, userId, spaceId });
    const withOwner = await prisma.$transaction(tx => stopRunsInTransaction(tx,
      { ...threadStopRunWhere(role.threadId), spaceId, userId }, { spaceId, stoppedByUserId: userId, error: null }));
    expect(withOwner.sessionIds).toEqual([session.id]);
    const inputs = await prisma.sessionInput.findMany({ where: { sessionId: session.id, kind: "stop" } });
    expect(inputs.map(input => input.payload)).toEqual([{ text: "", runId: live.id }]);
  });

  it("counts a handed-off stage and a provider job still running after its turn ended", async () => {
    const role = await conversation("Sourcer");
    const handoff = await userMessage(role.threadId, [{ kind: "handoff", text: "Your stage" }]);
    const stage = await startRun(role, {
      status: "queued",
      trigger: "bot_message",
      sourceMessageId: handoff.id,
    });
    const work = await conversationWork(prisma, role.threadId);
    expect(work).toMatchObject({
      working: true,
      turns: [{ id: stage.id, handoff: true }],
      background: [{ id: stage.id, kind: "run", status: "running" }],
    });

    await prisma.run.update({ where: { id: stage.id }, data: { status: "completed" } });
    const estimate = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: stage.id,
        kind: "work_estimate",
        idempotencyKey: `work_estimate:agent_run_${randomUUID()}`,
        status: "running",
        request: { estimateMs: 120_000 },
      },
    });
    expect(await conversationWork(prisma, role.threadId)).toMatchObject({
      working: true,
      turns: [],
      running: [{ id: estimate.id, kind: "agent_run" }],
      background: [{ id: estimate.id, kind: "agent_run", estimateMs: 120_000 }],
    });
  });

  it("leaves a ticket run out of working, and reports a turn on a card as waiting", async () => {
    const board = await conversation("Board");
    const ticket = await startRun(board, { status: "running", trigger: "tickets" });
    const ticketWork = await conversationWork(prisma, board.threadId);
    expect(ticketWork).toMatchObject({ working: false, waitingInput: false, turns: [] });
    // The Background tasks panel still lists it, to watch and cancel.
    expect(ticketWork.background).toEqual([expect.objectContaining({ id: ticket.id })]);

    const chat = await conversation("Asker");
    const asking = await startRun(chat, { status: "waiting_input", trigger: "user" });
    expect(await conversationWork(prisma, chat.threadId)).toMatchObject({
      working: false,
      waitingInput: true,
      running: [],
      turns: [{ id: asking.id, status: "waiting_input" }],
    });
  });
});
