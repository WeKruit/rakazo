import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerAdminFlag, operatorEmails, readAdminFlags, recordAdminFlag } from "./admin-flags.js";
import { PrismaClient } from "./client.js";
import { recordMessageFeedback, summarizeMessageFeedback } from "./message-feedback.js";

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
      CREATE TEMP TABLE admin_flags (LIKE public.admin_flags INCLUDING DEFAULTS INCLUDING INDEXES);
      CREATE TEMP TABLE "user" (LIKE public."user" INCLUDING DEFAULTS);
      CREATE TEMP TABLE threads (LIKE public.threads INCLUDING DEFAULTS);
      CREATE TEMP TABLE bots (LIKE public.bots INCLUDING DEFAULTS);
      CREATE TEMP TABLE chat_groups (LIKE public.chat_groups INCLUDING DEFAULTS);
      INSERT INTO "user" (id, email, name, "emailVerified", "createdAt", "updatedAt")
        VALUES ('u', 'recruiter@example.com', 'R', true, now(), now()),
          ('w1', ' Noah@WeKruit.com', 'N', true, now(), now()),
          ('w2', 'unverified@wekruit.com', 'U', false, now(), now()),
          ('w4', 'noah+flag1@wekruit.com', 'N', true, now(), now()),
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

  it("keeps one flag per key, lists a message's flag with the ratings, and closes on an answer", async () => {
    const flag = {
      kind: "user_message",
      labels: ["frustrated"],
      dedupeKey: "user_message:m5",
      spaceId: "s",
      userId: "u",
      threadId: "t",
      messageId: "m5",
      text: "Third time I ask for this.",
    };
    const first = await recordAdminFlag(prisma, flag);
    expect(first).toMatchObject({ created: true, flag: { status: "open", kind: "user_message" } });
    expect(await recordAdminFlag(prisma, flag)).toMatchObject({
      created: false,
      flag: { id: first.flag.id },
    });
    const report = await summarizeMessageFeedback(prisma);
    expect(report.flagged).toBe(1);
    expect(report.entries[0]).toMatchObject({
      rating: "flag",
      flags: ["frustrated"],
      accountEmail: "recruiter@example.com",
      reply: "Third time I ask for this.",
    });
    expect(report.entries.map((entry) => entry.rating)).toEqual(["flag", "up", "down"]);

    const company = await recordAdminFlag(prisma, {
      kind: "missing_company_info",
      dedupeKey: "missing_company_info:role-1",
      spaceId: "s",
      userId: "u",
      roleId: "role-1",
      text: "What is Acme's funding stage?",
    });
    expect((await summarizeMessageFeedback(prisma)).flagged).toBe(1);
    expect(
      (await readAdminFlags(prisma, { spaceId: "s", roleId: "role-1", status: "open" })).map(
        (row) => row.id,
      ),
    ).toEqual([company.flag.id]);
    expect(
      await answerAdminFlag(prisma, { id: company.flag.id, answer: "Series B", answeredBy: "w1" }),
    ).toBe(true);
    expect(
      await answerAdminFlag(prisma, { id: company.flag.id, answer: "Again", answeredBy: "w1" }),
    ).toBe(false);
    expect(await readAdminFlags(prisma, { spaceId: "s", kind: "missing_company_info" })).toEqual([
      expect.objectContaining({ status: "answered", answer: "Series B" }),
    ]);
  });
});
