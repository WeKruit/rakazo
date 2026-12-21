import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb } from "../../db/src/client.js";
import { QueuedMessageError, updateQueuedMessage } from "../jobs/queued-messages.js";
import type { SessionLease } from "./conversation-session.js";
import {
  acquireSessionLease,
  conversationReceivedText,
  ensureConversationSession,
  markSessionInputDelivered,
  pendingSessionInputs,
  releaseSessionLease,
  renewSessionLease,
  reserveSessionSeqs,
  SESSION_LEASE_TTL_MS,
  SessionFenceLost,
  submitSessionInput,
} from "./conversation-session.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("conversation sessions (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `session-user-${suffix}`;
  const organizationId = `session-organization-${suffix}`;
  const spaceId = `session-space-${suffix}`;
  let threadId: string;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botCount = 0;

  const freshSession = () =>
    ensureConversationSession(prisma, { spaceId, userId, threadId, botId: `bot-${++botCount}` });

  const newThread = async () => {
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Agent", color: "blue" },
    });
    return (await prisma.thread.create({ data: { spaceId, userId, botId: bot.id } })).id;
  };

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
        name: "Session Org",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "General", isDefault: true },
    });
    threadId = await newThread();
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("creates one session per agent per conversation", async () => {
    const key = { spaceId, userId, threadId, botId: "bot-ensure" };
    const first = await ensureConversationSession(prisma, key);
    const second = await ensureConversationSession(prisma, key);
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
  });

  it("keeps a cleared session's live worker out of the replacement session", async () => {
    const key = { spaceId, userId, threadId, botId: "bot-clear" };
    const before = await ensureConversationSession(prisma, key);
    const stale = (await acquireSessionLease(prisma, before.id, "old-worker"))!;
    await prisma.conversationSession.delete({ where: { id: before.id } });
    const replacements = await Promise.all([
      ensureConversationSession(prisma, key),
      ensureConversationSession(prisma, key),
    ]);
    const after = replacements[0];
    expect(replacements.map((session) => session.id)).toEqual([after.id, after.id]);
    expect(replacements.filter((session) => session.created)).toHaveLength(1);
    expect(after.id).not.toBe(before.id);
    const current = (await acquireSessionLease(prisma, after.id, "new-worker"))!;
    expect(current.fence).toBe(stale.fence);
    const { inputId } = await submitSessionInput(prisma, {
      sessionId: after.id,
      kind: "message",
      trigger: "user",
      payload: { text: "new conversation" },
    });
    await expect(pendingSessionInputs(prisma, stale.sessionId)).resolves.toEqual([]);
    await expect(renewSessionLease(prisma, stale)).resolves.toBe(false);
    await expect(
      reserveSessionSeqs(prisma, stale.sessionId, stale.fence, 1),
    ).rejects.toBeInstanceOf(SessionFenceLost);
    await expect(markSessionInputDelivered(prisma, stale, inputId, {})).resolves.toBe(false);
    await expect(markSessionInputDelivered(prisma, current, inputId, {})).resolves.toBe(true);
  });

  it("publishes a single claim to the thread when its actual input is received", async () => {
    const thread = await prisma.thread.findUniqueOrThrow({ where: { id: await newThread() } });
    const session = await ensureConversationSession(prisma, { spaceId, userId, threadId: thread.id, botId: thread.botId! });
    const message = await prisma.message.create({
      data: {threadId: thread.id, seq: 0, role: "user", blocks: [{kind: "text", text: "My brief"}]},
    });
    const input = await submitSessionInput(prisma, {sessionId: session.id, kind: "message", trigger: "user", messageId: message.id, payload: {}});
    const lease = await acquireSessionLease(prisma, session.id, "receipt-worker");
    const [delivery, edit] = await Promise.allSettled([
      markSessionInputDelivered(prisma, lease!, input.inputId, {}),
      updateQueuedMessage(prisma, {
        spaceId, userId, threadId: thread.id, messageId: message.id,
        change: { action: "edit", text: "Revised brief" },
      }),
    ]);
    expect(delivery).toEqual({status: "fulfilled", value: true});
    // When delivery gets the lock first, the user's edit receives the normal applied decision.
    if (edit.status === "rejected") {
      expect(edit.reason).toBeInstanceOf(QueuedMessageError);
      expect(edit.reason.code).toBe("applied");
    }
    await expect(markSessionInputDelivered(prisma, lease!, input.inputId, {})).resolves.toBe(false);
    const events = await prisma.event.findMany({where: {threadId: thread.id, type: "run.steering.claimed"}});
    expect(events.map(e => e.payload)).toEqual([{messageIds:[message.id]}]);
  });

  it("second acquire while live returns null", async () => {
    const { id } = await freshSession();
    const lease = await acquireSessionLease(prisma, id, "worker-a");
    expect(lease).toMatchObject({
      sessionId: id,
      threadId,
      workerId: "worker-a",
      fence: 1,
      previous: "handed_back",
    });
    await expect(acquireSessionLease(prisma, id, "worker-b")).resolves.toBeNull();
    // The same owner name does not take a held lease either.
    await expect(acquireSessionLease(prisma, id, "worker-a")).resolves.toBeNull();
  });

  it("acquire after expiry bumps fence", async () => {
    const { id } = await freshSession();
    const first = await acquireSessionLease(prisma, id, "worker-a");
    const later = new Date(Date.now() + SESSION_LEASE_TTL_MS + 1);
    const second = await acquireSessionLease(prisma, id, "worker-b", later);
    expect(second?.fence).toBe(first!.fence + 1);
    // The owner stopped renewing: the new owner learns the last lease expired.
    expect(second?.previous).toBe("expired");
    await expect(renewSessionLease(prisma, first!)).resolves.toBe(false);
    await expect(renewSessionLease(prisma, second!)).resolves.toBe(true);
  });

  it("release lets the next worker acquire at once", async () => {
    const { id } = await freshSession();
    const first = await acquireSessionLease(prisma, id, "worker-a");
    await releaseSessionLease(prisma, first!);
    const second = await acquireSessionLease(prisma, id, "worker-b");
    expect(second?.workerId).toBe("worker-b");
    expect(second?.previous).toBe("handed_back");
    await expect(renewSessionLease(prisma, first!)).resolves.toBe(false);
    // A stale owner's release does not free the new owner's lease.
    await releaseSessionLease(prisma, first!);
    await expect(acquireSessionLease(prisma, id, "worker-c")).resolves.toBeNull();
  });

  it("reserves storage seqs only under the current fence", async () => {
    const { id } = await freshSession();
    const lease = await acquireSessionLease(prisma, id, "worker-a");
    const reserve = (fence: number, n: number) =>
      prisma.$transaction((tx) => reserveSessionSeqs(tx, id, fence, n));
    await expect(reserve(lease!.fence, 3)).resolves.toMatchObject({ firstSeq: 1 });
    await expect(reserve(lease!.fence, 2)).resolves.toMatchObject({ firstSeq: 4 });
    await expect(reserve(lease!.fence - 1, 1)).rejects.toBeInstanceOf(SessionFenceLost);
  });

  it("inputs come back in submit order", async () => {
    const { id } = await freshSession();
    for (const text of ["one", "two", "three"]) {
      await prisma.$transaction((tx) =>
        submitSessionInput(tx, {
          sessionId: id,
          kind: "message",
          trigger: "user",
          payload: { text },
        }),
      );
    }
    const pending = await pendingSessionInputs(prisma, id);
    expect(pending.map((input) => input.payload)).toEqual([
      { text: "one" },
      { text: "two" },
      { text: "three" },
    ]);
    expect(pending.map((input) => input.seq)).toEqual([1, 2, 3]);
  });

  it("delivered inputs are not pending", async () => {
    const { id } = await freshSession();
    const lease = (await acquireSessionLease(prisma, id, "worker-a"))!;
    const first = await submitSessionInput(prisma, {
      sessionId: id,
      kind: "message",
      trigger: "user",
      payload: { text: "first" },
    });
    await submitSessionInput(prisma, {
      sessionId: id,
      kind: "stop",
      trigger: "user",
      payload: {},
    });
    await expect(
      markSessionInputDelivered(prisma, lease, first.inputId, { piEntryId: "entry-1" }),
    ).resolves.toBe(true);
    const pending = await pendingSessionInputs(prisma, id);
    expect(pending.map((input) => input.kind)).toEqual(["stop"]);
    const delivered = await prisma.sessionInput.findUniqueOrThrow({ where: { id: first.inputId } });
    expect(delivered).toMatchObject({ piEntryId: "entry-1", operationId: null });
    expect(delivered.deliveredAt).toBeInstanceOf(Date);
  });

  it("restores only pending old skill expansions from the routine at the same destination", async () => {
    const { botId } = await prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
    const key = { spaceId, userId, botId: botId! };
    const { id: sessionId } = await ensureConversationSession(prisma, { ...key, threadId });
    const routine = await prisma.routine.create({
      data: { ...key, name: "Intake", prompt: "Run @Intake.", crons: [] },
    });
    const moved = await prisma.routine.create({
      data: { ...key, threadId: await newThread(), name: "Moved", prompt: "Other role", crons: [] },
    });
    const expanded =
      '<skill name="Intake" location="skills/Intake/SKILL.md">\nReferences are relative to skills/Intake.\n\nOld private steps\n</skill>';
    const file = await readFile(
      new URL(
        "../../db/prisma/migrations/20261201210000_agent_skill_role_scope/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const migration = file.slice(file.indexOf("WITH legacy_skill_inputs AS"));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'CREATE TEMP TABLE session_inputs (id text, "sessionId" text, kind text, trigger text, payload jsonb, "deliveredAt" timestamp) ON COMMIT DROP',
      );
      for (const [id, routineId, text, delivered] of [
        ["pending", routine.id, expanded, false],
        ["delivered", routine.id, expanded, true],
        ["plain", routine.id, "Unrelated original", false],
        ["removed", "absent-routine", expanded, false],
        ["moved", moved.id, expanded, false],
      ] as const) {
        await tx.$executeRaw`INSERT INTO session_inputs VALUES (${id}, ${sessionId}, 'message', 'routine', ${JSON.stringify({ routineId, text })}::jsonb, ${delivered ? new Date() : null})`;
      }
      await tx.$executeRawUnsafe(migration);
      const rows = await tx.$queryRaw<
        { id: string; text: string }[]
      >`SELECT id, payload->>'text' AS text FROM session_inputs ORDER BY id`;
      expect(rows).toEqual([
        { id: "delivered", text: expanded },
        { id: "pending", text: routine.prompt },
        { id: "plain", text: "Unrelated original" },
      ]);
    });
  });

  it("mark with stale fence is a no-op", async () => {
    const { id } = await freshSession();
    const stale = (await acquireSessionLease(prisma, id, "worker-a"))!;
    const input = await submitSessionInput(prisma, {
      sessionId: id,
      kind: "message",
      trigger: "user",
      payload: { text: "hello" },
    });
    const later = new Date(Date.now() + SESSION_LEASE_TTL_MS + 1);
    const current: SessionLease | null = await acquireSessionLease(prisma, id, "worker-b", later);
    expect(current).not.toBeNull();
    await expect(markSessionInputDelivered(prisma, stale, input.inputId, {})).resolves.toBe(false);
    expect((await pendingSessionInputs(prisma, id)).map((row) => row.id)).toEqual([input.inputId]);
  });

  it("deleting the conversation deletes its sessions", async () => {
    const cascadeThreadId = await newThread();
    const { id } = await ensureConversationSession(prisma, {
      spaceId,
      userId,
      threadId: cascadeThreadId,
      botId: "bot-cascade",
    });
    await submitSessionInput(prisma, {
      sessionId: id,
      kind: "message",
      trigger: "user",
      payload: {},
    });
    await prisma.thread.delete({ where: { id: cascadeThreadId } });
    await expect(prisma.conversationSession.count({ where: { id } })).resolves.toBe(0);
    await expect(prisma.sessionInput.count({ where: { sessionId: id } })).resolves.toBe(0);
  });
  it("finds text the agents were given, never text they wrote themselves", async () => {
    const ownThread = await newThread();
    const { id } = await ensureConversationSession(prisma, {
      spaceId,
      userId,
      threadId: ownThread,
      botId: "bot-received",
    });
    const entry = (seq: number, type: string, body: object) => ({
      sessionId: id,
      id: `entry-${seq}`,
      seq,
      timestamp: BigInt(seq),
      type,
      body,
    });
    await prisma.sessionEntry.createMany({
      data: [
        entry(1, "claude", {
          type: "user",
          message: { role: "user", content: "My portfolio: https://riley.example/work?a=1&b=2" },
        }),
        entry(2, "claude", {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", content: "Résumé https://cv.example/riley.pdf" }],
          },
        }),
        entry(3, "claude", {
          type: "assistant",
          message: { role: "assistant", content: "Reading https://written-by-model.example/x" },
        }),
        entry(4, "message", {
          type: "message",
          message: {
            role: "toolResult",
            content: [{ type: "text", text: "https://pi.example/p" }],
          },
        }),
        entry(5, "message", {
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "https://pi-own.example/" }],
          },
        }),
      ],
    });
    const received = (text: string, threadId = ownThread) =>
      conversationReceivedText(prisma, { spaceId, threadId }, [text]);
    await expect(received("https://riley.example/work?a=1&b=2")).resolves.toBe(true);
    await expect(received("https://cv.example/riley.pdf")).resolves.toBe(true);
    await expect(received("https://pi.example/p")).resolves.toBe(true);
    await expect(received("https://written-by-model.example/x")).resolves.toBe(false);
    await expect(received("https://pi-own.example/")).resolves.toBe(false);
    await expect(received("https://riley.example/work?a=1&b=2&leak=names")).resolves.toBe(false);
    await expect(received("https://riley.example/work?a=1&b=2", threadId)).resolves.toBe(false);
    await expect(
      conversationReceivedText(prisma, { spaceId, threadId: ownThread }, []),
    ).resolves.toBe(false);
  });
});
