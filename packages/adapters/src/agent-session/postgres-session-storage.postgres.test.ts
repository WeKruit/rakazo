import { BACKGROUND_CONTEXT } from "@earendil-works/pi-agent-core/harness/context";
import {
  appendList,
  insertEntry,
  list,
  setValue,
  value,
} from "@earendil-works/pi-agent-core/harness/session";
import { createStorageConformance } from "@earendil-works/pi-agent-core/harness/session/testing";
import type { PrismaClient } from "@rakazo/db";
import {
  acquireSessionLease,
  createDb,
  ensureConversationSession,
  SESSION_LEASE_TTL_MS,
  SessionFenceLost,
} from "@rakazo/db";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stopRuns } from "../stop-work.js";
import { claudeCardReplyResult, claudeToolSawCardMessage } from "./claude-card-checkpoint.js";
import { PostgresSessionStorage } from "./postgres-session-storage.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("Pi session storage (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `pi-storage-user-${suffix}`;
  const organizationId = `pi-storage-organization-${suffix}`;
  const spaceId = `pi-storage-space-${suffix}`;
  let threadId: string;
  let prisma: PrismaClient;
  let pool: ReturnType<typeof createDb>["pool"];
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
    pool = db.pool;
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
        name: "Pi Storage Org",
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

  it("allows the tool whose native parent chain carries the exact card edit, while other calls stay fenced", async () => {
    const { id } = await freshSession();
    const decision = { id: "input", text: "Call me", originalToolUseId: "original" };
    const tool = (id: string) => ({ type: "tool_use", id });
    const assistant = (id: string, parentUuid: string, useId: string) => ({
      type: "assistant", uuid: id, parentUuid, message: { content: [tool(useId)] },
    });
    const entries = [
      assistant("before", "none", "stale"),
      { type: "user", uuid: "result", parentUuid: "before", message: { content: [{
        type: "tool_result", tool_use_id: "original", content: [{ type: "text", text: claudeCardReplyResult("original", true, decision.text) }],
      }] } },
      assistant("after", "result", "revised"),
      assistant("sibling", "before", "outside"),
      { type: "attachment", uuid: "queued", parentUuid: "sibling", attachment: {
        type: "queued_command", source_uuid: decision.id, origin: { kind: "human" }, prompt: decision.text,
      } },
      assistant("queued-reply", "queued", "following"),
    ];
    await prisma.sessionEntry.createMany({data: entries.map((body,seq) => ({
      sessionId:id, id:JSON.stringify(["claude","",body.uuid]), seq, type:"claude", customType:"", timestamp:BigInt(Date.now()), body,
    }))});
    for (const tool of ["stale", "outside"]) expect(await claudeToolSawCardMessage(prisma,id,tool,decision)).toBe(false);
    for (const tool of ["revised", "following"]) expect(await claudeToolSawCardMessage(prisma,id,tool,decision)).toBe(true);
    expect(await claudeToolSawCardMessage(prisma,id,"revised",{...decision,text:"Other text"})).toBe(false);
    expect(await claudeToolSawCardMessage(prisma,id,"revised",{...decision,originalToolUseId:"other"})).toBe(false);
  });

  describe("conformance", () => {
    const cases = createStorageConformance(async () => {
      const { id } = await freshSession();
      return {
        storage: new PostgresSessionStorage(prisma, id, 0),
        [Symbol.asyncDispose]: async () => {
          await prisma.conversationSession.delete({ where: { id } });
        },
      };
    });
    for (const conformanceCase of cases) {
      it(`${conformanceCase.group} ${conformanceCase.name}`, () => conformanceCase.run());
    }
  });

  it("a frame append is one statement and keeps the fence", async () => {
    const { id } = await freshSession();
    const first = (await acquireSessionLease(prisma, id, "worker-a"))!;
    const storage = new PostgresSessionStorage(prisma, id, first.fence);
    const frames = list<string>("test.frames", "reply");
    const statements: string[] = [];
    const result = await withStatementLog(pool, statements, () =>
      storage.commit([appendList(frames, "a"), appendList(frames, "b")], BACKGROUND_CONTEXT),
    );
    expect(statements.filter((query) => !/^(BEGIN|COMMIT)/i.test(query))).toHaveLength(1);
    expect(statements.some((query) => /^BEGIN/i.test(query))).toBe(false);
    expect(result.seqs).toEqual([result.firstSeq, result.firstSeq + 1]);
    const page = await storage.readList(frames, { order: "asc" }, BACKGROUND_CONTEXT);
    expect(page.map((element) => element.value)).toEqual(["a", "b"]);

    const later = new Date(Date.now() + SESSION_LEASE_TTL_MS + 1);
    await acquireSessionLease(prisma, id, "worker-b", later);
    await expect(
      storage.commit([appendList(frames, "late")], BACKGROUND_CONTEXT),
    ).rejects.toBeInstanceOf(SessionFenceLost);
    const after = await new PostgresSessionStorage(prisma, id, first.fence + 1).readList(
      frames,
      { order: "asc" },
      BACKGROUND_CONTEXT,
    );
    expect(after).toHaveLength(2);
  });

  it("can commit Pi history while the teaching stop holds its thread lock", async () => {
    const thread = await prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
    const botId = thread.botId!;
    const session = await ensureConversationSession(prisma, { spaceId, userId, threadId, botId });
    const run = await prisma.run.create({
      data: { spaceId, userId, threadId, botId, status: "running", trigger: "user" },
    });
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", "-c lock_timeout=500ms");
    const writer = createDb(url.href);
    const lease = (await acquireSessionLease(prisma, session.id, "teaching-worker"))!;
    const history = new PostgresSessionStorage(writer.prisma, session.id, lease.fence);
    let committed = false;
    const stopping = prisma.$extends({
      query: {
        run: {
          async findMany({ args, query }) {
            // stopRunsInTransaction reads botId after it has acquired the thread lock.
            if (args.select?.botId && !committed) {
              await history.commit(
                [
                  insertEntry({
                    id: "before-teaching",
                    type: "custom",
                    customType: "note",
                    parentId: null,
                  }),
                ],
                BACKGROUND_CONTEXT,
              );
              committed = true;
            }
            return query(args);
          },
        },
      },
    });
    try {
      await stopRuns(
        {
          prisma: stopping as unknown as PrismaClient,
          events: { wakeSessions: async () => {}, notify: async () => {} },
        },
        { id: run.id },
        { userId, spaceId },
      );
      expect(committed).toBe(true);
      expect(await prisma.sessionEntry.count({ where: { sessionId: session.id } })).toBe(1);
      expect(
        await prisma.sessionInput.count({ where: { sessionId: session.id, kind: "stop" } }),
      ).toBe(1);
    } finally {
      await writer.prisma.$disconnect();
      await writer.pool.end();
    }
  });

  it("stale fence commit rejects", async () => {
    const { id } = await freshSession();
    const first = (await acquireSessionLease(prisma, id, "worker-a"))!;
    const stale = new PostgresSessionStorage(prisma, id, first.fence);
    await stale.commit([setValue(value("test.value", "before"), 1)], BACKGROUND_CONTEXT);
    const later = new Date(Date.now() + SESSION_LEASE_TTL_MS + 1);
    const second = (await acquireSessionLease(prisma, id, "worker-b", later))!;

    const entry = {
      id: "late",
      parentId: null,
      type: "custom" as const,
      customType: "note",
    };
    await expect(stale.commit([insertEntry(entry)], BACKGROUND_CONTEXT)).rejects.toBeInstanceOf(
      SessionFenceLost,
    );
    await expect(prisma.sessionEntry.count({ where: { sessionId: id } })).resolves.toBe(0);

    const current = new PostgresSessionStorage(prisma, id, second.fence);
    const result = await current.commit([insertEntry(entry)], BACKGROUND_CONTEXT);
    expect(result.firstSeq).toBe(2);
  });
});

/** Records every statement sent through the pool while `run` is in flight. */
async function withStatementLog<T>(
  pool: ReturnType<typeof createDb>["pool"],
  statements: string[],
  run: () => Promise<T>,
): Promise<T> {
  const originals = new Map<PoolClient, PoolClient["query"]>();
  const observe = (client: PoolClient) => {
    if (originals.has(client)) return;
    const query = client.query;
    originals.set(client, query);
    client.query = function (this: PoolClient, ...args: unknown[]) {
      const statement = args[0];
      statements.push(
        typeof statement === "string" ? statement : String((statement as { text: string }).text),
      );
      return Reflect.apply(query, this, args);
    } as PoolClient["query"];
  };
  // pg emits acquire for both promise and callback checkout, including pool.query().
  pool.on("acquire", observe);
  try {
    return await run();
  } finally {
    pool.off("acquire", observe);
    for (const [client, query] of originals) client.query = query;
  }
}
