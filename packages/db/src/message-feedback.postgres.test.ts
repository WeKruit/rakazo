import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "./client.js";
import {
  operatorEmails,
  recordMessageFeedback,
  recordMessageFlag,
  summarizeMessageFeedback,
} from "./message-feedback.js";

// Temporary synthetic tables shadow product tables. Never inspect existing chat content.
const enabled = process.env.VERIFY_DATABASE && process.env.DATABASE_URL;
const postgres = enabled ? describe.sequential : describe.skip;

postgres("message feedback (PostgreSQL)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const base = { threadId: "t", spaceId: "s", userId: "u", messageId: "b1" };
  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool, { schema: "pg_temp" }) });
    await pool.query(`
      CREATE TEMP TABLE messages (LIKE public.messages INCLUDING DEFAULTS);
      CREATE TEMP TABLE message_feedback (LIKE public.message_feedback INCLUDING DEFAULTS INCLUDING INDEXES);
      CREATE TEMP TABLE message_flags (LIKE public.message_flags INCLUDING DEFAULTS INCLUDING INDEXES);
      CREATE TEMP TABLE "user" (LIKE public."user" INCLUDING DEFAULTS);
      CREATE TEMP TABLE threads (LIKE public.threads INCLUDING DEFAULTS);
      CREATE TEMP TABLE bots (LIKE public.bots INCLUDING DEFAULTS);
      CREATE TEMP TABLE chat_groups (LIKE public.chat_groups INCLUDING DEFAULTS);
      INSERT INTO "user" (id, email, name, "emailVerified", "createdAt", "updatedAt")
        VALUES ('u', 'recruiter@example.com', 'R', true, now(), now()),
          ('w1', ' Noah@WeKruit.com', 'N', true, now(), now()),
          ('w2', 'unverified@wekruit.com', 'U', false, now(), now()),
          ('w3', 'someone@notwekruit.com', 'O', true, now(), now());
      INSERT INTO messages (id, "threadId", seq, role, blocks, "replyToMessageId") VALUES
        ('b1', 't', 1, 'bot', '[{"kind":"text","text":"Here are ten people."}]', NULL),
        ('r1', 't', 2, 'user', '[{"kind":"text","text":"👎"}]', 'b1'),
        ('r2', 't', 3, 'user', '[{"kind":"text","text":"👍"}]', 'b1'),
        ('r3', 't', 4, 'user', '[{"kind":"text","text":"🎉"}]', 'b1'),
        ('m5', 't', 5, 'user', '[{"kind":"text","text":"Third time I ask for this."}]', NULL);
    `);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it("records ratings only, and adds reasons to the rating already given", async () => {
    await prisma.$transaction(async (tx) => {
      expect(
        await recordMessageFeedback(tx, { ...base, reactionMessageId: "r1", reaction: "👎" }),
      ).toBe(true);
      expect(
        await recordMessageFeedback(tx, { ...base, reactionMessageId: "r3", reaction: "🎉" }),
      ).toBe(false);
      await recordMessageFeedback(tx, { ...base, reactionMessageId: "r2", reaction: "👍" });
    });
    const before = await prisma.message.findUniqueOrThrow({ where: { id: "r1" } });
    await prisma.$transaction((tx) =>
      recordMessageFeedback(tx, {
        ...base,
        reactionMessageId: "r1",
        reaction: "👎",
        detail: { reasons: ["wrong_facts", "wrong_facts"], note: "Wrong city" },
      }),
    );
    const rows = await prisma.messageFeedback.findMany({ orderBy: { reactionMessageId: "asc" } });
    expect(rows.map((row) => [row.reactionMessageId, row.rating, row.reasons, row.note])).toEqual([
      ["r1", "down", ["wrong_facts"], "Wrong city"],
      ["r2", "up", [], null],
    ]);
    const after = await prisma.message.findUniqueOrThrow({ where: { id: "r1" } });
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
  });

  it("reports counts, reasons and pages of entries newest first", async () => {
    await pool.query(
      `UPDATE message_feedback SET "createdAt" = now() - interval '1 minute' WHERE "reactionMessageId" = 'r1'`,
    );
    const report = await summarizeMessageFeedback(prisma);
    expect([report.up, report.down]).toEqual([1, 1]);
    expect(report.reasons).toEqual([{ reason: "wrong_facts", count: 1 }]);
    expect(report.entries.map((entry) => [entry.rating, entry.accountEmail, entry.reply])).toEqual([
      ["up", "recruiter@example.com", "Here are ten people."],
      ["down", "recruiter@example.com", "Here are ten people."],
    ]);
    expect(report.nextPageToken).toBeUndefined();
  });

  it("lists only verified accounts at the team's domain", async () => {
    expect(await operatorEmails(prisma, "wekruit.com")).toEqual(["noah@wekruit.com"]);
  });

  it("keeps one flag per message and lists it with the ratings, newest first", async () => {
    const flag = { ...base, messageId: "m5", kinds: ["frustrated" as const] };
    expect(await recordMessageFlag(prisma, flag)).toEqual({ id: expect.any(String) });
    const report = await summarizeMessageFeedback(prisma);
    expect(report.flagged).toBe(1);
    expect(report.entries[0]).toMatchObject({
      rating: "flag",
      flags: ["frustrated"],
      accountEmail: "recruiter@example.com",
      reply: "Third time I ask for this.",
    });
    expect(report.entries.map((entry) => entry.rating)).toEqual(["flag", "up", "down"]);
    // Last: the unique violation ends this pooled session and its temporary tables.
    expect(await recordMessageFlag(prisma, flag)).toBeNull();
  });
});
