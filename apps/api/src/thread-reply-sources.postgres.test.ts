import { randomInt, randomUUID } from "node:crypto";
import type { Actor, MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { createDb, nativeRecruiterDeliveryKey, roleSourceNonce } from "@rakazo/db"
import { provisionMessagingIdentity } from "@rakazo/domain/conversations"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import { expect, it } from "vitest";
import { withReplySources } from "./thread-reply-sources.js";

it.runIf(process.env.VERIFY_DATABASE === "1")(
  "links the actual recruiter input, answered card and role copy within their authorized conversations",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const actors = [];
    try {
      for (let i = 0; i < 2; i++) {
        const address = "+1666" + randomInt(1000000, 9999999);
        const identity = await provisionMessagingIdentity(
          db.prisma,
          { provider: "sendblue", address },
          { signupsEnabled: undefined, signupAllowlist: undefined },
        );
        actors.push(identity);
      }
      const [first, other] = actors;
      if (!first || !other) throw Error("Missing test actors");
      const actor: Actor = {
        spaceId: first.spaceId,
        userId: first.userId,
        email: "test@example.test",
        isDeploymentOwner: false,
      };
      const owner = { spaceId: first.spaceId, userId: first.userId };
      const mainGroup = await db.prisma.chatGroup.upsert({
        where: { id: recruitingGlobalGroupId(actor) },
        create: { id: recruitingGlobalGroupId(actor), ...owner, name: "Kruit" },
        update: {},
      });
      const main = await db.prisma.thread.upsert({
        where: { groupId: mainGroup.id },
        create: { ...owner, groupId: mainGroup.id },
        update: {},
      });
      const role = first.threadId;
      const siblingGroup = await db.prisma.chatGroup.create({
        data: { ...owner, name: "Unrelated role" },
      });
      const sibling = await db.prisma.thread.create({
        data: { ...owner, groupId: siblingGroup.id },
      });
      const threadRun = async (
        threadId: string,
        sourceMessageId: string,
        id = randomUUID().toString(),
        trigger = "user",
      ) =>
        db.prisma.run.create({
          data: {
            id,
            ...owner,
            threadId,
            botId: first.botId,
            sourceMessageId,
            trigger,
            status: "completed",
          },
        });
      let seq = 1000;
      const message = async (
        threadId: string,
        role: "bot" | "user",
        blocks: MessageBlock[],
        runId?: string,
        clientNonce?: string,
      ): Promise<ThreadMessage> => {
        const m = await db.prisma.message.create({
          data: { threadId, seq: ++seq, role, blocks, runId, clientNonce },
        });
        return {
          id: m.id,
          threadId,
          seq: m.seq,
          role,
          blocks,
          runId,
          createdAt: m.createdAt.toISOString(),
        };
      };
      const words: MessageBlock[] = [{ kind: "text", text: "Same words in different requests" }];
      const original = await message(main.id, "user", words);
      const previous = await threadRun(main.id, original.id);
      const card = await message(
        main.id,
        "bot",
        [{ kind: "ask", text: "Open it?", toolCallId: "call-open" }],
        previous.id,
      );
      const answer = await message(main.id, "user", words, previous.id);
      const session = await db.prisma.conversationSession.create({
        data: { id: randomUUID(), ...owner, threadId: main.id, botId: first.botId },
      });
      const input = await db.prisma.sessionInput.create({
        data: {
          sessionId: session.id,
          seq: 1,
          kind: "cardAnswer",
          trigger: "user",
          messageId: answer.id,
          payload: { runId: previous.id, toolCallId: "call-open" },
        },
      });
      await db.prisma.event.create({
        data: {
          spaceId: actor.spaceId,
          threadId: main.id,
          botId: first.botId,
          seq: 1000,
          type: "thread.choice",
          runId: previous.id,
          payload: {
            messageId: card.id,
            answerMessageId: answer.id,
            answeredByUserId: actor.userId,
          },
        },
      });
      const resumed = await threadRun(main.id, original.id, input.id);
      const roleCard = await message(
        main.id,
        "bot",
        [{ kind: "role_link", groupId: "role-sample", title: "Role" }],
        resumed.id,
      );
      const copy = await message(
        role,
        "user",
        words,
        undefined,
        roleSourceNonce(nativeRecruiterDeliveryKey(answer.id)),
      );
      const worker = await threadRun(role, copy.id, undefined, "bot_message");
      const draft = await message(role, "bot", words, worker.id);
      const sources = async (thread: string, m: ThreadMessage, as: Actor = actor) =>
        (await withReplySources(db.prisma, as, thread, [m]))[0]?.requestMessageIds ?? [];
      expect(await sources(main.id, roleCard)).toEqual(
        expect.arrayContaining([original.id, answer.id, card.id]),
      );
      expect(await sources(role, draft)).toEqual(
        expect.arrayContaining([copy.id, answer.id, card.id]),
      );
      expect(await sources(main.id, card)).toEqual([original.id]);
      expect(await sources(main.id, draft)).toEqual([]);
      expect(
        await sources(role, draft, { ...actor, userId: other.userId, spaceId: other.spaceId }),
      ).toEqual([]);
      for (const forbidden of [sibling.id, other.threadId]) {
        const hidden = await message(forbidden, "user", words);
        const invalidCopy = await message(
          role,
          "user",
          words,
          undefined,
          roleSourceNonce(nativeRecruiterDeliveryKey(hidden.id)),
        );
        const invalidRun = await threadRun(role, invalidCopy.id, undefined, "bot_message");
        const own = await message(role, "bot", words, invalidRun.id);
        expect(await sources(role, own)).toEqual([invalidCopy.id]);
      }
      // A normal human send may use a client nonce. A nonce alone never proves a native handoff.
      const forged = await message(
        role,
        "user",
        words,
        undefined,
        roleSourceNonce(nativeRecruiterDeliveryKey(original.id)),
      );
      const fakeRun = await threadRun(role, forged.id);
      const fakeReply = await message(role, "bot", words, fakeRun.id);
      expect(await sources(role, fakeReply)).not.toContain(original.id);
      const newQuestion = await message(role, "user", words);
      const single = await threadRun(role, newQuestion.id);
      const secondBot = await db.prisma.bot.create({
        data: { ...owner, name: "Other lane", color: "blue" },
      });
      const otherLane = await db.prisma.conversationSession.create({
        data: { id: randomUUID(), ...owner, threadId: role, botId: secondBot.id },
      });
      await db.prisma.sessionInput.create({
        data: {
          sessionId: otherLane.id,
          seq: 1,
          kind: "message",
          trigger: "user",
          messageId: newQuestion.id,
          payload: {},
        },
      });
      const direct = await message(role, "bot", words, single.id);
      expect(await sources(role, direct)).toEqual([newQuestion.id]);
      expect(await sources(role, draft)).not.toContain(newQuestion.id);
      // A steer arrived before both texts, but the first assistant frame still descended from the original input.
      const roleSession = await db.prisma.conversationSession.create({
        data: { id: randomUUID(), ...owner, threadId: role, botId: first.botId },
      });
      await db.prisma.sessionInput.create({
        data: {
          id: single.id,
          sessionId: roleSession.id,
          seq: 1,
          kind: "message",
          trigger: "user",
          messageId: newQuestion.id,
          operationId: single.id,
          payload: {},
        },
      });
      const steer = await message(role, "user", words);
      const admitted = await db.prisma.sessionInput.create({
        data: {
          sessionId: roleSession.id,
          seq: 2,
          kind: "message",
          trigger: "user",
          messageId: steer.id,
          operationId: single.id,
          payload: {},
        },
      });
      const firstFrame = randomUUID(),
        secondFrame = randomUUID(),
        queuedFrame = randomUUID(),
        queuedReply = randomUUID(),
        peerFrame = randomUUID(),
        peerReply = randomUUID();
      await db.prisma.sessionEntry.createMany({
        data: [
          { uuid: single.id, parentUuid: null, type: "user" },
          { uuid: admitted.id, parentUuid: single.id, type: "user" },
          { uuid: firstFrame, parentUuid: single.id, type: "assistant" },
          { uuid: secondFrame, parentUuid: admitted.id, type: "assistant" },
          ...[
            { uuid: queuedFrame, reply: queuedReply, kind: "human" },
            { uuid: peerFrame, reply: peerReply, kind: "peer" },
          ].flatMap(({ uuid, reply, kind }) => [
            {
              uuid,
              parentUuid: single.id,
              type: "attachment",
              attachment: {
                type: "queued_command",
                humanTurn: true,
                origin: { kind },
                source_uuid: admitted.id,
              },
            },
            { uuid: reply, parentUuid: uuid, type: "assistant" },
          ]),
        ].map((body, index) => ({
          sessionId: roleSession.id,
          id: JSON.stringify(["claude", "", body.uuid]),
          seq: index + 1,
          type: "claude",
          customType: "",
          timestamp: BigInt(Date.now()),
          body,
        })),
      });
      const published = async (uuid: string) => {
        const reply = await message(role, "bot", words, single.id);
        await db.prisma.message.update({ where: { id: reply.id }, data: { piEntryId: uuid } });
        return reply;
      };
      const oldReply = await published(firstFrame);
      const newReply = await published(secondFrame);
      expect(await sources(role, oldReply)).toEqual([newQuestion.id]);
      expect(await sources(role, newReply)).toEqual([steer.id]);
      expect(await sources(role, await published(queuedReply))).toEqual([steer.id]);
      expect(await sources(role, await published(peerReply))).toEqual([newQuestion.id]);
      const sideFrame = randomUUID();
      const side = await published(sideFrame);
      await db.prisma.message.update({
        where: { id: side.id },
        data: { replyToMessageId: steer.id },
      });
      expect(await sources(role, side)).toEqual([]);
      await db.prisma.sessionInput.update({
        where: { id: admitted.id },
        data: { piEntryId: sideFrame, deliveredAt: new Date() },
      });
      expect(await sources(role, side)).toEqual([steer.id]);
      expect(await sources(role, await published(randomUUID()))).toEqual([]);
      await db.prisma.sessionInput.update({
        where: { id: admitted.id },
        data: { piEntryId: null, deliveredAt: null },
      });
      const unframed = await message(
        role,
        "bot",
        [{ kind: "role_link", title: "Ambiguous", groupId: "another" }],
        single.id,
      );
      expect(await sources(role, unframed)).toEqual([]);
      await db.prisma.sessionInput.update({
        where: { id: admitted.id },
        data: { operationId: null },
      });
      expect(await sources(role, unframed)).toEqual([]);
      expect(await sources(role, oldReply)).toEqual([newQuestion.id]);
      expect(await sources(role, newReply)).toEqual([steer.id]);

      // A confirmed external action need not create a human message. The exact tool/effect identifies its card.
      const protectedCard = await message(
        main.id,
        "bot",
        [{ kind: "ask", text: "Send?", approvalEffectId: "effect-1" }],
        resumed.id,
      );
      const protectedSibling = await message(
        main.id,
        "bot",
        [{ kind: "ask", text: "Send?", approvalEffectId: "effect-2" }],
        resumed.id,
      );
      const decision = await db.prisma.sessionInput.create({
        data: {
          sessionId: session.id,
          seq: 2,
          kind: "cardAnswer",
          trigger: "user",
          payload: { runId: resumed.id, effectId: "effect-1" },
        },
      });
      const decisionRun = await threadRun(main.id, original.id, decision.id);
      const receipt = await message(main.id, "bot", words, decisionRun.id);
      const approved = await sources(main.id, receipt);
      expect(approved).toContain(protectedCard.id);
      expect(approved).not.toContain(protectedSibling.id);

      // A press no paused call takes (a held-open question, or a card whose run ended) reaches the
      // agent as the recruiter's message; the reply answers that card too (CW mandarin play).
      const heldCard = await message(
        main.id,
        "bot",
        [{ kind: "ask", text: "Count only confirmed?", toolCallId: "call-held", heldOpen: true }],
        resumed.id,
      );
      const press = await message(main.id, "user", [{ kind: "text", text: "Only confirmed" }]);
      const pressInput = await db.prisma.sessionInput.create({
        data: {
          sessionId: session.id,
          seq: 3,
          kind: "message",
          trigger: "user",
          messageId: press.id,
          payload: { answeredCardId: heldCard.id, runId: resumed.id },
        },
      });
      const pressRun = await threadRun(main.id, press.id, pressInput.id);
      const pressReply = await message(main.id, "bot", words, pressRun.id);
      expect(await sources(main.id, pressReply)).toEqual(
        expect.arrayContaining([press.id, heldCard.id]),
      );
    } finally {
      for (const actor of actors) {
        await db.prisma.messagingIdentity.deleteMany({ where: { userId: actor.userId } });
        await db.prisma.organization.deleteMany({ where: { id: actor.spaceId } });
        await db.prisma.user.deleteMany({ where: { id: actor.userId } });
      }
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);
