import { endVoiceCall } from "./card-blocks.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "../../db/src/client.js";
import {
  answerHeldOpenQuestions,
  closeRunAsksInTransaction,
  findClosedAskAnswer,
  heldOpenQuestions,
} from "./closed-asks.js";
import { commitAnswerRunInput } from "./events.js";

// A question the agent posted with ask_user keepWorking (rounds AQ-BF: questions written only in
// a reply were restated on every wake, or lost in a silent turn). Temporary synthetic tables
// shadow the product tables; never inspect existing chat content.
const enabled = process.env.VERIFY_DATABASE && process.env.DATABASE_URL;
const postgres = enabled ? describe.sequential : describe.skip;

const question = (text: string) => ({
  kind: "ask",
  toolCallId: `call-${text}`,
  text,
  status: "pending",
  heldOpen: true,
  actions: [
    { id: "choice-1", label: "Only confirmed" },
    { id: "choice-2", label: "Unconfirmed count too" },
  ],
});

postgres("held-open questions (PostgreSQL)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const key = { spaceId: "space", threadId: "thread", botId: "role" };
  const blocks = async (id: string) =>
    (await prisma.message.findUniqueOrThrow({ where: { id } })).blocks as Record<string, unknown>[];

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool, { schema: "pg_temp" }) });
    await pool.query(`
      CREATE TEMP TABLE threads (LIKE public.threads INCLUDING DEFAULTS);
      CREATE TEMP TABLE runs (LIKE public.runs INCLUDING DEFAULTS);
      CREATE TEMP TABLE messages (LIKE public.messages INCLUDING DEFAULTS);
      CREATE TEMP TABLE events (LIKE public.events INCLUDING DEFAULTS);
      INSERT INTO threads (id, "spaceId", "userId", "groupId", "nextEventSeq")
        VALUES ('thread', 'space', 'user', 'role-group', 1);
      INSERT INTO runs (id, "spaceId", "userId", "botId", "threadId", trigger, status, "updatedAt") VALUES
        ('run-1', 'space', 'user', 'role', 'thread', 'follow_up', 'running', now()),
        ('run-2', 'space', 'user', 'role', 'thread', 'follow_up', 'running', now());
    `);
    await pool.query(
      `INSERT INTO messages (id, "threadId", seq, role, "botId", "runId", blocks, "createdAt") VALUES
        ('held', 'thread', 1, 'bot', 'role', 'run-1', $1, '2026-12-12T16:13:51Z'),
        ('waited', 'thread', 2, 'bot', 'role', 'run-1', $2, now()),
        ('later', 'thread', 4, 'bot', 'role', 'run-2', $3, now()),
        ('typed', 'thread', 5, 'user', NULL, NULL, $4, now())`,
      [
        JSON.stringify([question("Count only confirmed bilingual people?")]),
        JSON.stringify([{ ...question("Paused question?"), heldOpen: undefined }]),
        JSON.stringify([question("Asked after the typed message?")]),
        JSON.stringify([{ kind: "text", text: "  只算确认的  " }]),
      ],
    );
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it("stays open when the run that posted it ends, while a waited card expires", async () => {
    await prisma.$transaction((tx) => closeRunAsksInTransaction(tx, { ...key, runId: "run-1" }));
    expect((await blocks("held"))[0]).toMatchObject({ status: "pending", heldOpen: true });
    expect((await blocks("waited"))[0]).toMatchObject({ status: "expired" });
    expect(await heldOpenQuestions(prisma, "thread")).toEqual([
      {
        id: "held",
        text: "Count only confirmed bilingual people?",
        postedAt: new Date("2026-12-12T16:13:51Z"),
      },
      { id: "later", text: "Asked after the typed message?", postedAt: expect.any(Date) },
    ]);
  });

  it("is never resumed as a paused call: a press becomes the recruiter's message", async () => {
    const press = { spaceId: "space", threadId: "thread", runId: "run-1", messageId: "held" };
    await expect(
      prisma.$transaction((tx) =>
        commitAnswerRunInput(tx, { ...press, answer: "choice-1", answeredByUserId: "user" }),
      ),
    ).resolves.toBeNull();
    await expect(findClosedAskAnswer(prisma, { ...press, answer: "choice-1" })).resolves.toMatchObject({
      botId: "role",
      text: "Only confirmed",
    });
  });

  it("closes only the questions the agent says the recruiter's message answered", async () => {
    const seq = await answerHeldOpenQuestions(
      prisma,
      { spaceId: "space", threadId: "thread" },
      { cardIds: ["held"], messageId: "typed" },
    );
    expect(seq).toEqual(expect.any(Number));
    expect((await blocks("held"))[0]).toMatchObject({
      status: "answered",
      answer: "只算确认的",
      answeredInChat: true,
    });
    // An open question the message did not answer stays open, whenever it was posted.
    expect((await blocks("later"))[0]).toMatchObject({ status: "pending" });
    expect(await heldOpenQuestions(prisma, "thread")).toEqual([
      { id: "later", text: "Asked after the typed message?", postedAt: expect.any(Date) },
    ]);
    await expect(
      answerHeldOpenQuestions(prisma, { spaceId: "space", threadId: "thread" }, { cardIds: [], messageId: "typed" }),
    ).resolves.toBeNull();
    // A question the recruiter moved past closes as expired and leaves the run facts (stage 12-19:
    // a day-old test-send question was listed as open on every turn).
    await answerHeldOpenQuestions(
      prisma,
      { spaceId: "space", threadId: "thread" },
      { cardIds: [], messageId: "typed", superseded: ["later"] },
    );
    expect((await blocks("later"))[0]).toMatchObject({ status: "expired" });
    expect(await heldOpenQuestions(prisma, "thread")).toEqual([]);
  });

  it("lets only a later report from the same role supersede its selected ordinary question", async () => {
    await pool.query(`
      CREATE TEMP TABLE conversation_sessions (LIKE public.conversation_sessions INCLUDING DEFAULTS);
      CREATE TEMP TABLE session_inputs (LIKE public.session_inputs INCLUDING DEFAULTS);
      INSERT INTO conversation_sessions (id, "spaceId", "userId", "threadId", "botId")
        VALUES ('home', 'space', 'user', 'thread', 'role'), ('other', 'space', 'user', 'elsewhere', 'role');
      INSERT INTO runs (id, "spaceId", "userId", "botId", "threadId", trigger, status, "updatedAt") VALUES
        ('first', 'space', 'user', 'role', 'thread', 'bot_message', 'completed', now()),
        ('report', 'space', 'user', 'role', 'thread', 'bot_message', 'running', now());
      INSERT INTO session_inputs (id, "sessionId", seq, kind, trigger, "operationId", payload) VALUES
        ('post', 'home', 1, 'followUp', 'bot_message', 'first',
          '{"internal":true,"nativePeer":{"id":"p1","prompt":"first","sender":"role-a"}}'),
        ('second', 'home', 2, 'followUp', 'bot_message', NULL,
          '{"internal":true,"nativePeer":{"id":"p2","prompt":"report","sender":"role-b"}}'),
        ('foreign', 'other', 1, 'followUp', 'bot_message', NULL,
          '{"internal":true,"nativePeer":{"id":"p3","prompt":"report","sender":"role-a"}}');
    `);
    await prisma.message.createMany({ data: [
      { id: "time", seq: 21, threadId: key.threadId, role: "bot", botId: key.botId, runId: "first", blocks: [question("When?")] },
      { id: "unselected", seq: 22, threadId: key.threadId, role: "bot", botId: key.botId, runId: "first", blocks: [question("Where?")] },
      { id: "send", seq: 23, threadId: key.threadId, role: "bot", botId: key.botId, runId: "first", blocks: [{ ...question("Send?"), approvalEffectId: "send" }] },
      { id: "local", seq: 24, threadId: key.threadId, role: "bot", botId: key.botId, runId: "run-2", blocks: [question("Local?")] },
      { id: "secret", seq: 25, threadId: key.threadId, role: "bot", botId: key.botId, runId: "first", blocks: [{ ...question("Key?"), input: "secret" }] },
    ] });
    const retire = () => answerHeldOpenQuestions(prisma, key, {
      peerRunId: "report", cardIds: [], superseded: ["time", "send", "local", "secret"],
    });
    expect(await retire()).toBeNull();
    await pool.query(`UPDATE session_inputs SET payload='{"internal":true,"text":"role-a"}' WHERE id='second'`);
    expect(await retire()).toBeNull();
    await pool.query(`UPDATE session_inputs SET payload='{"internal":true,"nativePeer":{"id":"p2","prompt":"report","sender":"role-a"}}' WHERE id='second'`);
    expect(await retire()).toEqual(expect.any(Number));
    expect(await blocks("time")).toEqual([{ ...question("When?"), status: "expired" }]);
    expect((await heldOpenQuestions(prisma, key.threadId)).map(card => card.id)).not.toContain("time");
    for (const id of ["unselected", "send", "local", "secret"]) expect((await blocks(id))[0]?.status).toBe("pending");
    expect(await retire()).toBeNull();
  });

  it("keeps two typed answers on their selected cards even when resolved in reverse order", async () => {
    await prisma.message.createMany({ data: [
      { threadId: key.threadId, id: "city", seq: 10, role: "bot", botId: key.botId, runId: "run-2", blocks: [question("City?")] },
      { threadId: key.threadId, id: "count", seq: 11, role: "bot", botId: key.botId, runId: "run-2", blocks: [question("How many?")] },
      { threadId: key.threadId, id: "first", seq: 12, role: "user", blocks: [{ kind: "text", text: "Seattle" }] },
      { threadId: key.threadId, id: "second", seq: 13, role: "user", blocks: [{ kind: "text", text: "先找五位" }] },
    ] });
    await answerHeldOpenQuestions(prisma, key, { cardIds: ["count"], messageId: "second" });
    await answerHeldOpenQuestions(prisma, key, { cardIds: ["city"], messageId: "first" });
    expect((await blocks("count"))[0]).toMatchObject({ status: "answered", answer: "先找五位" });
    expect((await blocks("city"))[0]).toMatchObject({ status: "answered", answer: "Seattle" });
  });

  it.each(["created", "updated"])(
    "replays a failed call end with its marker %s",
    async (action) => {
      const callId = action;
      const clientNonce = `call:${callId}:marker`;
      const where = { threadId: key.threadId, clientNonce };
      const initial = [{ kind: "voice_call", callId, title: "", farewell: "" }];
      if (action === "updated") {
        await prisma.message.create({
          data: { ...where, role: "bot", blocks: initial, seq: 6 },
        });
      }
      const run = { ...key, id: "run-1", trigger: "user" };
      const title = "Call";
      const farewell = "Goodbye";
      const end = () => endVoiceCall(prisma, run, { callId, title, farewell });
      await pool.query(
        "ALTER TABLE pg_temp.events ADD CONSTRAINT fail_end CHECK (type <> 'thread.call.ended') NOT VALID",
      );
      try {
        await expect(end()).rejects.toThrow(/fail_end/);
      } finally {
        await pool.query("ALTER TABLE pg_temp.events DROP CONSTRAINT fail_end");
      }
      const beforeRetry = await prisma.message.findFirst({ where });
      const seqs = await end();
      expect(await end()).toEqual([]);
      const marker = await prisma.message.findFirstOrThrow({ where });
      const events = await prisma.event.findMany({
        where: { runId: run.id, payload: { path: ["callId"], equals: callId } },
        orderBy: { seq: "asc" },
      });
      expect(seqs).toEqual(events.map((e) => e.seq));
      expect(events.map((e) => e.type)).toEqual([`thread.message.${action}`, "thread.call.ended"]);
      expect(beforeRetry?.blocks).toEqual(action === "updated" ? initial : undefined);
      expect(events[1]?.payload).toMatchObject({
        botId: key.botId,
        threadId: key.threadId,
        runId: run.id,
        messageId: marker.id,
        callId,
        title,
        farewell,
      });
    },
  );
});
