// The transport is synthetic; job, inbound identity, inbox admission and delayed push are real.
import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db"
import { projectRecruitingInboxMessages } from "@rakazo/domain/mail"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import { afterAll, describe, expect, it, vi } from "vitest";
import { mailSweepFixture } from "../../../infra/acceptance/fixtures/mail-observation.mjs";
import { receiveInstantlyPush } from "../../adapters/src/mail-push.js";
import { startRecruitingCheckin } from "../../adapters/src/recruiting-checkin.js";
import * as correspondence from "../../adapters/src/recruiting-reads.js";

const url = process.env.MAIL_OBSERVATION_TEST_DATABASE_URL;
(url ? describe : describe.skip)("sweep-first mail observation against real role records", () => {
  const db = createDb(url!),
    { prisma } = db,
    id = randomUUID(),
    bot = randomUUID(),
    source = randomUUID(),
    role = randomUUID(),
    campaign = randomUUID();
  const actor = { userId: id, spaceId: id, email: `${id}@example.test`, isDeploymentOwner: false },
    scope = { userId: id, spaceId: id };
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
    await db.pool.end();
  });
  it("holds the matching provider hook until the ordinary check-in has admitted this exact mail", async () => {
    expect(new URL(url!).hostname).toBe("127.0.0.1");
    await prisma.user.create({ data: { id, name: "A", email: actor.email } });
    await prisma.organization.create({ data: { id, slug: id, name: "A", createdAt: new Date() } });
    await prisma.space.create({ data: { id, organizationId: id, name: "A" } });
    await prisma.bot.create({
      data: {
        id: bot,
        ...scope,
        name: "Kruit",
        color: "blue",
        spawnKey: `recruiting:${id}:main`,
      },
    });
    const global = recruitingGlobalGroupId(actor);
    for (const groupId of [global, role]) {
      await prisma.chatGroup.create({ data: { id: groupId, ...scope, name: groupId } });
      await prisma.chatGroupMember.create({ data: { groupId, botId: bot } });
      await prisma.thread.create({ data: { id: groupId, ...scope, groupId } });
    }
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRole.create({
        data: {
          id: role,
          ...scope,
          title: "R",
          sourceThreadId: role,
          currentRevisionId: role,
          revision: 1,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: role,
          roleId: role,
          revision: 1,
          sourceRefs: [],
          criteria: [],
          preferences: [],
          definitionQuestions: [],
        },
      });
      await tx.thread.update({ where: { id: role }, data: { activeRecruitingRoleId: role } });
    });
    await prisma.mcpServer.create({
      data: {
        id: source,
        ...scope,
        name: "test",
        slug: "mail",
        transport: "streamable_http",
        endpoint: "https://mcp.instantly.ai/mcp",
      },
    });
    await prisma.botMcpServer.create({
      data: { ...scope, botId: bot, serverId: source, allowAllTools: true },
    });
    const mailbox = "team@example.test",
      lead = "b@example.test",
      time = new Date().toISOString();
    await prisma.recruitingRoleCampaign.create({
      data: {
        ...scope,
        key: randomUUID(),
        roleId: role,
        mcpServerId: source,
        campaignId: campaign,
        eaccount: mailbox,
        link: "role",
        state: {},
      },
    });
    await prisma.recruitingSendingMailbox.create({
      data: {
        ...scope,
        id: randomUUID(),
        mcpServerId: source,
        email: mailbox,
        domain: "example.test",
        displayName: "A",
        createdAt: new Date(),
      },
    });
    const orig = {
      id: randomUUID(),
      thread_id: randomUUID(),
      ue_type: 2,
      subject: "Re: hello",
      timestamp_created: time,
      eaccount: mailbox,
      lead,
      campaign_id: campaign,
    };
    const received = {
      id: `${source}:${orig.id}`,
      sourceId: source,
      sourceName: "test",
      providerMessageId: orig.id,
      providerThreadId: orig.thread_id,
      eaccount: mailbox,
      campaignId: campaign,
      direction: "received" as const,
      savedRead: null,
      sender: lead,
      recipients: [mailbox],
      subject: orig.subject,
      body: "Please use email.",
      receivedFiles: [],
      snippet: false,
      date: time,
      url: null,
    };
    const sent = {
      ...received,
      id: randomUUID(),
      providerMessageId: randomUUID(),
      direction: "sent" as const,
      sender: mailbox,
      recipients: [lead],
    };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: role,
      emails: [sent],
      observedAt: new Date(),
    });
    const read = vi.spyOn(correspondence, "getRecruitingCorrespondence");
    const jobs = { enqueue: vi.fn(), cancel: vi.fn(), close: vi.fn() },
      events = { wakeSessions: vi.fn(async () => undefined) };
    const content = {
      campaign_id: campaign,
      event_type: "reply_received",
      lead_email: lead,
      email_account: mailbox,
      timestamp: time,
      reply_subject: orig.subject,
    };
    const fixture = mailSweepFixture(prisma, () => [orig]);
    try {
      read.mockResolvedValue({
        roleId: role,
        status: "ready",
        checkedAt: time,
        connectionChanged: false,
        connections: [],
        events: [],
        contacts: [],
        partial: false,
        nextCursor: null,
        emails: [sent, received],
      });
      let offered = false;
      const deferred = fixture.push(
        new Request("http://127.0.0.1/hook", { method: "POST", body: JSON.stringify(content) }),
        async (request: Request) => {
          offered = true;
          await receiveInstantlyPush({ prisma, jobs }, await request.json());
          return Response.json({ ok: true });
        },
      );
      expect(offered).toBe(false);
      await startRecruitingCheckin(
        { prisma, jobs, events, connector: { execute: vi.fn() } },
        { threadId: role },
      );
      expect(read).toHaveBeenCalled();
      const native = await prisma.sessionInput.findMany({
        where: { session: { threadId: role } },
        select: { payload: true },
      });
      expect(native).toMatchObject([
        {
          payload: { wakeKey: expect.stringMatching(/^inbound-mail:/), checkinReplyIds: [orig.id] },
        },
      ]);
      const indexed = await prisma.recruitingInboxMessage.findMany({
        where: { roleId: role, direction: "received" },
        select: { email: true },
      });
      expect(indexed).toMatchObject([{ email: { providerMessageId: orig.id } }]);
      const pushed = await deferred;
      expect(pushed.status).toBe(200);
      expect(read).toHaveBeenCalled();
      await startRecruitingCheckin(
        { prisma, jobs, events, connector: { execute: vi.fn() } },
        { threadId: role },
      );
      expect(
        await prisma.sessionInput.count({
          where: {
            session: { threadId: role },
            payload: { path: ["checkinReplyIds"], array_contains: [orig.id] },
          },
        }),
      ).toBe(1);
      expect((await fixture.original(orig)).mailId).toBe(orig.id);
    } finally {
      read.mockRestore();
    }
  });
});
