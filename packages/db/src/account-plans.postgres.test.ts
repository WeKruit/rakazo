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
      // No shortlist cap on the free plan (user decision 2026-12-16); 750 new people's email
      // lookups a month (2026-12-18).
      limits: { mailboxes: 3, contactedPeople: null, shortlist: null, emailLookups: 750 },
      used: { mailboxes: 0, contactedPeople: 0, shortlist: 0, emailLookups: 0 },
      purchasedMailboxes: 0,
    });
    const campaign = (key: string, link: string, state: Record<string, unknown>) =>
      prisma.recruitingRoleCampaign.create({
        data: {
          key,
          spaceId,
          userId,
          roleId,
          mcpServerId: serverId,
          link,
          campaignId: key,
          state: state as never,
        },
      });
    await campaign(db.roleCampaignKey(serverId, roleId), "own", {
      leads: { a: { leadId: "1", email: "A@x.test" }, b: { leadId: "2", email: "b@x.test" } },
      staged: { c: { email: "c@x.test" }, a2: { email: "a@x.test" } },
    });
    // Another tool's imported campaign is not this account's outreach.
    await campaign(db.roleHistoryKey(serverId, roleId), "history", {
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
      emailLookups: 0,
    });
    expect([
      ...(await db.alreadyContacted(prisma, userId, ["a@x.test", "D@x.test", "new@x.test"])),
    ]).toEqual(["a@x.test"]);
  });

  it("applies the plan the owner set, with its own limits", async () => {
    await prisma.accountPlanAssignment.create({
      data: { userId, planId: "pro", assignedByUserId: otherId },
    });
    expect((await db.accountPlan(prisma, userId))?.limits).toEqual({
      mailboxes: 10,
      contactedPeople: null,
      shortlist: null,
      emailLookups: 750,
    });
    await prisma.accountPlanAssignment.delete({ where: { userId } });
  });

  // Each person counts once, in the month a paid source first looked them up (2026-12-18).
  it("counts the new people a paid source looked up this month", async () => {
    const lookupServer = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        slug: "find",
        name: "Find",
        transport: "streamable_http",
        endpoint: "https://mcp.fullenrich.com/mcp",
      },
    });
    const threadId = (await prisma.thread.findFirstOrThrow({ where: { spaceId, userId } })).id;
    const botId = (await prisma.bot.findFirstOrThrow({ where: { spaceId, userId } })).id;
    const runId = `plan-run-${suffix}`;
    await prisma.run.create({
      data: { id: runId, spaceId, botId, threadId, userId, status: "completed", trigger: "user" },
    });
    const route = {
      connectorId: "mcp",
      resourceId: lookupServer.id,
      resourceRevision: 1,
      toolName: "native_find_emails",
    };
    const person = (handle: string, source: number | string, outcome: string) => ({
      linkedin_url: `https://www.linkedin.com/in/${handle}`,
      emails: [],
      lookups: [{ source, outcome }],
    });
    const lookup = (label: string, at: Date, people: object[]) =>
      prisma.externalEffect.create({
        data: {
          kind: "connector",
          spaceId,
          runId,
          status: "completed",
          idempotencyKey: `${suffix}-lookup-${label}`,
          createdAt: at,
          request: ["__rakazoCatalogTool", "direct", { route, args: {} }],
          result: { structuredContent: { people } } as never,
        },
      });
    const now = new Date();
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
    await lookup("old", lastMonth, [person("known", 1, "not_found")]);
    await lookup("new", now, [
      person("fresh", 1, "found"),
      person("pending", 1, "pending"),
      person("known", 2, "not_found"),
      person("saved", "saved", "found"),
      person("skipped", 3, "skipped"),
    ]);
    expect((await db.accountPlan(prisma, userId))?.used.emailLookups).toBe(2);
    await prisma.externalEffect.deleteMany({ where: { runId } });
    await prisma.run.delete({ where: { id: runId } });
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
      db.claimPoolMailbox(prisma, userId, null),
      db.claimPoolMailbox(prisma, otherId, null),
    ]);
    const emails = claims.map((claim) => claim?.email);
    expect(new Set(emails).size).toBe(2);
    const ours = await prisma.sendingMailboxAssignment.findMany({
      where: { email: { in: emails.filter((email): email is string => Boolean(email)) } },
      select: { email: true, userId: true, displayName: true, pooledAt: true },
    });
    expect(ours.map((row) => row.userId).sort()).toEqual([otherId, userId].sort());
    expect(ours.find((row) => row.userId === userId)?.displayName).toBe("Pat  Owner");
    expect(ours.every((row) => row.pooledAt)).toBe(true);
    // The claim records when the account took it; earlier mail in it is not the account's.
    const claimed = await prisma.sendingMailboxAssignment.findMany({
      where: { email: { in: pool } },
      select: { claimedAt: true },
    });
    expect(claimed.every((row) => row.claimedAt)).toBe(true);
    // An account at its limit takes none, even with mailboxes left in the pool.
    await prisma.sendingMailboxAssignment.create({
      data: {
        email: `p3-${suffix}`,
        userId: null,
        assignedByUserId: otherId,
        pooledAt: new Date(),
      },
    });
    expect(await db.claimPoolMailbox(prisma, userId, 1)).toBeNull();
    // A mailbox the mail service does not have leaves the account and the pool.
    const mine = ours.find((row) => row.userId === userId)!.email;
    expect(await db.releasePoolMailbox(prisma, otherId, mine)).toBe(false);
    expect(await db.releasePoolMailbox(prisma, userId, mine)).toBe(true);
    expect(
      await prisma.sendingMailboxAssignment.findUnique({
        where: { email: mine },
        select: { userId: true, pooledAt: true },
      }),
    ).toEqual({ userId: null, pooledAt: null });
  });

  it("gives any plan at most the free plan's addresses from the pool", async () => {
    const bigId = `plan-big-${suffix}`;
    await prisma.user.create({ data: { id: bigId, name: "Big", email: `${bigId}@x.test` } });
    await prisma.accountPlanAssignment.create({
      data: { userId: bigId, planId: "existing", assignedByUserId: otherId },
    });
    const free = (await prisma.accountPlan.findUniqueOrThrow({ where: { id: "free" } }))
      .mailboxLimit;
    await prisma.sendingMailboxAssignment.createMany({
      data: Array.from({ length: free + 2 }, (_, index) => ({
        email: `big${index}-${suffix}`,
        userId: null,
        assignedByUserId: otherId,
        pooledAt: new Date(),
      })),
    });
    const taken: string[] = [];
    for (let i = 0; i < free + 2; i++) {
      const claim = await db.claimPoolMailbox(prisma, bigId, 1000);
      if (claim) taken.push(claim.email);
    }
    expect(taken).toHaveLength(free);
    // A send short of room today takes more, one at a time, past the free plan's number.
    expect((await db.claimPoolMailboxForSend(prisma, bigId))?.email).toMatch(/^big\d+-/);
    expect(
      await prisma.sendingMailboxAssignment.count({ where: { userId: bigId } }),
    ).toBe(free + 1);
    await prisma.user.delete({ where: { id: bigId } });
  });

  it("with the pool empty, takes back the address of an account unused for 7 days", async () => {
    const idleId = `plan-idle-${suffix}`;
    const busyId = `plan-busy-${suffix}`;
    const newId = `plan-new-${suffix}`;
    for (const id of [idleId, busyId, newId])
      await prisma.user.create({ data: { id, name: id, email: `${id}@x.test` } });
    await prisma.session.create({
      data: { id: `s-${busyId}`, token: `t-${busyId}`, userId: busyId, expiresAt: new Date(Date.now() + 86_400_000) },
    });
    // Everything else in the pool is taken, so only an idle account's address can free one.
    await prisma.sendingMailboxAssignment.updateMany({
      where: { userId: null, pooledAt: { not: null } },
      data: { userId: otherId },
    });
    const old = new Date(Date.now() - 8 * 86_400_000);
    await prisma.sendingMailboxAssignment.createMany({
      data: [
        { email: `idle-${suffix}`, userId: idleId, assignedByUserId: otherId, pooledAt: old },
        { email: `busy-${suffix}`, userId: busyId, assignedByUserId: otherId, pooledAt: old },
      ],
    });
    await prisma.sendingMailboxAssignment.updateMany({
      where: { email: { in: [`idle-${suffix}`, `busy-${suffix}`] } },
      data: { claimedAt: old },
    });
    // The idle account had adopted it as its sender, with a setup receipt.
    const thread = await prisma.thread.findFirstOrThrow({ where: { spaceId, userId } });
    const run = await prisma.run.create({
      data: { spaceId, botId: thread.botId!, threadId: thread.id, userId, status: "completed", trigger: "user" },
    });
    const receipt = await prisma.externalEffect.create({
      data: { spaceId, runId: run.id, kind: "instantly_sender_account", status: "completed",
        idempotencyKey: `instantly-sender-mailbox:idle-${suffix}`, request: {} },
    });
    await prisma.recruitingSendingMailbox.create({
      data: { id: receipt.id, email: `idle-${suffix}`, spaceId, userId: idleId,
        displayName: "Idle", domain: "x.test", createdAt: old },
    });
    expect((await db.claimPoolMailbox(prisma, newId, null))?.email).toBe(`idle-${suffix}`);
    expect(await prisma.recruitingSendingMailbox.findUnique({ where: { email: `idle-${suffix}` } })).toBeNull();
    expect(
      await prisma.externalEffect.findUnique({ where: { idempotencyKey: `instantly-sender-mailbox:idle-${suffix}` } }),
    ).toBeNull();
    const busy = await prisma.sendingMailboxAssignment.findUnique({ where: { email: `busy-${suffix}` } });
    expect(busy?.userId).toBe(busyId);
    expect(await db.claimPoolMailbox(prisma, newId, null)).toBeNull();
  });

  it("returns a deleted account's pool mailbox to the pool", async () => {
    const goneId = `plan-gone-${suffix}`;
    const email = `p4-${suffix}`;
    await prisma.user.create({ data: { id: goneId, name: "Gone", email: `${goneId}@x.test` } });
    await prisma.sendingMailboxAssignment.createMany({
      data: [
        {
          email,
          userId: goneId,
          displayName: "Gone",
          assignedByUserId: otherId,
          pooledAt: new Date(),
        },
        { email: `own-${suffix}`, userId: goneId, assignedByUserId: otherId },
      ],
    });
    await prisma.user.delete({ where: { id: goneId } });
    const rows = await prisma.sendingMailboxAssignment.findMany({
      where: { email: { in: [email, `own-${suffix}`] } },
      select: { email: true, userId: true, displayName: true },
    });
    expect(rows).toEqual([{ email, userId: null, displayName: "" }]);
    expect(
      (
        await prisma.sendingMailboxAssignment.findUnique({
          where: { email },
          select: { claimedAt: true },
        })
      )?.claimedAt,
    ).toBeNull();
  });

  it("refuses a write past the plan's limit with the facts, and splits a batch at the limit", () => {
    const plan = {
      planId: "free",
      planName: "Free trial",
      limits: { mailboxes: 1, contactedPeople: 20, shortlist: 50, emailLookups: 750 },
      used: { mailboxes: 1, contactedPeople: 18, shortlist: 50, emailLookups: 0 },
      purchasedMailboxes: 0,
    };
    expect(() => db.requirePlanRoom(plan, "shortlist")).toThrow(
      "Not done: this account's Free trial plan allows 50 shortlisted people and 50 are used.",
    );
    expect(db.splitByPlanRoom(plan, "contactedPeople", [1, 2, 3, 4])).toEqual({
      kept: [1, 2],
      over: [3, 4],
    });
    // A person already counted, or repeated in the batch, takes no more room.
    expect(
      db.splitByPlanRoom(
        plan,
        "contactedPeople",
        ["a", "old", "a", "b", "c"],
        (v) => v,
        new Set(["old"]),
      ),
    ).toEqual({ kept: ["a", "old", "a", "b"], over: ["c"] });
    expect(db.splitByPlanRoom(null, "contactedPeople", [1, 2, 3])).toEqual({
      kept: [1, 2, 3],
      over: [],
    });
  });
});
