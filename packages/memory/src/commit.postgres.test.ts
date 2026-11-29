import type { AdapterContext, MemoryCommitRequest } from "@rakazo/adapter-kit";
import { MEMORY_REVISION_CONFLICT_ERROR } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { createDb, createRecruitingRole, readRecruitingFeedbackContext } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MarkdownMemoryStore } from "./index.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("memory commits (PostgreSQL)", () => {
  const context: AdapterContext = {
    operationId: "memory-commit-test",
    traceId: "memory-commit-test",
    spaceId: "memory-commit-space",
    userId: "memory-commit-user",
    signal: new AbortController().signal,
  };
  let prisma: PrismaClient;
  let store: MarkdownMemoryStore;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    store = new MarkdownMemoryStore(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({
      data: { id: context.userId, name: "Memory owner", email: "memory-owner@example.test" },
    });
    await prisma.organization.create({
      data: {
        id: context.spaceId,
        name: "Memory Test Organization",
        slug: context.spaceId,
        createdAt: new Date(),
        spaces: {
          create: {
            id: context.spaceId,
            name: "Memory Test Space",
            bots: {
              create: {
                id: "memory-commit-bot",
                userId: context.userId,
                name: "Memory Test Bot",
                color: "ink",
              },
            },
          },
        },
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.organization.deleteMany({ where: { id: context.spaceId } });
      await prisma.user.deleteMany({ where: { id: context.userId } });
    } finally {
      await close();
    }
  });

  function request(path: string, content: string, expectedRevision = 0): MemoryCommitRequest {
    return {
      scope: "user",
      path,
      content,
      expectedRevision,
      sourceRunId: `run-${content}`,
      sourceThreadId: `thread-${content}`,
    };
  }

  async function document(path: string) {
    return prisma.memoryDocument.findFirstOrThrow({
      where: { spaceId: context.spaceId, path },
      include: { revisions: { orderBy: { revision: "asc" } } },
    });
  }

  async function agentFixture(boundRole = true) {
    const bot = await prisma.bot.create({
      data: {
        spaceId: context.spaceId,
        userId: context.userId,
        name: "Recruiting",
        color: "ink",
      },
    });
    const thread = await prisma.thread.create({
      data: {
        spaceId: context.spaceId,
        userId: context.userId,
        botId: bot.id,
      },
    });
    const source = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 0,
        role: "user",
        blocks: [{ kind: "text", text: "Always show the complete prompt" }],
      },
    });
    const task = await prisma.task.create({
      data: {
        spaceId: context.spaceId,
        userId: context.userId,
        botId: bot.id,
        threadId: thread.id,
        prompt: "Recruiting preference",
        status: "running",
      },
    });
    const run = await prisma.run.create({
      data: {
        spaceId: context.spaceId,
        userId: context.userId,
        botId: bot.id,
        threadId: thread.id,
        taskId: task.id,
        sourceMessageId: source.id,
        trigger: "user",
        status: "running",
      },
    });
    if (boundRole)
      await createRecruitingRole(
        prisma,
        {
          spaceId: context.spaceId,
          userId: context.userId,
          email: "owner@example.test",
          isDeploymentOwner: false,
        },
        {
          sourceThreadId: thread.id,
          expectedRevision: 0,
          title: "Synthetic engineer",
          sourceRefs: [
            {
              id: `human-${source.id}`,
              kind: "original_material",
              anchor: { kind: "message", messageId: source.id, locator: "blocks[0].text" },
              readState: "read",
              readAt: new Date().toISOString(),
            },
          ],
          criteria: [],
          preferences: [],
          definitionQuestions: [],
        },
      );
    const path = `preference-${run.id}.md`;
    const agentContext = { ...context, botId: bot.id, runId: run.id };
    const commit: MemoryCommitRequest = {
      scope: "user",
      path,
      content: "Show complete prompts",
      expectedRevision: 0,
      sourceRunId: run.id,
      sourceThreadId: thread.id,
    };
    return { bot, thread, source, run, path, agentContext, commit };
  }

  it("keeps a document's structured form with its text and drops it when only text is saved", async () => {
    const path = "structured-form.md";
    const data = { fixes: [{ tool: "t" }] };
    await store.commit({ ...request(path, "one"), data }, context);
    const read = async () =>
      (await store.read({ scope: "user", path }, context)).documents[0]?.data;
    expect(await read()).toEqual(data);
    await store.commit(request(path, "two", 1), context);
    expect(await read()).toBeUndefined();
  });

  it("saves a run's account memory in a role conversation and refuses another run's save", async () => {
    const f = await agentFixture();
    await expect(store.commit(f.commit, f.agentContext)).resolves.toMatchObject({ revision: 1 });
    const other = await agentFixture();
    await expect(
      store.commit({ ...f.commit, path: other.path }, other.agentContext),
    ).rejects.toThrow();
    expect(
      await prisma.memoryDocument.count({ where: { spaceId: context.spaceId, path: other.path } }),
    ).toBe(0);
  });

  it("rechecks live run state inside the memory transaction after an earlier authorization", async () => {
    const f = await agentFixture();
    await readRecruitingFeedbackContext(
      prisma,
      {
        spaceId: context.spaceId,
        userId: context.userId,
        email: "owner@example.test",
        isDeploymentOwner: false,
      },
      {
        runId: f.run.id,
        sourceMessageId: f.source.id,
        intent: { basis: "direct", quote: "Always show the complete prompt" },
        sourceRefs: [],
      },
    );
    let cancelled = false;
    const cancellingStore = new MarkdownMemoryStore(
      prisma.$extends({
        query: {
          memoryDocument: {
            async findFirst({ args, query }) {
              const result = await query(args);
              if (!cancelled && args.where?.path === f.path) {
                cancelled = true;
                await prisma.run.update({ where: { id: f.run.id }, data: { status: "cancelled" } });
              }
              return result;
            },
          },
        },
      }) as PrismaClient,
    );
    await expect(cancellingStore.commit(f.commit, f.agentContext)).rejects.toThrow();
    expect(cancelled).toBe(true);
    expect(
      await prisma.memoryDocument.count({ where: { spaceId: context.spaceId, path: f.path } }),
    ).toBe(0);
    expect(await prisma.memoryRevision.count({ where: { sourceRunId: f.run.id } })).toBe(0);
  });

  it.each([
    ["user", false],
    ["bot", false],
    ["user", true],
    ["bot", true],
  ] as const)(
    "accepts one overlapping %s replacement and preserves history (existing: %s)",
    async (scope, existing) => {
      const path = `concurrent-${scope}-${existing}.md`;
      const write = (content: string, expectedRevision = 0): MemoryCommitRequest => ({
        ...request(path, content, expectedRevision),
        scope,
        botId: scope === "bot" ? "memory-commit-bot" : undefined,
      });
      const initial = existing ? await store.commit(write("initial"), context) : undefined;
      const preparedRevision = initial?.revision ?? 0;
      let reads = 0;
      let release!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      const concurrentStore = new MarkdownMemoryStore(
        prisma.$extends({
          query: {
            memoryDocument: {
              async findFirst({ args, query }) {
                const result = await query(args);
                reads += 1;
                // Both first attempts see the same target before either can write.
                if (reads === 2) release();
                if (reads <= 2) await bothRead;
                return result;
              },
            },
          },
        }) as PrismaClient,
      );

      const results = await Promise.allSettled([
        concurrentStore.commit(write("first", preparedRevision), context),
        concurrentStore.commit(write("second", preparedRevision), context),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { message: MEMORY_REVISION_CONFLICT_ERROR },
      });
      expect(reads).toBe(3);
      const saved = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      expect(saved.map((result) => result.revision)).toEqual([preparedRevision + 1]);
      const current = await document(path);
      expect(current.revision).toBe(preparedRevision + 1);
      expect(current.content).toBe(saved[0]!.content);
      expect(current.revisions).toHaveLength(preparedRevision + 1);
      for (const result of [...(initial ? [initial] : []), ...saved]) {
        expect(
          current.revisions.find((revision) => revision.revision === result.revision),
        ).toMatchObject({
          documentId: result.id,
          revision: result.revision,
          content: result.content,
          sourceRunId: `run-${result.content}`,
          sourceThreadId: `thread-${result.content}`,
        });
      }
    },
  );

  it.each([false, true])(
    "rolls back a rejected history insert and permits a caller retry (existing: %s)",
    async (existing) => {
      const path = `rejected-${existing}.md`;
      if (existing) await store.commit(request(path, "initial"), context);
      const before = await prisma.memoryDocument.findMany({
        where: { spaceId: context.spaceId, path },
        include: { revisions: true },
      });
      let inserts = 0;
      const rejectingStore = new MarkdownMemoryStore(
        prisma.$extends({
          query: {
            memoryRevision: {
              async create({ args, query }) {
                inserts += 1;
                // Make PostgreSQL reject the history row after the document write.
                return query({
                  ...args,
                  data: {
                    ...args.data,
                    document: undefined,
                    documentId: "missing-memory-document",
                  },
                });
              },
            },
          },
        }) as PrismaClient,
      );

      await expect(
        rejectingStore.commit(request(path, "rejected", existing ? 1 : 0), context),
      ).rejects.toMatchObject({
        code: "P2003",
      });
      expect(inserts).toBe(1);
      expect(
        await prisma.memoryDocument.findMany({
          where: { spaceId: context.spaceId, path },
          include: { revisions: true },
        }),
      ).toEqual(before);

      const retried = await store.commit(request(path, "rejected", existing ? 1 : 0), context);
      expect(retried.revision).toBe(existing ? 2 : 1);
      const current = await document(path);
      expect(current.revisions).toHaveLength(retried.revision);
      expect(current.revisions.at(-1)).toMatchObject({
        revision: retried.revision,
        content: retried.content,
      });
    },
  );

  it("rechecks the prepared revision after a serialization retry without overwriting the winner", async () => {
    const path = "serialization-conflict.md";
    await store.commit(request(path, "initial"), context);
    let attempts = 0;
    const conflictingStore = new MarkdownMemoryStore(
      prisma.$extends({
        query: {
          memoryDocument: {
            async findFirst({ args, query }) {
              const result = await query(args);
              attempts += 1;
              if (attempts === 1) await store.commit(request(path, "winner", 1), context);
              return result;
            },
          },
        },
      }) as PrismaClient,
    );

    await expect(conflictingStore.commit(request(path, "rejected", 1), context)).rejects.toThrow(
      MEMORY_REVISION_CONFLICT_ERROR,
    );
    expect(attempts).toBe(2);
    const current = await document(path);
    expect(current).toMatchObject({ revision: 2, content: "winner" });
    expect(current.revisions.map(({ revision, content }) => ({ revision, content }))).toEqual([
      { revision: 1, content: "initial" },
      { revision: 2, content: "winner" },
    ]);
  });

  it("preserves current content and history when an import targets a stale revision", async () => {
    const path = "stale-import.md";
    await store.commit(request(path, "initial"), context);
    async function* preparedFiles() {
      yield { path, content: new TextEncoder().encode("stale import"), expectedRevision: 1 };
    }
    await store.commit(request(path, "new preference", 1), context);
    await expect(store.importMarkdown(preparedFiles(), context)).rejects.toThrow(
      MEMORY_REVISION_CONFLICT_ERROR,
    );
    const current = await document(path);
    expect(current).toMatchObject({ content: "new preference", revision: 2 });
    expect(current.revisions).toHaveLength(2);
  });

  it("appends empty-body revocation and retains prior history", async () => {
    const path = "revoked.md";
    await store.commit(request(path, "last preference"), context);
    await store.commit(request(path, "", 1), context);
    const current = await document(path);
    expect(current).toMatchObject({ revision: 2, content: "" });
    expect(current.revisions.map(({ revision, content }) => ({ revision, content }))).toEqual([
      { revision: 1, content: "last preference" },
      { revision: 2, content: "" },
    ]);
  });
  it("keeps group notes inside their own group conversation", async () => {
    const save = (groupId: string | undefined, content: string) =>
      store.commit(
        { scope: "group", groupId, path: "NOTES.md", content, expectedRevision: 0 },
        context,
      );
    await save("memory-group-a", "room a");
    await save("memory-group-b", "room b");
    await expect(save(undefined, "nowhere")).rejects.toThrow("group conversation");

    const roomA = await store.read({ scope: "group", groupId: "memory-group-a" }, context);
    expect(roomA.documents.map((doc) => doc.content)).toEqual(["room a"]);
    expect((await store.read({ scope: "group" }, context)).documents).toEqual([]);
    const shared = await store.read({ scope: "user", path: "NOTES.md" }, context);
    expect(shared.documents).toEqual([]);
    const otherUser = await store.read(
      { scope: "group", groupId: "memory-group-a" },
      { ...context, userId: "someone-else" },
    );
    expect(otherUser.documents).toEqual([]);
  });
});
