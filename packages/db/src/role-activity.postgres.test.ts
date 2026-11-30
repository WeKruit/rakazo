import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb } from "./client.js";
import { createGroupRepos } from "./groups.js";
import { readRoleActivity } from "./role-activity.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

// R3b (E16, E17): "what is it doing" and "what happened while I was away" are counts read from a
// role's records, the same for the main chat and the role's own chat.
describePostgres("readRoleActivity (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `activity-user-${suffix}`;
  const organizationId = `activity-org-${suffix}`;
  const spaceId = `activity-space-${suffix}`;
  const actor = { spaceId, userId };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;
  let secondBotId: string;

  const openRole = async (title: string) => {
    const group = await prisma.chatGroup.create({
      data: {
        spaceId,
        userId,
        name: title,
        members: { create: [{ botId }, { botId: secondBotId }] },
      },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const role = await prisma.$transaction(async (tx) => {
      const created = await tx.recruitingRole.create({
        data: {
          spaceId,
          userId,
          sourceThreadId: thread.id,
          title,
          revision: 1,
          currentRevisionId: `rev-${title}-${suffix}`,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: created.currentRevisionId,
          roleId: created.id,
          revision: 1,
          sourceRefs: [],
          criteria: [],
          preferences: [],
          definitionQuestions: [],
        },
      });
      return created;
    });
    await prisma.thread.update({
      where: { id: thread.id },
      data: { activeRecruitingRoleId: role.id },
    });
    const task = await prisma.task.create({
      data: { spaceId, userId, botId, threadId: thread.id, prompt: "work", status: "completed" },
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: thread.id,
        taskId: task.id,
        status: "completed",
        trigger: "user",
      },
    });
    return { threadId: thread.id, roleId: role.id, runId: run.id };
  };

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({
      data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
    });
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Activity Org",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "General", isDefault: true },
    });
    botId = (await prisma.bot.create({ data: { spaceId, userId, name: "Kruit", color: "blue" } }))
      .id;
    secondBotId = (
      await prisma.bot.create({ data: { spaceId, userId, name: "Search", color: "green" } })
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("counts people shown, emails sent and replies received since a time, per role", async () => {
    const role = await openRole("Staff Engineer");
    const other = await openRole("Designer");
    const away = new Date(Date.now() - 60 * 60_000);
    const before = new Date(away.getTime() - 60_000);
    const effect = (kind: string, data: Record<string, unknown>) =>
      prisma.externalEffect.create({
        data: {
          spaceId,
          runId: role.runId,
          kind,
          idempotencyKey: `${kind}-${Math.random()}`,
          status: "completed",
          request: {},
          ...data,
        } as never,
      });
    // Round 1 before the recruiter left (2 people), round 2 after (2 more, one repeated).
    const roundEffects = await Promise.all([
      effect("recruiting_research", {}),
      effect("recruiting_research", {}),
    ]);
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: role.roleId,
        round: 1,
        candidateKeys: ["a", "b"],
        effectId: roundEffects[0]!.id,
        createdAt: before,
      },
    });
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: role.roleId,
        round: 2,
        candidateKeys: ["b", "c", "d"],
        effectId: roundEffects[1]!.id,
      },
    });
    // Sends after the recruiter left: one Gmail email, one campaign to two people; one before.
    await effect("mcp__gmail__send_message", { request: { to: ["noah@example.test"] } });
    await effect("instantly_activate_campaign", {
      result: { campaignId: "c1", recipients: ["a@example.test", "b@example.test"] },
    });
    const old = await effect("mcp__gmail__send_message", { request: { to: ["old@example.test"] } });
    await prisma.$executeRaw`UPDATE external_effects SET "updatedAt" = ${before} WHERE id = ${old.id}`;
    // A failed send is not an email sent.
    await effect("mcp__gmail__send_message", {
      status: "failed",
      request: { to: ["x@example.test"] },
    });
    // Two check-ins name three replies, one of them twice.
    const session = await prisma.conversationSession.create({
      data: { id: `session-${suffix}`, spaceId, userId, threadId: role.threadId, botId },
    });
    for (const [seq, ids] of [
      [1, ["r1", "r2"]],
      [2, ["r2", "r3"]],
    ] as const)
      await prisma.sessionInput.create({
        data: {
          sessionId: session.id,
          seq,
          kind: "followUp",
          trigger: "recruiting_checkin",
          payload: { internal: true, checkinReplyIds: [...ids] },
        },
      });

    const all = await readRoleActivity(prisma, actor, { since: away });
    expect(all.map((row) => row.title).sort()).toEqual(["Designer", "Staff Engineer"]);
    const engineer = all.find((row) => row.roleId === role.roleId)!;
    expect(engineer).toMatchObject({
      threadId: role.threadId,
      shown: 4,
      search: null,
      waitingOnRecruiter: false,
      since: { at: away.toISOString(), shown: 2, emailsSent: 3, repliesReceived: 3 },
    });
    expect(all.find((row) => row.roleId === other.roleId)?.since).toMatchObject({
      shown: 0,
      emailsSent: 0,
      repliesReceived: 0,
    });

    // In a role's own conversation only that role is read; with no time, no since.
    const own = await readRoleActivity(prisma, actor, { threadId: other.threadId });
    expect(own.map((row) => row.roleId)).toEqual([other.roleId]);
    expect(own[0]!.since).toBeUndefined();

    // Another account reads nothing of these roles.
    expect(await readRoleActivity(prisma, { spaceId, userId: "someone-else" }, {})).toEqual([]);
  });

  it("leaves out people marked not a fit, and the sidebar's role row reads the same count", async () => {
    const role = await openRole("Data Lead");
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: role.runId,
        kind: "recruiting_research",
        idempotencyKey: `research-${Math.random()}`,
        status: "completed",
        request: {},
      },
    });
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: role.roleId,
        round: 1,
        candidateKeys: ["a", "b", "c", "d"],
        effectId: effect.id,
      },
    });
    const source = (operation: string) => ({
      operation,
      source: {
        messageId: "m1",
        threadId: role.threadId,
        seq: 1,
        createdAt: new Date().toISOString(),
        quote: "q",
        actor: { userId, spaceId },
      },
    });
    // b: the recruiter said not a fit; c: the recruiter passed; a: said not a fit but is now
    // held, so a stays shown; d: a good example.
    await prisma.recruitingCandidate.createMany({
      data: [
        {
          roleId: role.roleId,
          candidateKey: "a",
          verdict: { fit: "not_fit" },
          consideration: source("hold"),
        },
        { roleId: role.roleId, candidateKey: "b", verdict: { fit: "not_fit" } },
        {
          roleId: role.roleId,
          candidateKey: "c",
          consideration: source("pass"),
        },
        {
          roleId: role.roleId,
          candidateKey: "d",
          verdict: { fit: "good_example" },
        },
      ],
    });

    const [activity] = await readRoleActivity(prisma, actor, {
      threadId: role.threadId,
    });
    expect(activity).toMatchObject({
      roleId: role.roleId,
      shown: 2,
      search: null,
    });

    const groups = await createGroupRepos(prisma).listGroups({
      spaceId,
      userId,
      email: `${userId}@rakazo.test`,
      isDeploymentOwner: false,
    } as never);
    expect(groups.find((group) => group.threadId === role.threadId)).toMatchObject({
      shown: 2,
      searching: false,
    });
  });
});
