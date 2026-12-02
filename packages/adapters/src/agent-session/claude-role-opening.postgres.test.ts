import { randomInt } from "node:crypto";
import { createDb, createThreadMessage, provisionMessagingIdentity, recordTypedCardAnswers } from "@rakazo/db";
import { expect, it } from "vitest";
import { selectRecruiterSource } from "./claude-peers.js";
import { typedRoleQuestion } from "./claude-role-opening.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "binds an ordinary composer reply to its resumed question across a steps-only message",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const key = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const { spaceId, userId, threadId, botId } = key;
    try {
      const message = (text: string) => createThreadMessage(p, {
        threadId, role: "user", blocks: [{ kind: "text", text }],
      });
      const brief = await message("Prepare an introduction for this position.");
      const run = await p.run.create({ data: {
        spaceId, userId, threadId, botId, sourceMessageId: brief.id, trigger: "user", status: "waiting_input",
      } });
      const checkpoint = { runId: run.id, toolCallId: "open-question" };
      const question = "Open this role to prepare the introduction?";
      const options = [{ id: "one", label: "Open" }, { id: "two", label: "Hold" }];
      await createThreadMessage(p, {
        threadId, role: "bot", botId, runId: run.id,
        blocks: [{ kind: "ask", text: question, status: "pending", toolCallId: checkpoint.toolCallId, actions: options }],
      });
      await createThreadMessage(p, {
        threadId, role: "bot", botId, runId: run.id, blocks: [{ kind: "steps", steps: [] }],
      });
      const reply = "Yes, only for the introduction.";
      const answer = await message(reply);
      expect(await typedRoleQuestion(p, key, answer.id, checkpoint)).toBeUndefined();
      await recordTypedCardAnswers(p, key, { text: reply, toolCallIds: [checkpoint.toolCallId] });
      const linked = await typedRoleQuestion(p, key, answer.id, checkpoint);
      expect(linked).toEqual({ originalRequestId: brief.id, typedQuestion: { question, options } });
      const source = { messageId: answer.id, ...linked };
      expect(selectRecruiterSource(source, undefined, brief.id)).toBe(source);
      expect(await typedRoleQuestion(p, key, answer.id, { ...checkpoint, toolCallId: "other-call" })).toBeUndefined();
      expect(await typedRoleQuestion(p, { ...key, userId: "other-user" }, answer.id, checkpoint)).toBeUndefined();
      expect(await typedRoleQuestion(p, key, (await message("An unrelated request")).id, checkpoint)).toBeUndefined();
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);
