import { randomInt } from "node:crypto";
import { createDb, createThreadMessage } from "@rakazo/db"
import { createGroupRepos, provisionMessagingIdentity, recordTypedCardAnswers } from "@rakazo/domain/conversations"
import { setRecruitingRoleArchived } from "@rakazo/domain/roles";
import { expect, it } from "vitest";
import { selectRecruiterSource } from "./claude-peers.js";
import { typedRoleQuestion } from "./claude-role-opening.js";
import { archivedRecruitingRoles, openRecruitingRoles } from "@rakazo/adapters/modules/recruiting/roles/open-recruiting-roles";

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
      expect(linked).toEqual({ originalRequestId: brief.id });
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

// Stage 12-15 (chat-archive-role): archiving a role also archives its conversation, and Kruit's
// archived list and restore then found nothing because they read only roles whose chat was open.
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "lists and finds a role archived with its conversation for restore",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const key = await provisionMessagingIdentity(p, { address, provider: "sendblue" }, {
      signupsEnabled: undefined, signupAllowlist: undefined,
    });
    const { spaceId, userId, botId } = key;
    const owner = { spaceId, userId, email: "fixture@example.test", isDeploymentOwner: false };
    try {
      const second = (await p.bot.create({ data: { spaceId, userId, name: "Search", color: "green" } })).id;
      const role = await createGroupRepos(p).createGroup(owner, { name: "Archived role", botIds: [botId, second], role: true });
      const roleId = role.roleId!;
      const { revision } = await p.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
      await setRecruitingRoleArchived(p, owner, { operation: "archive", roleId, expectedRevision: revision });
      expect((await p.chatGroup.findUniqueOrThrow({ where: { id: role.id } })).archivedAt).not.toBeNull();
      expect(await p.recruitingRole.findFirst({ where: { ...openRecruitingRoles(key), id: roleId } })).toBeNull();
      // The old archived read: open-role scope with archivedAt flipped, which missed this role.
      expect(await p.recruitingRole.findFirst({ where: { ...openRecruitingRoles(key), archivedAt: { not: null }, id: roleId } })).toBeNull();
      expect(await p.recruitingRole.findFirst({ where: { ...archivedRecruitingRoles(key), id: roleId } })).toMatchObject({ id: roleId });
      expect(await p.recruitingRole.findFirst({ where: { ...archivedRecruitingRoles({ spaceId, userId: "other-user" }), id: roleId } })).toBeNull();
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);
