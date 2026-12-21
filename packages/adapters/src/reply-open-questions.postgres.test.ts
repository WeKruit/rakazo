import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { expect, it } from "vitest";
import { openQuestionsForEmail } from "./reply-open-questions.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "recovers a discarded card after 50 unrelated replies, only for its original and conversation",
  async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const id = randomUUID();
    const owner = { userId: id, spaceId: id };
    try {
      await prisma.user.create({
        data: { id, name: "Recruiter", email: id + "@example.test" },
      });
      await prisma.organization.create({
        data: { id, name: id, slug: id, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id, name: id, organizationId: id } });
      const conversation = async () => {
        const bot = await prisma.bot.create({
          data: { ...owner, name: "Role", color: "blue" },
        });
        const thread = await prisma.thread.create({
          data: { ...owner, botId: bot.id },
        });
        return prisma.run.create({
          data: {
            ...owner,
            botId: bot.id,
            threadId: thread.id,
            trigger: "user",
            status: "completed",
          },
        });
      };
      const run = await conversation();
      const other = await conversation();
      const draft = {
        from: "host@example.test",
        to: ["casey@example.test"],
        cc: [],
        bcc: [],
        subject: "Re: Role",
        body: "Thanks for asking.",
        status: "needs_approval" as const,
        sentAt: null,
        inReplyTo: {
          sourceId: "mail",
          emailId: "target",
          threadId: "inbox",
          subject: "Role",
          sender: "casey@example.test",
        },
      };
      const card = (question: string, original = draft.inReplyTo) => ({
        spaceId: id,
        runId: run.id,
        kind: "mcp__mail__reply_to_email",
        status: "denied",
        idempotencyKey: randomUUID(),
        request: {},
        result: {
          mailReplyApproval: {
            ...draft,
            inReplyTo: original,
            openQuestions: [question],
          },
        },
      });
      await prisma.externalEffect.createMany({
        data: [
          ...Array.from({ length: 50 }, (_, i) => ({
            ...card("Another email?", {
              ...draft.inReplyTo,
              emailId: String(i),
            }),
            createdAt: new Date(2025, 0, 1),
          })),
          card("Another source?", { ...draft.inReplyTo, sourceId: "other" }),
          { ...card("Another conversation?"), runId: other.id },
          card("Is relocation paid?"),
        ],
      });
      expect(
        await openQuestionsForEmail(prisma, {
          spaceId: id,
          threadId: run.threadId,
          draft: { ...draft, openQuestions: ["When can I start?"] },
        }),
      ).toEqual(["When can I start?", "Is relocation paid?"]);
    } finally {
      await prisma.organization.deleteMany({ where: { id } });
      await prisma.user.deleteMany({ where: { id } });
      await prisma.$disconnect();
      await pool.end();
    }
  },
);
