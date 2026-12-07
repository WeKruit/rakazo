import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb } from "./client.js";
import * as db from "./index.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("account plans (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `plan-user-${suffix}`;
  const otherId = `plan-other-${suffix}`;
  const spaceId = `plan-space-${suffix}`;
  const actor = { userId, spaceId };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let roleId: string;
  let serverId: string;

  beforeAll(async () => {
    const created = createDb(databaseUrl!);
    prisma = created.prisma;
    close = async () => {
      await prisma.$disconnect();
      await created.pool.end();
    };
    const organizationId = `plan-org-${suffix}`;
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
    const threadId = (await prisma.thread.create({ data: { spaceId, userId, botId } })).id;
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
    await prisma.sendingMailboxAssignment.deleteMany({ where: { email: { endsWith: suffix } } });
    await prisma.space.deleteMany({ where: { id: spaceId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
    await close();
  });

  it("puts an account without a plan on the free plan and counts its use from its records", async () => {
    expect(await db.accountPlan(prisma, userId)).toEqual({
      planId: "free",
      planName: "Free trial",
      limits: { mailboxes: 1, contactedPeople: 20, shortlist: 50 },
      used: { mailboxes: 0, contactedPeople: 0, shortlist: 0 },
    });
    const campaign = (key: string, state: Record<string, unknown>) =>
      prisma.recruitingRoleCampaign.create({
        data: {
          key,
          spaceId,
          userId,
          roleId,
          mcpServerId: serverId,
          link: "x",
          campaignId: key,
          state: state as never,
        },
      });
    await campaign(db.roleCampaignKey(serverId, roleId), {
      leads: { a: { leadId: "1", email: "A@x.test" }, b: { leadId: "2", email: "b@x.test" } },
      staged: { c: { email: "c@x.test" }, a2: { email: "a@x.test" } },
    });
    // Another tool's imported campaign is not this account's outreach.
    await campaign(db.roleHistoryKey(serverId, roleId), {
      leads: { d: { leadId: "3", email: "d@x.test" } },
    });
    for (const [candidateKey, shortlisted] of [
      ["p1", true],
      ["p2", true],
      ["p3", false],
    ] as const)
      await prisma.recruitingCandidate.create({ data: { roleId, candidateKey, shortlisted } });
    await prisma.sendingMailboxAssignment.create({
      data: { email: `held-${suffix}`, userId, assignedByUserId: userId },
    });
    expect((await db.accountPlan(prisma, userId))?.used).toEqual({
      mailboxes: 1,
      contactedPeople: 3,
      shortlist: 2,
    });
  });

  it("applies the plan the owner set, with its own limits", async () => {
    await prisma.accountPlanAssignment.create({
      data: { userId, planId: "pro", assignedByUserId: otherId },
    });
    expect((await db.accountPlan(prisma, userId))?.limits).toEqual({
      mailboxes: 10,
      contactedPeople: null,
      shortlist: null,
    });
    await prisma.accountPlanAssignment.delete({ where: { userId } });
  });

  it("hands each pool mailbox to one account only, under that account's name", async () => {
    const pool = [`p1-${suffix}`, `p2-${suffix}`];
    await prisma.sendingMailboxAssignment.createMany({
      data: pool.map((email, index) => ({
        email,
        userId: null,
        assignedByUserId: otherId,
        pooledAt: new Date(),
        createdAt: new Date(Date.now() + index),
      })),
    });
    // Other tests' pool rows may exist in a shared database; claim until ours are taken.
    const claims = await Promise.all([
      db.claimPoolMailbox(prisma, userId),
      db.claimPoolMailbox(prisma, otherId),
    ]);
    expect(new Set(claims).size).toBe(2);
    const ours = await prisma.sendingMailboxAssignment.findMany({
      where: { email: { in: claims.filter((email): email is string => Boolean(email)) } },
      select: { userId: true, displayName: true, pooledAt: true },
    });
    expect(ours.map((row) => row.userId).sort()).toEqual([otherId, userId].sort());
    expect(ours.find((row) => row.userId === userId)?.displayName).toBe("Pat  Owner");
    expect(ours.every((row) => row.pooledAt)).toBe(true);
  });

  it("refuses a write past the plan's limit with the facts, and splits a batch at the limit", () => {
    const plan = {
      planId: "free",
      planName: "Free trial",
      limits: { mailboxes: 1, contactedPeople: 20, shortlist: 50 },
      used: { mailboxes: 1, contactedPeople: 18, shortlist: 50 },
    };
    expect(() => db.requirePlanRoom(plan, "shortlist")).toThrow(
      "Not done: this account's Free trial plan allows 50 shortlisted people and 50 are used.",
    );
    expect(db.splitByPlanRoom(plan, "contactedPeople", [1, 2, 3, 4])).toEqual({
      kept: [1, 2],
      over: [3, 4],
    });
    expect(db.splitByPlanRoom(null, "contactedPeople", [1, 2, 3])).toEqual({
      kept: [1, 2, 3],
      over: [],
    });
  });
});
