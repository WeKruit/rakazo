import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb } from "../../db/src/client.js";
import * as db from "../../db/src/index.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("outreach people (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `outreach-user-${suffix}`;
  const otherId = `outreach-other-${suffix}`;
  const spaceId = `outreach-space-${suffix}`;
  const actor = { userId, spaceId };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let roleId: string;
  let serverId: string;
  let threadId: string;

  beforeAll(async () => {
    const created = createDb(databaseUrl!);
    prisma = created.prisma;
    close = async () => {
      await prisma.$disconnect();
      await created.pool.end();
    };
    const organizationId = `outreach-org-${suffix}`;
    await prisma.user.create({
      data: { id: userId, name: "Pat <Owner>", email: `${userId}@x.test` },
    });
    await prisma.user.create({ data: { id: otherId, name: "Other", email: `${otherId}@x.test` } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Synthetic", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
    const botId = (
      await prisma.bot.create({ data: { spaceId, userId, name: "Sourcer", color: "blue" } })
    ).id;
    threadId = (await prisma.thread.create({ data: { spaceId, userId, botId } })).id;
    const message = await prisma.message.create({
      data: { threadId, seq: 0, role: "user", blocks: [{ kind: "text", text: "Hire" }] },
    });
    const role = await db.createRecruitingRole(
      prisma,
      { ...actor, email: `${userId}@x.test`, isDeploymentOwner: false },
      {
        sourceThreadId: threadId,
        expectedRevision: 0,
        title: "Quality manager",
        sourceRefs: [
          {
            id: "source-jd",
            kind: "original_material",
            anchor: { kind: "message", messageId: message.id, locator: "text:0" },
            readState: "read",
            readAt: "2026-10-23T00:00:00.000Z",
          },
        ],
        preferences: [],
        definitionQuestions: [],
        criteria: [],
      },
    );
    roleId = role.role.id;
    await prisma.thread.update({ where: { id: threadId }, data: { activeRecruitingRoleId: roleId } });
    serverId = (
      await prisma.mcpServer.create({
        data: {
          spaceId,
          userId,
          slug: "instantly",
          name: "mail",
          transport: "http",
          endpoint: "https://x.test",
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.space.deleteMany({ where: { id: spaceId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
    await close();
  });

  it("keeps the newest observation per person and lists people by latest activity", async () => {
    const owner = { userId, spaceId, mcpServerId: serverId, campaignId: "c-1", roleId };
    const receipt = new Date("2026-12-12T10:00:00Z");
    await db.saveOutreachPeople(
      prisma,
      owner,
      [
        { email: "Ann@X.test", status: "waiting", nextAt: new Date("2026-12-13T17:00:00Z") },
        { email: "bo@x.test", status: "sent", lastSentAt: new Date("2026-12-11T09:00:00Z") },
      ],
      receipt,
    );
    // A slower background pass observed before the receipt: it changes nothing.
    await db.saveOutreachPeople(
      prisma,
      owner,
      [{ email: "ann@x.test", status: "paused" }],
      new Date("2026-12-12T09:00:00Z"),
    );
    // A later pass sees the reply and the mail service's interest mark; the earlier sent time is kept.
    await db.saveOutreachPeople(
      prisma,
      owner,
      [
        {
          email: "bo@x.test",
          status: "replied",
          lastReplyAt: new Date("2026-12-12T11:00:00Z"),
          interest: 1,
        },
      ],
      new Date("2026-12-12T11:05:00Z"),
    );
    const page = await db.readSentPeople(prisma, actor, { offset: 0, limit: 1 });
    expect(page.items).toEqual([
      expect.objectContaining({
        email: "ann@x.test",
        name: null,
        status: "waiting",
        roleTitle: "Quality manager",
      }),
    ]);
    expect(page.nextOffset).toBe(1);
    // Counts cover everyone the read matches, not only the page shown.
    expect(page.counts).toEqual({ emailed: 1, waiting: 1, replied: 1, interested: 1 });
    // Only the people still waiting to be emailed, with counts over everyone.
    const waiting = await db.readSentPeople(prisma, actor, {
      status: "waiting",
      offset: 0,
      limit: 5,
    });
    expect(waiting.items.map((person) => person.email)).toEqual(["ann@x.test"]);
    expect(waiting.counts).toEqual({ emailed: 1, waiting: 1, replied: 1, interested: 1 });
    // Only the people the mail service marks interested.
    const interested = await db.readSentPeople(prisma, actor, {
      interested: true,
      offset: 0,
      limit: 5,
    });
    expect(interested.items).toEqual([
      expect.objectContaining({ email: "bo@x.test", status: "replied", interested: true }),
    ]);
    // The role's sends not observed since a time, for this account only.
    const bound = await Promise.all(
      ["c-1", "c-none"].map((campaignId) =>
        prisma.recruitingRoleCampaign.create({
          data: {
            key: `${spaceId}:${campaignId}`,
            userId,
            spaceId,
            roleId,
            mcpServerId: serverId,
            link: "test",
            campaignId,
            state: {},
          },
        }),
      ),
    );
    expect(await db.staleRoleCampaigns(prisma, actor, new Date("2026-12-12T11:00:00Z"))).toEqual([
      bound[1]!.id,
    ]);
    expect(
      new Set(await db.staleRoleCampaigns(prisma, actor, new Date("2026-12-12T12:00:00Z"))),
    ).toEqual(new Set(bound.map((row) => row.id)));
    expect(
      await db.staleRoleCampaigns(prisma, { userId: otherId, spaceId }, new Date(0)),
    ).toEqual([]);
    const next = await db.readSentPeople(prisma, actor, { roleId, offset: 1, limit: 5 });
    expect(next.items).toEqual([
      expect.objectContaining({
        email: "bo@x.test",
        status: "replied",
        lastSentAt: "2026-12-11T09:00:00.000Z",
        lastReplyAt: "2026-12-12T11:00:00.000Z",
      }),
    ]);
    expect(next.nextOffset).toBeNull();
    expect(
      (await db.readSentPeople(prisma, { userId: otherId, spaceId }, { offset: 0, limit: 5 }))
        .items,
    ).toEqual([]);
    // An agent reads the same rows by its role chat, the role-<id> address or one recipient.
    const byThread = await db.readSentPeople(prisma, actor, { threadId, offset: 0, limit: 5 });
    expect(byThread.counts).toEqual(page.counts);
    const byAddress = await db.readSentPeople(prisma, actor, {
      roleId: `role-${roleId}`,
      email: "BO@x.test",
      offset: 0,
      limit: 5,
    });
    expect(byAddress.items.map((person) => person.email)).toEqual(["bo@x.test"]);
    expect(byAddress.items[0]?.roleArchived).toBe(false);
    // An archived role still lists its people, marked so an agent can offer to restore it.
    await prisma.recruitingRole.update({ where: { id: roleId }, data: { archivedAt: new Date() } });
    const archived = await db.readSentPeople(prisma, actor, { roleId, offset: 0, limit: 5 });
    expect(archived.items.map((person) => person.roleArchived)).toEqual([true, true]);
    await prisma.recruitingRole.update({ where: { id: roleId }, data: { archivedAt: null } });

    // People emailed through the role's CRM-imported email sets come from the stored Contacts
    // record; someone the observation already lists is not repeated.
    await prisma.$executeRaw`
      INSERT INTO recruiting_contact_people (user_id, space_id, person_key, name, email, status,
        role_ids, last_contacted, last_replied)
      VALUES (${userId}, ${spaceId}, 'crm:1', 'Cy', 'Cy@X.test', 'contacted', ARRAY[${roleId}],
          '2026-12-01T10:00:00Z', '2026-12-02T10:00:00Z'),
        (${userId}, ${spaceId}, 'crm:2', 'Ann', 'ann@x.test', 'contacted', ARRAY[${roleId}],
          '2026-12-01T10:00:00Z', NULL),
        (${userId}, ${spaceId}, 'crm:3', 'Never', 'never@x.test', 'saved', ARRAY[${roleId}], NULL, NULL)`;
    const withContacts = await db.readSentPeople(prisma, actor, { offset: 0, limit: 10 });
    expect(withContacts.items.map((person) => [person.email, person.status])).toEqual([
      ["ann@x.test", "waiting"],
      ["bo@x.test", "replied"],
      ["cy@x.test", "replied"],
    ]);
    expect(withContacts.items[2]).toMatchObject({
      name: "Cy",
      roleId,
      roleTitle: "Quality manager",
      lastSentAt: "2026-12-01T10:00:00.000Z",
      lastReplyAt: "2026-12-02T10:00:00.000Z",
    });
    expect(withContacts.counts).toEqual({ emailed: 2, waiting: 1, replied: 2, interested: 1 });
    const contactByThread = await db.readSentPeople(prisma, actor, {
      threadId,
      email: "cy@x.test",
      offset: 0,
      limit: 5,
    });
    expect(contactByThread.items.map((person) => person.roleId)).toEqual([roleId]);
    // A test contact sits on every role; one this product emailed from another role is not listed
    // as emailed for this one.
    await prisma.$executeRaw`
      INSERT INTO recruiting_contact_people (user_id, space_id, person_key, name, email, status,
        role_ids, last_contacted)
      VALUES (${userId}, ${spaceId}, 'crm:5', 'Bo', 'bo@x.test', 'contacted',
        ARRAY['other-role'], '2026-12-11T09:00:00Z')`;
    expect(
      (await db.readSentPeople(prisma, actor, { roleId: "other-role", offset: 0, limit: 5 })).items,
    ).toEqual([]);

    // A CRM role no product role maps to is named by its CRM label.
    const crmRole = await prisma.recruitingCrmRole.create({
      data: {
        spaceId,
        userId,
        mcpServerId: serverId,
        organizationId: "org",
        crmRoleId: "crm-role",
        clientId: "client",
        clientLabel: "Client",
        roleLabel: "Brand designer",
        syncedAt: new Date(),
      },
    });
    await prisma.$executeRaw`
      INSERT INTO recruiting_contact_people (user_id, space_id, person_key, name, email, status,
        role_ids, last_contacted)
      VALUES (${userId}, ${spaceId}, 'crm:4', 'Di', 'di@x.test', 'contacted',
        ARRAY[${`crm:${crmRole.id}`}], '2026-11-01T10:00:00Z')`;
    const unmapped = await db.readSentPeople(prisma, actor, {
      email: "di@x.test",
      offset: 0,
      limit: 5,
    });
    expect(unmapped.items).toEqual([
      expect.objectContaining({ roleTitle: "Brand designer", roleArchived: false }),
    ]);
  });
});
