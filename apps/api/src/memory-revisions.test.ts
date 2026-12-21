import { createRouterClient } from "@orpc/server";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage } from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MemoryDocumentDeps } from "./memory-revisions.js";
import { memoryHistory, updateMemoryDocument } from "./memory-revisions.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const actor: Actor = {
  spaceId: "memory-space",
  userId: "memory-owner",
  email: "memory@rakazo.test",
  isDeploymentOwner: false,
};

function fixture() {
  const document = {
    id: "memory-document",
    spaceId: actor.spaceId,
    userId: actor.userId,
    scope: "user",
    botId: null,
    path: "preferences.md",
    content: "new preference",
    revision: 2,
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    revisions: [
      {
        id: "revision-2",
        documentId: "memory-document",
        revision: 2,
        content: "new preference",
        sourceRunId: "run-2",
        sourceThreadId: "thread-2",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        id: "revision-1",
        documentId: "memory-document",
        revision: 1,
        content: "old preference",
        sourceRunId: null,
        sourceThreadId: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
  };
  const findFirst = vi.fn().mockResolvedValue(document);
  const commit = vi.fn().mockResolvedValue({
    id: document.id,
    path: document.path,
    content: "",
    revision: 3,
  });
  const deps: MemoryDocumentDeps = {
    prisma: { memoryDocument: { findFirst } } as unknown as PrismaClient,
    memory: { commit },
  };
  return { deps, document, findFirst, commit };
}

const routerDeps = (deps: MemoryDocumentDeps) =>
  ({ ...deps, env: { deploymentModelConfigured: false } }) as unknown as RouterDeps;

describe("native memory revisions", () => {
  it("carries the editor's loaded revision through a blank-body revocation", async () => {
    const { deps, commit } = fixture();
    const result = await updateMemoryDocument(deps, actor, {
      documentId: "memory-document",
      expectedRevision: 2,
      content: "",
    });
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRevision: 2, content: "", scope: "user" }),
      expect.objectContaining({ spaceId: actor.spaceId, userId: actor.userId }),
    );
    expect(result).toMatchObject({ content: "", revision: 3 });
  });

  it("returns a conflict with the current revision instead of retrying stale text", async () => {
    const { deps, commit } = fixture();
    commit.mockRejectedValue(new MemoryRevisionConflictError());
    await expect(
      updateMemoryDocument(deps, actor, {
        documentId: "memory-document",
        expectedRevision: 1,
        content: "stale replacement",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { currentRevision: 2 } });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("reads immutable native history with source references in revision order", async () => {
    const { deps, findFirst } = fixture();
    const history = await memoryHistory(deps.prisma, actor, "memory-document");
    expect(history.map((item) => item.revision)).toEqual([2, 1]);
    expect(history[0]).toMatchObject({
      sourceRunId: "run-2",
      sourceThreadId: "thread-2",
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "memory-document",
        spaceId: actor.spaceId,
        userId: actor.userId,
        OR: [
          { scope: "user", botId: null },
          {
            scope: "bot",
            bot: { is: { spaceId: actor.spaceId, userId: actor.userId } },
          },
          { scope: { startsWith: "group:" }, botId: null },
        ],
      }),
      include: { revisions: { orderBy: { revision: "desc" } } },
    });
  });

  it("bounds revision reads before loading history", async () => {
    const { deps, findFirst } = fixture();
    await memoryHistory(deps.prisma, actor, "memory-document", 400);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          revisions: { orderBy: [{ revision: "desc" }, { id: "asc" }], take: 200, skip: 400 },
        },
      }),
    );
  });

  it("rejects history and update outside the actor/bot boundary without leaking content", async () => {
    const { deps, findFirst, commit } = fixture();
    findFirst.mockResolvedValue(null);
    await expect(memoryHistory(deps.prisma, actor, "foreign-document")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      updateMemoryDocument(deps, actor, {
        documentId: "foreign-document",
        content: "replacement",
        expectedRevision: 1,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(commit).not.toHaveBeenCalled();
  });

  it("wires authenticated history and CAS through the existing RPC router", async () => {
    const { deps, commit } = fixture();
    const client = createRouterClient(createRouter(routerDeps(deps)), { context: { actor } });
    const history = await client.memory.history({ documentId: "memory-document" });
    expect(history).toHaveLength(2);
    await client.memory.update({ documentId: "memory-document", content: "", expectedRevision: 2 });
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRevision: 2 }),
      expect.anything(),
    );
    const unauthenticated = createRouterClient(createRouter(routerDeps(deps)), { context: {} });
    await expect(
      unauthenticated.memory.history({ documentId: "memory-document" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("rejects a missing loaded revision at the RPC boundary", async () => {
    const { deps, commit } = fixture();
    const client = createRouterClient(createRouter(routerDeps(deps)), { context: { actor } });
    await expect(
      client.memory.update({
        documentId: "memory-document",
        content: "unsafe replacement",
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(commit).not.toHaveBeenCalled();
  });
});

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL
    ? describe.sequential
    : describe.skip;

describePostgres("native memory API ownership and revocation (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const owner = { ...actor, spaceId: `memory-api-space-${suffix}`, userId: `owner-${suffix}` };
  const otherUser = { ...owner, userId: `other-${suffix}` };
  const otherSpace = { ...owner, spaceId: `foreign-space-${suffix}` };
  let db: ReturnType<typeof createDb>;
  let deps: MemoryDocumentDeps;
  let documentId: string;
  let botId: string;
  const context = (identity: Actor): AdapterContext => ({
    spaceId: identity.spaceId,
    userId: identity.userId,
    operationId: "memory-api-test",
    traceId: "memory-api-test",
    signal: new AbortController().signal,
  });

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    for (const space of [owner, otherSpace]) {
      await db.prisma.organization.create({
        data: {
          id: space.spaceId,
          name: "Memory API Test",
          slug: space.spaceId,
          createdAt: new Date(),
          spaces: { create: { id: space.spaceId, name: "Test space" } },
        },
      });
    }
    botId = `memory-api-bot-${suffix}`;
    await db.prisma.bot.create({
      data: { id: botId, userId: owner.userId, spaceId: owner.spaceId, name: "Main", color: "ink" },
    });
    deps = { prisma: db.prisma, memory: new MarkdownMemoryStore(db.prisma) };
    const saved = await deps.memory.commit(
      {
        scope: "user",
        path: "preferences.md",
        content: "Prefer cited professional evidence.",
        expectedRevision: 0,
        sourceRunId: "source-run",
        sourceThreadId: "source-thread",
      },
      context(owner),
    );
    documentId = saved.id;
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await db.prisma.organization.deleteMany({
        where: { id: { in: [owner.spaceId, otherSpace.spaceId] } },
      });
      await db.prisma.user.deleteMany({ where: { id: owner.userId } });
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("revokes without deleting history and rejects a stale replacement", async () => {
    await updateMemoryDocument(deps, owner, { documentId, content: "", expectedRevision: 1 });
    await expect(
      updateMemoryDocument(deps, owner, {
        documentId,
        content: "stale text",
        expectedRevision: 1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { currentRevision: 2 } });
    expect(await memoryHistory(db.prisma, owner, documentId)).toMatchObject([
      { revision: 2, content: "" },
      {
        revision: 1,
        content: "Prefer cited professional evidence.",
        sourceRunId: "source-run",
        sourceThreadId: "source-thread",
      },
    ]);
    expect(
      (await db.prisma.memoryDocument.findUniqueOrThrow({ where: { id: documentId } })).content,
    ).toBe("");
  });

  it.each([otherUser, otherSpace])(
    "rejects another actor/space for history and writes ($userId / $spaceId)",
    async (identity) => {
      await expect(memoryHistory(db.prisma, identity, documentId)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        updateMemoryDocument(deps, identity, {
          documentId,
          content: "foreign",
          expectedRevision: 2,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    },
  );

  it("validates bot ownership even when the document's owner scalar claims the caller", async () => {
    const malformed = await db.prisma.memoryDocument.create({
      data: {
        spaceId: owner.spaceId,
        userId: otherUser.userId,
        botId,
        scope: "bot",
        path: "foreign-bot.md",
        content: "Must remain private to the bot owner.",
      },
    });
    await expect(memoryHistory(db.prisma, otherUser, malformed.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const client = createRouterClient(createRouter(routerDeps(deps)), {
      context: { actor: otherUser },
    });
    expect(await client.memory.list({})).toEqual([]);
    await expect(client.memory.list({ botId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.memory.exportMarkdown({ botId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("wakes only the active role for changed preferences and verification settings", async () => {
    const { spaceId, userId } = owner;
    await db.prisma.user.create({ data: { id: userId, name: "Owner", email: userId + "@example.test" } });
    const group = await db.prisma.chatGroup.create({
      data: { spaceId, userId, name: "Role", members: { create: { botId } } },
    });
    const { id: threadId } = await db.prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const original = await createThreadMessage(db.prisma, {
      threadId, role: "user", blocks: [{ kind: "text", text: "Find engineers" }],
    });
    const wakeSessions = vi.fn();
    const client = createRouterClient(createRouter({
      ...routerDeps(deps), events: { wakeSessions, notify: vi.fn() },
    } as unknown as RouterDeps), { context: { actor: owner } });
    const sourceRefs = [{
      id: "brief", kind: "original_material" as const, readState: "read" as const,
      readAt: new Date().toISOString(),
      anchor: { kind: "message" as const, messageId: original.id, locator: "text:0" },
    }];
    const criterion = {
      id: "language", priority: "hard" as const, sourceRefs, definitionQuestions: [],
      expression: { kind: "atom" as const, id: "language", statement: "French" },
    };
    const definition = { title: "Engineer", criteria: [criterion], preferences: [], sourceRefs, definitionQuestions: [] };
    const { role } = await client.recruiting.createRole({ ...definition, expectedRevision: 0, sourceThreadId: threadId });
    const update = { ...definition, roleId: role.id, preferences: ["Payments"] };
    const preferred = await client.recruiting.reviseRole({ ...update, expectedRevision: 1 });
    await client.recruiting.reviseRole({ ...update, expectedRevision: 2 });
    const changed = await client.recruiting.editCriteria({
      roleId: role.id, threadId, expectedRevision: 1,
      criteria: [{ criterionId: criterion.id, priority: "hard", verificationMethod: "spoken_language",
        atoms: [{ atomId: criterion.id, statement: "French" }] }],
    });
    const notices = await db.prisma.sessionInput.findMany({
      where: { session: { threadId, botId } }, orderBy: { seq: "asc" },
    });
    expect(notices.map(n => n.payload)).toMatchObject([
      { wakeKey: `role-page-edit:${preferred.revision.id}`, text: expect.stringContaining("Payments") },
      { wakeKey: `role-page-edit:${changed.revision.id}`, text: expect.stringContaining("spoken_language") },
    ]);
    // A stale edit merged onto the newer brief keeps the intervening preference on both sides.
    expect(JSON.stringify(notices[1]!.payload).match(/Payments/g)).toHaveLength(2);
    expect(wakeSessions).toHaveBeenCalledTimes(2);
  });

  it("lists, edits and reads the history of a role conversation's memory only for its owner", async () => {
    const groupId = `memory-api-group-${suffix}`;
    await db.prisma.chatGroup.create({
      data: {
        id: groupId,
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "Role",
        members: { create: { botId } },
      },
    });
    const thread = await db.prisma.thread.create({
      data: { groupId, spaceId: owner.spaceId, userId: owner.userId },
    });
    const store = deps.memory as MarkdownMemoryStore;
    const saved = await store.commit(
      {
        scope: "group",
        groupId,
        path: "MEMORY.md",
        content: "Visa sponsorship: yes.",
        expectedRevision: 0,
      },
      context(owner),
    );
    await store.commit(
      { scope: "group", groupId, path: "gone.md", content: "", expectedRevision: 0 },
      context(owner),
    );
    const wakeSessions = vi.fn().mockResolvedValue(undefined);
    const client = createRouterClient(
      createRouter({ ...routerDeps(deps), events: { wakeSessions } } as unknown as RouterDeps),
      { context: { actor: owner } },
    );
    expect(await client.memory.list({ groupId })).toMatchObject([
      { id: saved.id, scope: "group", path: "MEMORY.md", revision: 1 },
    ]);
    // Account and bot lists stay as they were.
    expect((await client.memory.list({})).map((doc) => doc.scope)).not.toContain("group");
    expect(
      await client.memory.update({
        documentId: saved.id,
        content: "Visa sponsorship: no.",
        expectedRevision: 1,
      }),
    ).toMatchObject({ scope: "group", revision: 2, content: "Visa sponsorship: no." });
    expect(await client.memory.history({ documentId: saved.id })).toHaveLength(2);
    // The role's lead hears about the page edit once, through its ordinary session input.
    const wakes = await db.prisma.sessionInput.findMany({
      where: { session: { threadId: thread.id, botId } },
      select: { sessionId: true, payload: true },
    });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.payload).toMatchObject({
      internal: true,
      wakeKey: `role-page-edit:${saved.id}:2`,
    });
    expect(JSON.stringify(wakes[0]!.payload)).toContain("Visa sponsorship: no.");
    expect(wakeSessions).toHaveBeenCalledWith([wakes[0]!.sessionId]);

    // Another user, even with a document row that claims them, never reaches this group.
    const intruder = createRouterClient(createRouter(routerDeps(deps)), {
      context: { actor: otherUser },
    });
    await expect(intruder.memory.list({ groupId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const claimed = await db.prisma.memoryDocument.create({
      data: {
        spaceId: owner.spaceId,
        userId: otherUser.userId,
        scope: `group:${groupId}`,
        path: "claimed.md",
        content: "Must stay with the group owner.",
      },
    });
    await expect(intruder.memory.history({ documentId: claimed.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      intruder.memory.update({ documentId: saved.id, content: "x", expectedRevision: 2 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("lets one owner's user memory span their bots without sharing it with another user", async () => {
    const client = createRouterClient(createRouter(routerDeps(deps)), {
      context: { actor: owner },
    });
    expect(await client.memory.list({ scope: "user" })).toMatchObject([
      { id: documentId, revision: 2 },
    ]);
    expect(await client.memory.history({ documentId })).toHaveLength(2);
  });
});
