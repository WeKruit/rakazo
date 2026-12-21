import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type PrismaClient } from "../../db/src/client.js";
import { provisionMessagingIdentity } from "./messaging.js";
import * as recruiting from "../index.js";

const url =
  process.env.CONNECT_TEST_DATABASE_URL ??
  (process.env.VERIFY_DATABASE ? process.env.DATABASE_URL : undefined);
describe.skipIf(!url)("OAuth connection cards (PostgreSQL)", () => {
  const suffix = randomUUID();
  const address = "oauth-" + suffix + "@example.test";
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  beforeAll(async () => {
    const db = createDb(url!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    identity = await provisionMessagingIdentity(
      prisma,
      { provider: "sendblue", address },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
  });
  afterAll(async () => {
    try {
      if (identity) {
        await prisma.messagingIdentity.deleteMany({ where: { provider: "sendblue", address } });
        await prisma.organization.deleteMany({ where: { id: identity.spaceId } });
        await prisma.user.deleteMany({ where: { id: identity.userId } });
      }
    } finally {
      await close?.();
    }
  });
  async function pauseFixture() {
    const { userId, spaceId, botId } = identity;
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Test role", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const run = await prisma.run.create({
      data: { spaceId, userId, botId, threadId: thread.id, status: "running", trigger: "user" },
    });
    return { thread, run, pause: { spaceId, botId, threadId: thread.id, runId: run.id } };
  }
  it("keeps the MCP credential and registration in the approval transaction", async () => {
    const { userId, spaceId } = identity;
    const server = {
      slug: `fixture-${suffix}`, name: "Fixture", description: "", transport: "sse" as const,
      endpoint: "https://example.test/events", headers: { Authorization: "fixture" }, enabled: true,
    };
    const stored = { id: randomUUID(), ciphertext: "opaque" };
    await expect(prisma.$transaction(async tx => {
      await recruiting.createMcpServerInTransaction(tx, identity, server, stored);
      throw new Error("approval failed");
    })).rejects.toThrow("approval failed");
    expect(await prisma.secret.findUnique({ where: { id: stored.id } })).toBeNull();
    const row = await prisma.$transaction(tx =>
      recruiting.createMcpServerInTransaction(tx, identity, server, stored));
    expect(row).toMatchObject({
      userId, spaceId, transport: "sse", endpoint: server.endpoint, command: null,
      args: [], env: {}, headers: { Authorization: true }, secretId: stored.id,
    });
    expect(await prisma.secret.findUnique({ where: { id: stored.id } })).toMatchObject({
      userId, spaceId, kind: "mcp", ...stored,
    });
    expect(await prisma.botMcpServer.count({ where: { serverId: row.id } })).toBe(0);
  });

  it("reuses one OAuth card across concurrent runs, retains the draft after leaving and verifies its own Google account", async () => {
    const { userId, spaceId, botId } = identity;
    const otherUserId = "foreign-recruiter";
    const a = await pauseFixture(),
      b = await pauseFixture();
    const effectsForRuns = { where: { runId: { in: [a.run.id, b.run.id] } } };
    const initialEffects = await prisma.externalEffect.findMany({
      ...effectsForRuns,
      orderBy: { id: "asc" },
    });

    const server = await prisma.mcpServer.create({
      data: {
        userId,
        spaceId,
        name: "Gmail",
        slug: `mail-connect-${suffix}`,
        transport: "streamable_http",
        endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      },
    });
    await prisma.botMcpServer.create({ data: { spaceId, userId, botId, serverId: server.id } });
    const drafts = [
      {
        to: ["wei@example.test"],
        subject: "Engineering opportunity",
        body: "Hi Wei,\nWould you like to talk?",
      },
    ];
    const connection = {
      serverId: server.id,
      name: "Gmail",
      reason: "Show Wei's email for approval.",
      drafts,
    };
    const make = (f: typeof a) => ({
      ...f.pause,
      offeredActions: [],
      blocks: [
        {
          kind: "ask" as const,
          text: "Connect Gmail",
          status: "pending" as const,
          toolCallId: `connect-${f.run.id}`,
          connection,
        },
      ],
    });
    const results = await Promise.all(
      [a, b].map((f) => recruiting.pauseRunForInput(prisma, make(f))),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results[0] ? a : b;
    const query = { spaceId, userId, serverId: server.id };
    const original = await recruiting.findAccountConnectAsk(prisma, query);
    expect(original?.threadId).toBe(winner.thread.id);
    expect(
      await recruiting.findAccountConnectAsk(prisma, { ...query, userId: otherUserId }),
    ).toBeNull();
    await prisma.run.update({ where: { id: winner.run.id }, data: { status: "completed" } });
    expect(await recruiting.findAccountConnectAsk(prisma, query)).toEqual(original);
    const answer = {
      spaceId,
      threadId: winner.thread.id,
      runId: winner.run.id,
      messageId: original!.id,
      answeredByUserId: userId,
      answer: "connected",
    };
    expect(await recruiting.answerRunInput(prisma, answer)).toBe(false);
    expect(await recruiting.answerRunInput(prisma, { ...answer, answer: "not_connected" })).toBe(
      true,
    );
    expect(await recruiting.findAccountConnectAsk(prisma, query)).toEqual(original);
    const secret = await prisma.secret.create({
      data: { spaceId, userId, kind: "synthetic-oauth", ciphertext: "fixture" },
    });
    await prisma.mcpServer.update({ where: { id: server.id }, data: { secretId: secret.id } });
    expect(
      await recruiting.answerRunInput(prisma, { ...answer, answeredByUserId: otherUserId }),
    ).toBe(false);
    expect(await recruiting.answerRunInput(prisma, answer)).toBe(true);
    expect(await recruiting.answerRunInput(prisma, answer)).toBe(false);
    expect(await recruiting.findAccountConnectAsk(prisma, query)).toBeNull();
    const inputs = await prisma.sessionInput.findMany({
      where: { session: { threadId: winner.thread.id }, kind: "cardAnswer" },
      select: { payload: true },
    });
    const payloads = inputs.map((i) => i.payload as { result?: { connected?: boolean } });
    expect(payloads.filter((p) => p.result?.connected)).toEqual([
      expect.objectContaining({
        toolCallId: `connect-${winner.run.id}`,
        result: { app: "Gmail", connected: true, drafts },
      }),
    ]);
    expect(
      await prisma.externalEffect.findMany({ ...effectsForRuns, orderBy: { id: "asc" } }),
    ).toEqual(initialEffects);
  });
});
