import { randomInt, randomUUID } from "node:crypto";
import { createDb, createThreadMessage, createThreadMessageInTransaction } from "@rakazo/db"
import { answerRunInput, provisionMessagingIdentity, submitConversationInput } from "@rakazo/domain/conversations";
import { readRecruitingClientCompany, recruitingRoleClientSection } from "@rakazo/domain/crm";
import { expect, it } from "vitest";
import { earlierRoleMaterial } from "@rakazo/agent/runtime/claude-role-opening";
import { roleArtifactAccess } from "../../artifact-read.js";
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
      const correction = await createThreadMessage(p, {
        threadId: id, role: "user", blocks: [{ kind: "text", text: "Correction to the brief: remote is fine." }],
      });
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
      const actor = { spaceId: id, userId: id };
      const roleForRetry = opened[2]!.group;
      const retry = await createThreadMessage(p, {threadId:id,role:"user",blocks:[{kind:"text",text:"Retry the search using the supplied brief."}]});
      const key = {...actor,threadId:id,botId:id+"-main"};
      const selected = [correction.id, original.id, correction.id];
      const retryInput = {threadId:roleForRetry.thread!.id,botId:key.botId,deliveryKey:"retry",askedMessageId:retry.id};
      const retryDeps = {prisma:p,events:{notify:async()=>{}}};
      const resend = (materialMessageIds?: string[]) =>
        copyRecruiterMessageToRole(retryDeps, key, { ...retryInput, materialMessageIds });
      await resend();
      await resend([original.id]);
      await resend(selected);
      await resend([original.id, correction.id]);
      const retried = await p.message.findMany({where:{threadId:retryInput.threadId,role:"user"}});
      expect(retried).toHaveLength(1);
      expect(retried[0]?.blocks).toEqual([original, correction, retry].flatMap(m => m.blocks as object[]));
      await expect(resend([correction.id])).rejects.toThrow("already included");
      const { late } = await p.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${retryInput.threadId} FOR NO KEY UPDATE`;
        const late = resend([original.id, correction.id, consumed.id]);
        await submitConversationInput(tx, { ...key, threadId: retryInput.threadId }, {
          kind: "message", trigger: "user", messageId: retried[0]!.id,
          payload: { text: "Original brief, correction and retry", forwarded: true },
        });
        return { late };
      });
      await late;
      expect((await p.message.findUniqueOrThrow({ where: { id: retried[0]!.id } })).blocks).toEqual(retried[0]!.blocks);
      const foreign = receipts[0]!.id;
      await expect(resend([original.id, foreign])).rejects.toThrow("earlier material");
      await expect(copyRecruiterMessageToRole(retryDeps, { ...key, userId: "other" }, {
        ...retryInput, materialMessageIds: selected,
      })).rejects.toThrow("earlier material");
      expect(await earlierRoleMaterial(p,key,retry.id,selected)).toEqual([original.id, correction.id]);
      expect(await earlierRoleMaterial(p,key,retry.id,[original.id, foreign])).toBeUndefined();
      expect(await earlierRoleMaterial(p,{...key,threadId:teamThreadId},retry.id,[original.id])).toBeUndefined();
      expect(await earlierRoleMaterial(p,key,original.id,[retry.id])).toBeUndefined();
      // Sample play 12-12: "mark Daniel not a fit in Junior" reached Junior without the link the
      // recruiter gave earlier in text; Kruit names that message and it travels along.
      const linkGiven = await createThreadMessage(p,{threadId:id,role:"user",blocks:[{kind:"text",text:"Daniel Kim https://www.linkedin.com/in/sim-daniel"}]});
      const notFit = await createThreadMessage(p,{threadId:id,role:"user",blocks:[{kind:"text",text:"Mark Daniel not a fit here: too senior"}]});
      expect(await earlierRoleMaterial(p,key,notFit.id,[linkGiven.id])).toEqual([linkGiven.id]);
      await expect(resend([original.id, linkGiven.id])).rejects.toThrow("earlier material");
      const grant = (threadId: string, groupId: string) =>
        roleArtifactAccess(p, actor, {id:threadId, groupId})({groupId:null,runId:null}, "synthetic-brief");
      await createThreadMessage(p,{threadId: teamThreadId, role:"user", blocks:[{kind:"text",text:"Please reread the original attachment."}]});
      expect(await grant(teamThreadId,repeat.group.id)).toBe(true);
      const other = opened[1]!.group;
      await createThreadMessage(p,{threadId:other.thread!.id,role:"user",blocks:[{kind:"text",text:"synthetic-brief"}]});
      expect(await grant(other.thread!.id,other.id)).toBe(false);
      expect(await p.recruitingRole.count({ where: { spaceId: id } })).toBe(3);
      const fromEarlier = (materialMessageIds: string[], materialRef?: string, title = "Engineer") =>
        openRoleGroup(p, {
          ...actor, threadId: id, title, askedMessageId: retry.id,
          materialMessageIds, materialRef, botIds: [key.botId, id + "-reviewer"],
        });
      await expect(fromEarlier([linkGiven.id])).rejects.toThrow();
      await expect(fromEarlier([original.id], "foreign.pdf")).rejects.toThrow("materialRef");
      expect(await p.recruitingRole.count({ where: { spaceId: id } })).toBe(3);
      const file = await fromEarlier([original.id], "brief.pdf");
      expect((await fromEarlier(selected, "synthetic-brief")).roleId).toBe(file.roleId);
      const old = await fromEarlier([original.id]);
      expect(old.roleKey).toBe(JSON.stringify([retry.id, original.id, "engineer"]));
      expect.soft((await fromEarlier([original.id], undefined, "Designer")).roleId).not.toBe(old.roleId);
      const revised = await fromEarlier(selected);
      expect(revised.roleId).not.toBe(old.roleId);
      expect((await fromEarlier([original.id, correction.id])).roleId).toBe(revised.roleId);
      expect((await fromEarlier(selected, undefined, "Designer")).roleId).not.toBe(revised.roleId);
      const fromLink = (materialMessageIds?: string[]) => openRoleGroup(p, {
        ...actor, threadId: id, title: "Engineer", askedMessageId: linkGiven.id,
        materialMessageIds, materialRef: "https://www.linkedin.com/in/sim-daniel", botIds: [key.botId, id + "-reviewer"],
      });
      expect((await fromLink([original.id])).roleId).toBe((await fromLink()).roleId);
      expect((await fromEarlier([consumed.id])).roleId).not.toBe(old.roleId);
      expect((await fromEarlier([original.id])).roleId).toBe(old.roleId);

      const owner = { ...actor, email: "", isDeploymentOwner: false };
      const openFor = async (client: string, title: string, clientUrl: string) => {
        const request = await createThreadMessage(p, {
          threadId: id, role: "user", blocks: [{ kind: "text", text: `${title} at ${client} ${clientUrl}` }],
        });
        return openRoleGroup(p, {
          ...actor, threadId: id, title, client, clientUrl, askedMessageId: request.id,
          botIds: [key.botId, id + "-reviewer"],
        });
      };
      expect(await p.botSection.count({ where: actor })).toBe(0);
      for (const [name, url, saved] of [
        ["Elm", "https://www.elm.example/", { website: "https://www.elm.example/", linkedinUrl: null }],
        ["Ash", "https://uk.linkedin.com/company/ash/home/", { website: null, linkedinUrl: "https://www.linkedin.com/company/ash" }],
      ] as const) {
        const initial = await openFor(name, "Analyst", url);
        const sectionId = initial.group.sectionId!;
        expect(await readRecruitingClientCompany(p, owner, sectionId)).toMatchObject(saved);
        await p.recruitingClientCompany.update({ where: { sectionId }, data: { pitch: "Recruiter edit" } });
        const next = await openFor(name, "Engineer", url);
        expect(next.roleId).not.toBe(initial.roleId);
        expect(next.group.sectionId).toBe(sectionId);
        expect(await readRecruitingClientCompany(p, owner, sectionId)).toMatchObject({ ...saved, pitch: "Recruiter edit" });
      }
      for (const url of ["https://jobs.example/123", "https://www.linkedin.com/in/person"]) {
        await expect(openFor("Maple", "Designer", url)).rejects.toThrow("clientUrl");
      }
      expect(await p.botSection.count({ where: actor })).toBe(2);

      // The recruiter's company link distinguishes clients even when their names differ only by case.
      const client = (name: string, website: string, linkedinUrl?: string) =>
        p.botSection.create({
          data: {
            ...actor, name,
            recruitingClientCompany: { create: { ...actor, website, linkedinUrl } },
          },
        });
      const first = await client("Cedar", "https://first.example");
      const second = await client("CEDAR", "https://second.example", "https://www.linkedin.com/company/second");
      const companyRequest = await createThreadMessage(p, {
        threadId: id, role: "user",
        blocks: [{ kind: "text", text: "Open a designer role at Cedar https://www.second.example/" }],
      });
      const fileClient = (askedMessageId: string, clientUrl?: string, materialRef?: string) => openRoleGroup(p, {
        ...actor, threadId: id, title: "Designer", client: "Cedar", askedMessageId, clientUrl, materialRef,
        botIds: [`${id}-main`, `${id}-reviewer`],
      });
      const designer = await fileClient(companyRequest.id, "https://www.second.example/");
      const section = await recruitingRoleClientSection(p, owner, {
        threadId: designer.group.thread!.id, roleId: designer.roleId!,
      });
      expect((await readRecruitingClientCompany(p, owner, section!)).website).toBe("https://second.example");
      await p.chatGroup.update({ where: { id: designer.group.id }, data: { sectionId: first.id } });
      expect((await fileClient(companyRequest.id)).group.sectionId).toBe(first.id);

      const page = "https://uk.linkedin.com/company/second/home/";
      const both = await createThreadMessage(p, {
        threadId: id, role: "user",
        blocks: [{ kind: "text", text: `Cedar https://first.example and ${page}` }],
      });
      expect((await fileClient(both.id)).group.sectionId).toBeNull();
      expect((await fileClient(both.id, page, "https://first.example")).group.sectionId).toBe(second.id);
      const unknown = await createThreadMessage(p, {
        threadId: id, role: "user",
        blocks: [{ kind: "text", text: "Cedar https://third.example" }],
      });
      expect((await fileClient(unknown.id, "https://third.example")).group.sectionId).toBeNull();
      const noLink = await createThreadMessage(p, {
        threadId: id, role: "user", blocks: [{ kind: "text", text: "Designer at Cedar" }],
      });
      expect((await fileClient(noLink.id)).group.sectionId).toBeNull();
      const reference = await createThreadMessage(p, {
        threadId: id, role: "user", blocks: [{ kind: "text", text: "Cedar, reference https://first.example" }],
      });
      expect((await fileClient(reference.id, undefined, "https://first.example")).group.sectionId).toBeNull();
      const before = await p.chatGroup.count({ where: actor });
      await expect(fileClient(reference.id, "https://second.example")).rejects.toThrow("clientUrl");
      expect(await p.chatGroup.count({ where: actor })).toBe(before);
      await p.botSection.update({ where: { id: second.id }, data: { name: "Other" } });
      const job = await createThreadMessage(p, {
        threadId: id, role: "user", blocks: [{ kind: "text", text: "Cedar https://jobs.example/2 https://linkedin.com/in/person" }],
      });
      expect((await fileClient(job.id, undefined, "https://jobs.example/2")).group.sectionId).toBe(first.id);
      expect((await fileClient(unknown.id, "https://third.example", "https://third.example")).group.sectionId).toBeNull();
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

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "opens a role only from the current answer to that card and preserves an already committed role",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const address = "+1666" + randomInt(1000000, 9999999);
    const owner = await provisionMessagingIdentity(
      p,
      { address, provider: "sendblue" },
      {
        signupsEnabled: undefined,
        signupAllowlist: undefined,
      },
    );
    const { spaceId, userId, threadId, botId } = owner;
    try {
      const teammate = await p.bot.create({
        data: { spaceId, userId, name: "Reviewer", color: "blue" },
      });
      const original = await createThreadMessage(p, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "Please check first." }],
      });
      const run = await p.run.create({
        data: {
          spaceId,
          userId,
          threadId,
          botId,
          sourceMessageId: original.id,
          trigger: "user",
          status: "waiting_input",
        },
      });
      const card = await createThreadMessage(p, {
        threadId,
        role: "bot",
        botId,
        runId: run.id,
        blocks: [
          {
            kind: "ask",
            text: "Open or hold?",
            status: "pending",
            actions: [
              { id: "one", label: "Open" },
              { id: "two", label: "Hold" },
            ],
          },
        ],
      });
      expect(
        await answerRunInput(p, {
          spaceId,
          threadId,
          runId: run.id,
          messageId: card.id,
          answeredByUserId: userId,
          answer: "one",
        }),
      ).toBe(true);
      const picked = await p.sessionInput.findFirstOrThrow({
        where: { kind: "cardAnswer", session: { threadId, botId } },
        select: { messageId: true },
      });
      const open = (title: string, decisionMessageId: string, askedMessageId = original.id) =>
        openRoleGroup(p, {
          spaceId,
          userId,
          threadId,
          title,
          askedMessageId,
          decisionMessageId,
          botIds: [botId, teammate.id],
        });
      const send = (answerTo?: string) =>
        p.$transaction(async (tx) => {
          const m = await createThreadMessageInTransaction(tx, {
            threadId,
            role: "user",
            replyToMessageId: card.id,
            blocks: [{ kind: "text", text: "Follow up" }],
          });
          await submitConversationInput(
            tx,
            { spaceId, userId, threadId, botId },
            {
              kind: "message",
              trigger: "user",
              messageId: m.id,
              payload: {
                text: "Follow up",
                ...(answerTo ? { answeredCardId: answerTo, runId: run.id } : {}),
              },
            },
          );
          return m.id;
        });
      // An ordinary same-thread reply and another card's answer do not revise this decision.
      const independent = await send();
      await send("other-card");
      const first = await open("First opening", picked.messageId!);
      const corrected = await send(card.id);
      await expect(open("Pending opening", picked.messageId!)).rejects.toThrow(/newer answer/);
      expect((await open("First opening", picked.messageId!)).roleId).toBe(first.roleId);
      expect(await p.recruitingRole.count({ where: { spaceId, userId } })).toBe(1);
      expect((await open("Pending opening", corrected)).roleId).toBeTruthy();
      expect((await open("Pending opening", independent, independent)).roleId).toBeTruthy();
      expect(await p.recruitingRole.count({ where: { spaceId, userId } })).toBe(3);
    } finally {
      await p.messagingIdentity.deleteMany({ where: { address } });
      await p.organization.deleteMany({ where: { id: spaceId } });
      await p.user.deleteMany({ where: { id: userId } });
      await p.$disconnect();
      await db.pool.end();
    }
  },
);
