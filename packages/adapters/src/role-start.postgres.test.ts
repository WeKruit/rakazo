import { randomUUID } from "node:crypto";
import { createDb, createThreadMessageInTransaction } from "@rakazo/db";
import { expect, it } from "vitest";
import { copyRecruiterMessageToRole, openRoleGroup } from "./role-start.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "opens one role per title when one message asks for several in parallel (staging 11-16)",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const id = `role-start-${randomUUID()}`;
    try {
      await p.user.create({ data: { id, name: "Synthetic owner", email: `${id}@test.invalid` } });
      await p.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
      await p.space.create({ data: { id, name: id, organizationId: id } });
      await p.member.create({
        data: { id, organizationId: id, userId: id, role: "member", createdAt: new Date() },
      });
      await p.spaceMember.create({
        data: { id, organizationId: id, spaceId: id, userId: id, createdAt: new Date() },
      });
      for (const bot of ["main", "reviewer"])
        await p.bot.create({
          data: { id: `${id}-${bot}`, spaceId: id, userId: id, name: bot, color: "purple" },
        });
      await p.thread.create({ data: { id, spaceId: id, userId: id, botId: `${id}-main` } });
      const original = await p.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: id,
          role: "user",
          blocks: [
            { kind: "text", text: "Use the attached brief." },
            {
              kind: "file",
              name: "brief.pdf",
              size: 10,
              mimeType: "application/pdf",
              artifactId: "synthetic-brief",
            },
          ],
        }),
      );
      const consumed = await p.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: id,
          role: "user",
          blocks: [{ kind: "text", text: "Create these three: Java, Android, data engineer" }],
        }),
      );
      const open = (title: string) =>
        openRoleGroup(p, {
          spaceId: id,
          userId: id,
          threadId: id,
          title,
          askedMessageId: consumed.id,
          botIds: [`${id}-main`, `${id}-reviewer`],
        });
      const opened = await Promise.all(["Java", "Android", "Data Engineer"].map(open));
      expect(new Set(opened.map((role) => role.group?.id)).size).toBe(3);
      expect(opened.map((role) => role.group?.name).sort()).toEqual([
        "Android",
        "Data Engineer",
        "Java",
      ]);
      // Branch play 11-28 (candidate-long-conversation 8→1): a role opened without its record
      // failed every send after one failed save. Each conversation opens with its role linked.
      for (const role of opened) {
        const thread = await p.thread.findUniqueOrThrow({ where: { id: role.group!.thread!.id } });
        const saved = await p.recruitingRole.findUniqueOrThrow({
          where: { id: thread.activeRecruitingRoleId! },
          include: { revisions: true },
        });
        expect(saved).toMatchObject({ title: role.group?.name, sourceThreadId: thread.id });
        expect(saved.revisions[0]?.sourceRefs).toMatchObject([
          { kind: "original_material", anchor: { kind: "message" } },
        ]);
        expect(saved.revisions[0]?.criteria).toEqual([]);
      }
      // Asking again for one of them finds the same role.
      await p.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: id,
          role: "user",
          blocks: [{ kind: "text", text: "An unread request for a different team." }],
        }),
      );
      const repeat = await open("Java");
      expect(repeat.askedMessageId).toBe(consumed.id);
      expect(repeat.group?.id).toBe(opened[0]?.group?.id);
      expect(repeat.roleId).toBe(opened[0]?.roleId);
      const teamThreadId = repeat.group.thread!.id;
      const copy = () =>
        copyRecruiterMessageToRole(
          { prisma: p, events: { notify: async () => undefined } },
          { spaceId: id, threadId: id },
          {
            threadId: teamThreadId,
            botId: `${id}-main`,
            deliveryKey: repeat.roleKey,
            askedMessageId: consumed.id,
            originalRequestId: original.id,
            title: "Java",
          },
        );
      const copies = await Promise.all([copy(), copy()]);
      expect(copies[0]).toContain("brief.pdf (artifact synthetic-brief)");
      const receipts = await p.message.findMany({
        where: { threadId: teamThreadId, role: "user" },
      });
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.blocks).toEqual([
        ...(original.blocks as object[]),
        ...(consumed.blocks as object[]),
      ]);
      expect(await p.recruitingRole.count({ where: { spaceId: id } })).toBe(3);
    } finally {
      await p.recruitingRole.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
      await p.chatGroup.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
      await p.thread.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
      await p.bot.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
      await p.spaceMember.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
      await p.space.deleteMany({ where: { id } }).catch(() => undefined);
      await p.member.deleteMany({ where: { id } }).catch(() => undefined);
      await p.organization.deleteMany({ where: { id } }).catch(() => undefined);
      await p.user.deleteMany({ where: { id } }).catch(() => undefined);
      await p.$disconnect();
      await db.pool.end();
    }
  },
);
