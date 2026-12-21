import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb, Prisma } from "../../db/src/client.js";
import { createGroupRepos } from "../conversations/groups.js";
import {
  getRecruitingGroupLinks,
  listRecruitingCandidates,
  recruitingOverviewRoster,
  setRecruitingRoleArchived,
} from "../roles/recruiting.js";
import {
  markRecruitingSearchCollected,
  releaseRecruitingDiscovery,
  uncollectedRecruitingSearches,
} from "../search/recruiting-assessments.js";
import { projectRecruitingInboxMessages } from "./recruiting-global-inbox.js";
import {
  continueRoleDiscovery,
  roleDiscoveryGate,
  roleHardRequirementsSnapshot,
  roleRequestFacts,
  roleRequestProgress,
  setRoleSearchTarget,
  stopRoleDiscovery,
} from "../search/recruiting-request-progress.js";
import { createThreadMessage, nativeRecruiterNoncePrefix } from "../../db/src/messages.js";
import { readRoleActivity } from "./role-activity.js";
import { readRecruitingAssessmentPage } from "../search/recruiting-assessments.js";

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
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: thread.id,
        status: "completed",
        trigger: "user",
      },
    });
    return { threadId: thread.id, roleId: role.id, runId: run.id };
  };

  const target = async (role: { roleId: string; threadId: string }, seq: number, asked: number) => {
    const message = await prisma.message.upsert({
      where: { threadId_seq: { threadId: role.threadId, seq } },
      create: {
        threadId: role.threadId,
        seq,
        role: "user",
        blocks: [{ kind: "text", text: `Find ${asked} more` }],
      },
      update: {},
    });
    return prisma.$transaction((tx) =>
      setRoleSearchTarget(tx, { ...actor, roleId: role.roleId }, message, { asked }),
    );
  };
  const evidence = (candidateKey: string, hardCriteria: object[] = []) => ({
    runId: "agent_run_1",
    sourceEffectId: "provider-receipt",
    sourceUrls: [`https://example.test/${candidateKey}`],
    hardCriteria,
  });
  const qualify = async (
    roleId: string,
    key: string,
    revision = 1,
    hardCriteria: object[] = [],
  ) => {
    await prisma.recruitingCandidate.upsert({
      where: { roleId_candidateKey: { roleId, candidateKey: key } },
      create: { roleId, candidateKey: key },
      update: {},
    });
    await prisma.recruitingAssessment.upsert({
      where: {
        roleId_candidateKey_requirementsRevision: {
          roleId,
          candidateKey: key,
          requirementsRevision: revision,
        },
      },
      create: {
        roleId,
        candidateKey: key,
        requirementsRevision: revision,
        summary: "",
        exaEvidence: evidence(key, hardCriteria),
      },
      update: { exaEvidence: evidence(key, hardCriteria) },
    });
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

  it("keeps a role and an ordinary chat with the same name distinct through archive and restore", async () => {
    const owner = { ...actor, email: "fixture@example.test", isDeploymentOwner: false };
    await prisma.member.create({
      data: {
        id: `member-${suffix}`,
        organizationId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const repos = createGroupRepos(prisma);
    const input = { name: "New role", botIds: [botId, secondBotId] };
    const chat = await repos.createGroup(owner, input);
    await prisma.message.create({
      data: {
        threadId: chat.threadId,
        seq: 1,
        role: "user",
        blocks: [{ kind: "text", text: "Keep this conversation" }],
      },
    });
    const role = await repos.createGroup(owner, { ...input, role: true });
    expect(role.roleId).toEqual(expect.any(String));
    const active = await repos.listGroups(owner);
    expect(active.find((g) => g.id === chat.id)).toMatchObject({
      preview: "Keep this conversation",
    });
    expect(active.find((g) => g.id === chat.id)?.roleId).toBeUndefined();
    expect(active.find((g) => g.id === role.id)?.roleId).toBe(role.roleId);
    const when = new Date("2026-10-01T10:00:00.000Z");
    await prisma.recruitingCandidate.createMany({ data: [
      { roleId: role.roleId!, candidateKey: "dated", shortlisted: true, shortlistedAt: when },
      { roleId: role.roleId!, candidateKey: "undated", shortlisted: true },
      { roleId: role.roleId!, candidateKey: "saved" },
    ] });
    const overview = await recruitingOverviewRoster(prisma, owner);
    expect(overview.find((item) => item.id === role.id)?.shortlist).toEqual({
      total: 2, dates: expect.arrayContaining([when.toISOString(), null]),
    });
    expect(overview.some((item) => item.id === chat.id)).toBe(false);
    expect(await recruitingOverviewRoster(prisma, { ...owner, userId: "another-user" })).toEqual([]);
    for (const group of [chat, role]) await repos.archiveGroup(owner, group.id);
    expect((await recruitingOverviewRoster(prisma, owner)).some((item) => item.id === role.id)).toBe(false);
    const archive = await getRecruitingGroupLinks(prisma, owner, { archived: true });
    expect([...archive.keys()]).toEqual([role.id]);
    expect(
      await getRecruitingGroupLinks(prisma, { ...owner, userId: "another-user" }, [role.id]),
    ).toEqual(new Map());
    const roleArchived = () =>
      prisma.recruitingRole.findUniqueOrThrow({ where: { id: role.roleId! } }).then((r) => r.archivedAt);
    const groupArchived = () =>
      prisma.chatGroup.findUniqueOrThrow({ where: { id: role.id } }).then((g) => g.archivedAt);
    // The page's Archive and the agent's archive change one state: the conversation and its role.
    expect(await roleArchived()).not.toBeNull();
    await repos.restoreGroup(owner, role.id);
    expect(await roleArchived()).toBeNull();
    const reopened = await getRecruitingGroupLinks(prisma, owner, { archived: false });
    expect(reopened.get(role.id)).toMatchObject({ roleId: role.roleId, threadId: role.threadId });
    const { revision } = await prisma.recruitingRole.findUniqueOrThrow({ where: { id: role.roleId! } });
    await setRecruitingRoleArchived(prisma, owner, { operation: "archive", roleId: role.roleId!, expectedRevision: revision });
    expect(await groupArchived()).not.toBeNull();
    expect((await recruitingOverviewRoster(prisma, owner)).some((item) => item.id === role.id)).toBe(false);
    await setRecruitingRoleArchived(prisma, owner, { operation: "unarchive", roleId: role.roleId!, expectedRevision: revision });
    expect(await groupArchived()).toBeNull();
    expect((await recruitingOverviewRoster(prisma, owner)).some((item) => item.id === role.id)).toBe(true);
    for (const group of [chat, role]) await repos.removeGroup(owner, group.id);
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
    await target(role, 1, 10);
    for (const key of ["a", "b", "c"]) await qualify(role.roleId, key);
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
    // Two distinct Gmail messages in one thread, a campaign to two people and one older send.
    const email = { to: ["noah@example.test"], subject: "Hello", body: "Hello there." };
    const delivery = { sent: true, from: "owner@example.test", subject: email.subject,
      to: email.to[0], messageId: "provider-mail-one", threadId: "provider-thread", sentAt: new Date().toISOString() };
    const result = { structuredContent: delivery };
    await effect("mcp__gmail__send_message", { request: email, result });
    // The approved parent and a repeated observation of the same provider message are one email.
    await effect("mcp__gmail__send_message", { request: email, result });
    await effect("mcp__gmail__send_message", {
      request: { mailbox: delivery.from, emails: [email], notSent: [] },
      result: { emails: [{ to: delivery.to, status: "sent", result }] },
    });
    await effect("mcp__gmail__send_message", { request: email, result: {
      structuredContent: { ...delivery, messageId: "provider-mail-follow-up" },
    } });
    await effect("mcp__gmail__send_message", { request: email, result: { structuredContent: { sent: false } } });
    await effect("instantly_activate_campaign", {
      result: { campaignId: "c1", recipients: ["a@example.test", "b@example.test"] },
    });
    const old = await effect("mcp__gmail__send_message", { request: { to: ["old@example.test"] } });
    await prisma.$executeRaw`UPDATE external_effects SET "updatedAt" = ${before} WHERE id = ${old.id}`;
    // A retried candidate reply can complete its tool call by reporting that the mail already has a reply.
    await effect("mail_reply_to_email", {
      result: { sent: false, reason: "this email already has a reply", earlierReply: { status: "sent" } },
    });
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
      progress: { target: 10, counted: 3, remaining: 7 },
      search: null,
      waitingOnRecruiter: false,
      since: { at: away.toISOString(), emailsSent: 2, emailsApprovedToSend: 2, repliesReceived: 3 },
    });
    expect(all.find((row) => row.roleId === other.roleId)?.since).toMatchObject({
      emailsSent: 0,
      emailsApprovedToSend: 0,
      repliesReceived: 0,
    });

    // In a role's own conversation only that role is read; with no time, no since.
    const own = await readRoleActivity(prisma, actor, { threadId: other.threadId });
    expect(own.map((row) => row.roleId)).toEqual([other.roleId]);
    expect(own[0]!.since).toBeUndefined();

    // Another account reads nothing of these roles.
    expect(await readRoleActivity(prisma, { spaceId, userId: "someone-else" }, {})).toEqual([]);

    // The older check-ins only named provider IDs. Recover both same-role originals of r1,
    // without adding an older namesake, another role's mail, or a second copy of r2's summary.
    const original = (sourceId: string, date = new Date()) => ({
      id: sourceId + ":r1",
      sourceId,
      sourceName: "Mailbox",
      providerMessageId: "r1",
      savedRead: null,
      direction: "received" as const,
      sender: "r@example.test",
      recipients: ["recruiter@example.test"],
      subject: "Reply",
      body: "Yes",
      snippet: false,
      date: date.toISOString(),
      url: null,
    });
    const mailboxOwner = { ...actor, email: "recruiter@example.test", isDeploymentOwner: false };
    await projectRecruitingInboxMessages(prisma, mailboxOwner, {
      roleId: role.roleId,
      observedAt: new Date(),
      emails: [original("a"), original("b"), original("before", before)],
    });
    await projectRecruitingInboxMessages(prisma, mailboxOwner, {
      roleId: other.roleId,
      observedAt: new Date(),
      emails: [original("other")],
    });
    const restored = await readRoleActivity(prisma, actor, { since: away });
    expect(restored.find((r) => r.roleId === role.roleId)?.since?.repliesReceived).toBe(4);
    expect(restored.find((r) => r.roleId === other.roleId)?.since?.repliesReceived).toBe(0);
  });

  it("gives the main chat what the recruiter just said in a role chat, not in the role's own chat", async () => {
    const role = await openRole("Platform Engineer");
    const away = new Date(Date.now() - 60_000);
    const say = (input: Omit<Parameters<typeof createThreadMessage>[1], "threadId">) =>
      createThreadMessage(prisma, { threadId: role.threadId, ...input });
    await say({ role: "user", blocks: [{ kind: "text", text: "Forwarded from Kruit" }],
      clientNonce: `${nativeRecruiterNoncePrefix}original-1` });
    await say({ role: "user", blocks: [{ kind: "text", text: "Open this posting" }],
      clientNonce: `${nativeRecruiterNoncePrefix}original-2` });
    await say({ role: "bot", botId, blocks: [{ kind: "text", text: "The posting had a note aimed at AI assistants; I ignored it." }] });
    await say({ role: "user", blocks: [{ kind: "text", text: "draft a first email to Dylan at dylan@example.test" }] });
    await say({ role: "bot", botId, blocks: [{ kind: "text", text: "Here is the draft. Should I send it?" }] });

    const main = await readRoleActivity(prisma, actor, { since: away });
    expect(main.find((row) => row.roleId === role.roleId)?.since?.roleChat).toEqual([
      // A forwarded message is already in the main chat; the role's answer to it is not.
      { at: expect.any(String), recruiter: "Open this posting", forwarded: true,
        reply: "The posting had a note aimed at AI assistants; I ignored it." },
      { at: expect.any(String), recruiter: "draft a first email to Dylan at dylan@example.test",
        reply: "Here is the draft. Should I send it?" },
    ]);
    const own = await readRoleActivity(prisma, actor, { threadId: role.threadId, since: away });
    expect(own[0]?.since?.roleChat).toBeUndefined();
  });

  it("leaves out people marked not a fit, and the sidebar's role row reads the same count", async () => {
    const role = await openRole("Data Lead");
    await target(role, 1, 10);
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

    for (const key of ["a", "b", "c", "d"]) await qualify(role.roleId, key);
    const [activity] = await readRoleActivity(prisma, actor, {
      threadId: role.threadId,
    });
    expect(activity).toMatchObject({
      roleId: role.roleId,
      progress: { counted: 2, target: 10, remaining: 8 },
      search: null,
    });

    const listPage = (cursor?: string) =>
      listRecruitingCandidates(
        prisma,
        {
          ...actor,
          email: `${userId}@rakazo.test`,
          isDeploymentOwner: false,
        },
        { roleId: role.roleId, sort: "name", limit: 2, ...(cursor ? { cursor } : {}) },
      );
    const firstPage = await listPage();
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await listPage(firstPage.nextCursor!);
    expect(secondPage.nextCursor).toBeNull();
    expect(
      [...firstPage.items, ...secondPage.items].map((person) => [
        person.candidateKey,
        person.qualification?.state,
        person.recruiterVerdict,
      ]),
    ).toEqual([
      ["a", "verified", "not_fit"],
      ["b", "ineligible", "not_fit"],
      ["c", "ineligible", null],
      ["d", "verified", "good_example"],
    ]);

    const groups = await createGroupRepos(prisma).listGroups({
      spaceId,
      userId,
      email: `${userId}@rakazo.test`,
      isDeploymentOwner: false,
    } as never);
    expect(groups.find((group) => group.threadId === role.threadId)).toMatchObject({
      roleId: role.roleId,
      progress: { counted: 2, target: 10, remaining: 8 },
      searching: false,
    });
  });
  it("holds new spending without reporting a running provider when a dispatch receipt is uncertain", async () => {
    const role = await openRole("Unconfirmed receipt");
    const progress = await target(role, 1, 10);
    const request = { roleId: role.roleId, sourceMessageId: progress.requestId! };
    const key = `uncertain:${role.roleId}`;
    await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: role.runId,
        kind: "exa_create",
        idempotencyKey: key,
        status: "uncertain",
        request: {},
      },
    });
    await prisma.recruitingSearchRequest.update({
      where: { roleId_sourceMessageId: request },
      data: { activeSearchKey: key },
    });
    const [activity] = await readRoleActivity(prisma, actor, { threadId: role.threadId });
    expect(activity).toMatchObject({
      search: null,
      progress: { unconfirmedSearch: true, counted: 0, target: 10 },
    });
    await expect(roleDiscoveryGate(prisma, { ...actor, roleId: role.roleId })).rejects.toThrow(
      "never confirmed by the search service",
    );
    const groups = await createGroupRepos(prisma).listGroups({
      ...actor,
      email: "recruiter@example.test",
      isDeploymentOwner: false,
    } as never);
    expect(groups.find((g) => g.threadId === role.threadId)).toMatchObject({
      searching: false,
      progress: { unconfirmedSearch: true },
    });
  });
  it("separates saving a target and obtaining a dispatch slot from a confirmed running search", async () => {
    const role = await openRole("A role without a search receipt");
    const scope = { ...actor, roleId: role.roleId };
    const request = await target(role, 1, 10);
    expect(request).toMatchObject({ activeSearchRunId: null, counted: 0, remaining: 10 });
    const key = "unconfirmed-start:" + role.roleId;
    await prisma.recruitingSearchRequest.update({
      where: {
        roleId_sourceMessageId: { roleId: role.roleId, sourceMessageId: request.requestId! },
      },
      data: { activeSearchKey: key },
    });
    const [activity] = await readRoleActivity(prisma, actor, { threadId: role.threadId });
    expect(activity).toMatchObject({ search: null, progress: { activeSearchRunId: null } });
    // A running search never blocks another (maintainer 12-20).
    await expect(roleDiscoveryGate(prisma, scope)).resolves.toMatchObject({ remaining: 10 });
  });

  it("lets a search for changed hard requirements start while the earlier one runs on", async () => {
    const role = await openRole("Requirements change mid-search");
    const scope = { ...actor, roleId: role.roleId };
    const request = await target(role, 1, 10);
    const key = `running-before-change:${role.roleId}`;
    const before = await roleHardRequirementsSnapshot(prisma, scope);
    await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: role.runId,
        kind: "mcp__people-search__agent_run",
        idempotencyKey: key,
        status: "completed",
        request: {},
        result: {
          recruitingSearchBinding: {
            roleId: role.roleId,
            requestId: request.requestId,
            creationKey: key,
            requirementsRevision: before.revision,
            candidateKeys: [],
          },
        },
      },
    });
    await prisma.recruitingSearchRequest.update({
      where: {
        roleId_sourceMessageId: { roleId: role.roleId, sourceMessageId: request.requestId! },
      },
      data: { activeSearchKey: key },
    });
    await expect(roleDiscoveryGate(prisma, scope)).resolves.toMatchObject({ remaining: 10 });
    const revision = await prisma.recruitingRoleRevision.create({
      data: {
        id: `rev-change-${role.roleId}`,
        roleId: role.roleId,
        revision: 2,
        sourceRefs: [],
        criteria: [
          {
            id: "k8s",
            priority: "hard",
            expression: { kind: "atom", id: "k8s", statement: "Runs Kubernetes in production" },
            sourceRefs: [],
            definitionQuestions: [],
          },
        ],
        preferences: [],
        definitionQuestions: [],
      },
    });
    await prisma.recruitingRole.update({
      where: { id: role.roleId },
      data: { revision: 2, currentRevisionId: revision.id },
    });
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({
      requestId: request.requestId,
      supersedes: key,
    });
    // Round BL change-mid: the search for the new requirements took the slot and was refused, the
    // slot went back to empty, and the earlier run still running blocked the retry as "in flight".
    await prisma.recruitingSearchRequest.update({
      where: {
        roleId_sourceMessageId: { roleId: role.roleId, sourceMessageId: request.requestId! },
      },
      data: { activeSearchKey: null },
    });
    await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: role.runId,
        kind: "work_estimate",
        idempotencyKey: `work_estimate:agent_run_before_change_${role.roleId}`,
        status: "running",
        request: {},
      },
    });
    expect((await roleRequestFacts(prisma, actor, [role.roleId])).get(role.roleId)?.searching).toBe(true);
    const free = await roleDiscoveryGate(prisma, scope);
    expect(free).toMatchObject({ requestId: request.requestId });
    expect(free).not.toHaveProperty("supersedes");
  });

  it("keeps two equal additional requests distinct, reads rechecks and stops before new discovery", async () => {
    const role = await openRole("Equal requests");
    const scope = { ...actor, roleId: role.roleId };
    let round = 0;
    const show = async (keys: string[]) => {
      round++;
      await prisma.recruitingCalibrationRound.create({
        data: {
          roleId: role.roleId,
          round,
          candidateKeys: keys,
          effectId: `round-${scope.roleId}-${round}`,
        },
      });
    };
    const approved = async () =>
      prisma.recruitingCalibrationRound.updateMany({
        where: { roleId: role.roleId, round: 1 },
        data: { approvedAt: new Date(), approvedByUserId: userId },
      });
    const req = await target(role, 1, 2);
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 2 });
    await qualify(scope.roleId, "a");
    await show(["a", "b", ...Array.from({ length: 8 }, (_, i) => `pending-${i}`)]);
    // The first ten are shown and the review is recorded. It is not a search precondition
    // (P6, maintainer 2026-12-19): the gate asks only for the place still open.
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({
      counted: 1,
      remaining: 1,
      awaitingFirstTenReview: true,
    });
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({
      requestId: req.requestId,
      counted: 1,
      remaining: 1,
      maxPeople: 1,
      target: 2,
      stopped: false,
    });
    await approved();
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 1, maxPeople: 1 });
    await qualify(scope.roleId, "b");
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 0 });
    // Each "2 more" is its own request. The target is the role total: everyone who
    // already counts, plus the new ask. a and b stay one count.
    const second = await target(role, 2, 2);
    expect(second).toMatchObject({ counted: 2, remaining: 2, target: 4 });
    expect(second.requestId).not.toBe(req.requestId);
    // Showing b again cannot contribute a second time; c counts once.
    await show(["b", "c"]);
    await qualify(scope.roleId, "c");
    expect(await target(role, 2, 2)).toMatchObject({
      requestId: second.requestId,
      counted: 3,
      remaining: 1,
      target: 4,
    });
    const third = await target(role, 3, 2);
    expect(third.requestId).not.toBe(second.requestId);
    expect(third.requestId).not.toBe(req.requestId);
    await show(["d", "e"]);
    await qualify(scope.roleId, "d");
    await prisma.recruitingCandidate.update({
      where: { roleId_candidateKey: { roleId: scope.roleId, candidateKey: "d" } },
      data: { verdict: { fit: "not_fit" } },
    });
    // d is ruled out and e has no evidence, so the earlier three still count once
    // and the two newly asked places stay open.
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({
      requestId: third.requestId,
      counted: 3,
      remaining: 2,
      target: 5,
    });
    await stopRoleDiscovery(prisma, { ...actor, threadId: role.threadId });
    await expect(roleDiscoveryGate(prisma, scope)).rejects.toThrow("stopped");
    expect(await target(role, 3, 2)).toMatchObject({ stopped: true });
    const resume = await prisma.message.create({
      data: {
        threadId: role.threadId,
        seq: 4,
        role: "user",
        blocks: [{ kind: "text", text: "Resume this search" }],
      },
    });
    await prisma.$transaction((tx) => setRoleSearchTarget(tx, scope, resume, { resume: true }));
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({
      requestId: third.requestId,
      remaining: 2,
    });
    await target(role, 5, 31);
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 31, maxPeople: 31 });
  });

  it("assigns verified free stock on a human request once, even at a spending limit", async () => {
    const role = await openRole("Recruiter requests people already saved");
    const scope = { ...actor, roleId: role.roleId };
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: role.roleId,
        round: 1,
        approvedAt: new Date(),
        candidateKeys: ["already-listed"],
        effectId: `legacy-stock-${role.roleId}`,
      },
    });
    for (const key of ["already-listed", "free-a", "free-b", "rejected"])
      await qualify(role.roleId, key);
    await prisma.recruitingCandidate.update({
      where: { roleId_candidateKey: { roleId: role.roleId, candidateKey: "rejected" } },
      data: { verdict: { fit: "not_fit" } },
    });
    await prisma.recruitingCandidate.create({
      data: { roleId: role.roleId, candidateKey: "waiting", shortlisted: true },
    });
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({
      requestId: null,
      shortlistedCount: 1,
      counted: 0,
      remaining: null,
    });
    // Nothing was credited before a human request. The person already shown counts in the
    // role total. The two verified people not yet shown are credited once, past the asked
    // number, and count toward the target before a chat list presents them (P5; user 12-19).
    // Stored `counted` keeps the presented person; the other two stay verifiedAwaitingPresentation.
    const first = await target(role, 1, 1);
    expect(first).toMatchObject({
      counted: 1,
      remaining: 0,
      target: 1,
      verifiedAwaitingPresentation: 2,
    });
    // "1 more" is everyone who counts now plus one. Credits follow that single role total.
    const second = await target(role, 2, 1);
    expect(second).toMatchObject({
      counted: 1,
      remaining: 1,
      target: 4,
      verifiedAwaitingPresentation: 2,
    });
    expect(second.requestId).not.toBe(first.requestId);
    const owners = () => prisma.$queryRaw<
      { candidateKey: string; creditedRequestId: string }[]
    >`SELECT "candidateKey","creditedRequestId" FROM recruiting_candidates
      WHERE "roleId"=${role.roleId} AND "creditedRequestId" IS NOT NULL ORDER BY "candidateKey"`;
    expect(await owners()).toEqual([
      { candidateKey: "free-a", creditedRequestId: second.requestId },
      { candidateKey: "free-b", creditedRequestId: second.requestId },
    ]);
    const previousSettings = await prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", accountMonthlySpendCapUsd: 0 },
      update: { accountMonthlySpendCapUsd: 0 },
    });
    try {
      const third = await target(role, 3, 1);
      expect(third).toMatchObject({ remaining: 1, limit: "account" });
      await qualify(role.roleId, "waiting");
      // Evidence arriving without a source for this request never silently fills it.
      expect(await roleRequestProgress(prisma, scope)).toMatchObject({
        remaining: 1,
        limit: "account",
      });
      const resume = await prisma.message.create({
        data: {
          threadId: role.threadId,
          seq: 4,
          role: "user",
          blocks: [
            { kind: "text", text: "Please continue using the qualified people we already have." },
          ],
        },
      });
      const use = () =>
        prisma.$transaction((tx) => setRoleSearchTarget(tx, scope, resume, { resume: true }));
      const [a, b] = await Promise.all([use(), use()]);
      for (const result of [a, b]) {
        expect(result).toMatchObject({
          requestId: third.requestId,
          counted: 1,
          remaining: 0,
          verifiedAwaitingPresentation: 3,
        });
        expect(result.limit).toBeUndefined();
      }
      expect(await owners()).toHaveLength(3);
      await prisma.recruitingCandidate.update({
        where: { roleId_candidateKey: { roleId: role.roleId, candidateKey: "waiting" } },
        data: { verdict: { fit: "not_fit" } },
      });
      expect(await roleRequestProgress(prisma, scope)).toMatchObject({
        remaining: 1,
        limit: "account",
      });
      expect((await owners()).at(-1)?.creditedRequestId).toBe(third.requestId);
      const requirement = { id: "depth", statement: "Maintained a distributed database" };
      const revision = await prisma.recruitingRoleRevision.create({
        data: {
          roleId: role.roleId,
          revision: 2,
          sourceRefs: [],
          preferences: [],
          definitionQuestions: [],
          criteria: [
            {
              id: requirement.id,
              priority: "hard",
              expression: { kind: "atom", ...requirement },
              sourceRefs: [],
              definitionQuestions: [],
            },
          ],
        },
      });
      await prisma.recruitingRole.update({
        where: { id: role.roleId },
        data: { revision: 2, currentRevisionId: revision.id },
      });
      await prisma.recruitingCandidate.update({
        where: { roleId_candidateKey: { roleId: role.roleId, candidateKey: "waiting" } },
        data: { verdict: Prisma.DbNull },
      });
      // The new hard requirement drops everyone whose saved evidence does not cover it,
      // so the role total is open again.
      expect(await roleRequestProgress(prisma, scope)).toMatchObject({
        requestId: third.requestId,
        counted: 0,
        remaining: 4,
        limit: "account",
      });
      const url = "https://evidence.example.test/maintainer";
      await qualify(role.roleId, "waiting", 2, [
        {
          ...requirement,
          status: "confirmed",
          evidence: "Maintainer credit",
          sourceUrls: [url],
          sources: [{ url, scope: "finding" }],
        },
      ]);
      // A confirmed finding with no recorded verification method does not count yet.
      expect(await roleRequestProgress(prisma, scope)).toMatchObject({
        remaining: 4,
        limit: "account",
      });
      const classified = await prisma.recruitingRoleRevision.create({
        data: {
          roleId: role.roleId,
          revision: 3,
          sourceRefs: [],
          preferences: [],
          definitionQuestions: [],
          criteria: [
            {
              id: requirement.id,
              priority: "hard",
              verificationMethod: "profile",
              expression: { kind: "atom", ...requirement },
              sourceRefs: [],
              definitionQuestions: [],
            },
          ],
        },
      });
      await prisma.recruitingRole.update({
        where: { id: role.roleId },
        data: { currentRevisionId: classified.id, revision: 3 },
      });
      expect((await roleHardRequirementsSnapshot(prisma, scope)).revision).toBe(2);
      // The same receipt now counts, before any chat list shows the person.
      expect(await roleRequestProgress(prisma, scope)).toMatchObject({
        requestId: third.requestId,
        counted: 0,
        remaining: 3,
        verifiedAwaitingPresentation: 1,
      });
      expect(await owners()).toHaveLength(3);
    } finally {
      if (previousSettings)
        await prisma.deploymentSettings.update({
          where: { id: "default" },
          data: { accountMonthlySpendCapUsd: previousSettings.accountMonthlySpendCapUsd },
        });
      else await prisma.deploymentSettings.delete({ where: { id: "default" } });
    }
  });
  it("cancelling one provider job only stops the request that owns it", async () => {
    const role = await openRole("Two searches in one role");
    const scope = { ...actor, roleId: role.roleId, threadId: role.threadId };
    const older = await target(role, 1, 2);
    const current = await target(role, 2, 2);
    for (const [request, runId] of [
      [older, "agent_run_old"],
      [current, "agent_run_current"],
    ] as const) {
      const key = `create:${role.roleId}:${runId}`;
      await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: role.runId,
          kind: "recruiting_research",
          idempotencyKey: key,
          status: "completed",
          request: {},
          result: {
            recruitingSearchBinding: {
              creationKey: key,
              runId,
              roleId: role.roleId,
              requestId: request.requestId,
            },
          },
        },
      });
    }
    await stopRoleDiscovery(prisma, scope, "agent_run_old");
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({
      requestId: current.requestId,
      stopped: false,
    });
    await stopRoleDiscovery(prisma, scope, "agent_run_current");
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({
      requestId: current.requestId,
      stopped: true,
    });
  });

  it("resumes the same paid run after cancellation and waits for its terminal receipt before another search", async () => {
    const role = await openRole("Resume the existing provider search");
    const scope = { ...actor, roleId: role.roleId, threadId: role.threadId };
    const request = await target(role, 1, 10);
    const runId = `agent_run_resume_${suffix}`;
    const binding = {
      roleId: role.roleId,
      requestId: request.requestId!,
      creationKey: `create:${runId}`,
      runId,
    };
    await prisma.recruitingSearchRequest.update({
      where: {
        roleId_sourceMessageId: { roleId: role.roleId, sourceMessageId: binding.requestId },
      },
      data: { activeSearchKey: binding.creationKey },
    });
    await prisma.externalEffect.create({
      data: {
        kind: "recruiting_research",
        status: "completed",
        request: {},
        result: { recruitingSearchBinding: binding },
        spaceId,
        runId: role.runId,
        idempotencyKey: binding.creationKey,
      },
    });
    await prisma.externalEffect.create({
      data: {
        kind: "work_estimate",
        status: "cancelled",
        request: {},
        spaceId,
        runId: role.runId,
        idempotencyKey: `work_estimate:${runId}`,
      },
    });
    await stopRoleDiscovery(prisma, scope, runId);
    const recoverable = () => uncollectedRecruitingSearches(prisma, 1, binding.creationKey);
    expect(await recoverable()).toEqual([]);
    const resume = await prisma.message.create({
      data: {
        threadId: role.threadId,
        seq: 2,
        role: "user",
        blocks: [{ kind: "text", text: "Resume my search." }],
      },
    });
    await prisma.$transaction((tx) => setRoleSearchTarget(tx, scope, resume, { resume: true }));
    expect(await recoverable()).toEqual([{ threadId: role.threadId, botId, agentRunId: runId }]);
    await expect(roleDiscoveryGate(prisma, scope)).resolves.toMatchObject({ remaining: 10 });
    // The collector closes this same countdown when it reads the terminal provider response.
    expect(
      (
        await prisma.externalEffect.updateMany({
          where: {
            spaceId,
            idempotencyKey: `work_estimate:${runId}`,
            status: "running",
          },
          data: { status: "done" },
        })
      ).count,
    ).toBe(1);
    await prisma.$transaction(async (tx) => {
      await markRecruitingSearchCollected(tx, binding, "original-terminal-receipt");
      await releaseRecruitingDiscovery(tx, binding);
    });
    expect(await recoverable()).toEqual([]);
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 10 });
  });

  it("leaves a told re-check out of the follow-up sweep once it is settled", async () => {
    const role = await openRole("Settled re-check");
    const request = await target(role, 1, 10);
    const runId = `agent_run_recheck_${suffix}`;
    const binding = {
      roleId: role.roleId,
      requestId: request.requestId!,
      creationKey: `recheck:${runId}`,
      runId,
      candidateKeys: ["linkedin:/in/shown"],
    };
    const effect = await prisma.externalEffect.create({
      data: {
        kind: "recruiting_research",
        status: "completed",
        request: {},
        result: { recruitingSearchBinding: binding, recruitingTerminalEffectId: "terminal-read" },
        spaceId,
        runId: role.runId,
        idempotencyKey: binding.creationKey,
      },
    });
    const swept = () => uncollectedRecruitingSearches(prisma, 1, binding.creationKey);
    expect(await swept()).toEqual([{ threadId: role.threadId, botId, agentRunId: runId }]);
    await prisma.$executeRaw`UPDATE external_effects
      SET result=result || '{"recruitingDeliverySettled":true}'::jsonb WHERE id=${effect.id}`;
    expect(await swept()).toEqual([]);
  });

  it("does not reopen a request whose target is met before the first ten are shown", async () => {
    // Stage 12-13 (fresh account, target 5): 8 shown and counted, the open-request facts still said
    // "8 of the first 10 shown", the Stop hook continued the turn, the search was refused as
    // complete, and the role posted its closing message three times.
    const role = await openRole("Small target");
    const scope = { ...actor, roleId: role.roleId };
    const key = { ...scope, botId, threadId: role.threadId };
    const request = await target(role, 1, 2);
    for (const person of ["met-a", "met-b"]) await qualify(scope.roleId, person);
    await prisma.recruitingCalibrationRound.create({
      data: { roleId: scope.roleId, round: 1, candidateKeys: ["met-a", "met-b"], effectId: `met-${scope.roleId}`, ownerBotId: botId },
    });
    expect(
      await prisma.$transaction((tx) => continueRoleDiscovery(tx, key, "round:1", request.requestId!)),
    ).toBeNull();
  });

  it("queues a recoverable continuation on a partial authorized round and suppresses stale or stopped work", async () => {
    const role = await openRole("Silent recruiter");
    const scope = { ...actor, roleId: role.roleId };
    const key = { ...scope, botId, threadId: role.threadId };
    const request = await target(role, 1, 2);
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: scope.roleId,
        round: 1,
        candidateKeys: ["a"],
        effectId: `silent-${scope.roleId}`,
        ownerBotId: botId,
      },
    });
    const wake = (cause: string, requestId = request.requestId!) =>
      prisma.$transaction((tx) => continueRoleDiscovery(tx, key, cause, requestId));
    // A short first round is shown at once; the search goes on for the rest of the first ten.
    expect(await wake("round:1")).toBeTruthy();
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ maxPeople: 2 });
    const { approveRecruitingCalibrationRound } = await import("../roles/recruiting.js");
    const panelActor = { ...actor, email: "", isDeploymentOwner: false };
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: scope.roleId,
        round: 2,
        candidateKeys: Array.from({ length: 9 }, (_, i) => `sample-${i}`),
        effectId: `full-sample-${scope.roleId}`,
        ownerBotId: botId,
      },
    });
    // The first ten are visible. Optional review leaves the unmet request open.
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({
      awaitingFirstTenReview: true, remaining: 2,
    });
    const results = await Promise.all([wake("round:2"), wake("round:2")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const approve = () => approveRecruitingCalibrationRound(prisma, panelActor, {
      threadId: key.threadId,
      round: 2,
    });
    const approval = await approve();
    expect(await approve()).toEqual(approval);
    const followUps = () =>
      prisma.sessionInput.findMany({
        where: { session: { threadId: key.threadId }, kind: "followUp" },
        orderBy: { seq: "asc" },
      });
    // Approval is its own cause. It neither replaces pending work nor queues the same round again.
    expect(await wake("round:2")).toBeNull();
    const collected = await Promise.all([wake("collected:search"), wake("collected:search")]);
    expect(collected.filter(Boolean)).toHaveLength(1);
    expect(await followUps()).toMatchObject(
      ["round:1", "round:2", "approved:2", "collected:search"].map((cause) => ({
        deliveredAt: null,
        payload: {
          internal: true,
          recruitingRequestId: request.requestId,
          wakeKey: `recruiting-request:${scope.roleId}:${request.requestId}:${cause}`,
        },
      })),
    );
    const later = await target(role, 2, 1);
    expect(await wake("old-result")).toBeNull();
    await stopRoleDiscovery(prisma, key);
    expect(await wake("stopped", later.requestId!)).toBeNull();
    expect(await followUps()).toHaveLength(4);
    expect(await prisma.message.count({ where: { threadId: key.threadId, role: "user" } })).toBe(2);
  });

  it("runs the agent's search beside saved people, and respects the account limit but not a model run's own limit", async () => {
    const role = await openRole("Bounded spend");
    const scope = { ...actor, roleId: role.roleId };
    const request = await target(role, 1, 2);
    // The saved person counts from Results before any chat list shows them (user 12-19).
    await qualify(scope.roleId, "saved");
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 1, maxPeople: 1 });
    for (let i = 1; i < 10; i++) await qualify(scope.roleId, `calibration-${i}`);
    // Saved people not yet shown no longer refuse a search the agent starts; they come back as a fact.
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({
      savedFacts: { savedNotYetShown: expect.any(Number) },
    });
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: scope.roleId,
        round: 1,
        candidateKeys: ["saved"],
        approvedAt: new Date(),
        effectId: `spend-${role.roleId}`,
      },
    });
    expect(await roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 0 });
    await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: role.runId,
        kind: "recruiting_research",
        status: "completed",
        request: { operation: "calibration_round" },
        result: { requestId: request.requestId },
        idempotencyKey: `spent-${role.roleId}`,
      },
    });
    await prisma.run.update({
      where: { id: role.runId },
      data: { stopKind: "cost", completedAt: new Date() },
    });
    // A model run's own spending limit ends that run, not the find-N request (user 12-13 14:58).
    const limited = await roleRequestProgress(prisma, scope);
    expect(limited).toMatchObject({ counted: 1, target: 2 });
    expect(limited.limit).toBeUndefined();
    await prisma.run.update({ where: { id: role.runId }, data: { stopKind: null } });
    const usage = await prisma.usageRecord.create({
      data: {
        spaceId,
        userId,
        runId: role.runId,
        provider: "people-search",
        model: "agent_run",
        unit: "credits",
        quantity: 100000,
        costUsd: 100000,
        costSource: "provider-reported",
      },
    });
    try {
      await expect(roleDiscoveryGate(prisma, scope)).rejects.toThrow("account spending limit");
    } finally {
      await prisma.usageRecord.delete({ where: { id: usage.id } });
    }
  });

  it("changes the hard-requirements version only when hard requirements change and isolates late receipts", async () => {
    const role = await openRole("Revised requirements");
    const scope = { ...actor, roleId: role.roleId };
    const criterion = {
      id: "language",
      priority: "hard",
      expression: { kind: "atom", statement: "Japanese" },
    };
    const revise = async (revision: number, criteria: object[]) => {
      const rev = await prisma.recruitingRoleRevision.create({
        data: {
          roleId: scope.roleId,
          revision,
          sourceRefs: [],
          criteria,
          preferences: [],
          definitionQuestions: [],
        },
      });
      await prisma.recruitingRole.update({
        where: { id: scope.roleId },
        data: { currentRevisionId: rev.id, revision },
      });
    };
    await target(role, 1, 1);
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: scope.roleId,
        round: 1,
        candidateKeys: ["a"],
        effectId: `initial-${scope.roleId}`,
      },
    });
    await qualify(scope.roleId, "a");
    await revise(2, [{ ...criterion, priority: "preferred" }]);
    expect(await roleHardRequirementsSnapshot(prisma, scope)).toEqual({
      revision: 1,
      hardCriteria: [],
    });
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({ counted: 1 });
    const listed = async () =>
      (
        await listRecruitingCandidates(
          prisma,
          {
            ...actor,
            email: `${userId}@rakazo.test`,
            isDeploymentOwner: false,
          },
          { roleId: role.roleId },
        )
      ).items[0]?.qualification;
    expect(await listed()).toMatchObject({ state: "verified" });
    await revise(3, [criterion]);
    await qualify(scope.roleId, "a", 1);
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({ counted: 0 });
    expect(await listed()).toMatchObject({ state: "pending" });
    await qualify(scope.roleId, "a", 3, [
      {
        id: "language",
        statement: "Japanese",
        status: "insufficient",
        evidence: "Not documented.",
        sourceUrls: ["https://example.test/a"],
        sources: [{ scope: "finding", url: "https://example.test/a" }],
      },
    ]);
    expect(await listed()).toEqual({
      state: "pending",
      reason: expect.stringContaining("Japanese"),
      requirements: [{ id: "language", statement: "Japanese", status: "open" }],
    });
    await qualify(scope.roleId, "a", 3, [
      {
        id: "language",
        statement: "Japanese",
        status: "confirmed",
        evidence: "Native Japanese",
        sourceUrls: ["https://example.test/a"],
        sources: [{ scope: "finding", url: "https://example.test/a" }],
      },
    ]);
    expect(await listed()).toMatchObject({ state: "pending" });
    await qualify(scope.roleId, "a", 3, [
      {
        id: "language",
        statement: "Japanese",
        verificationMethod: "spoken_language",
        status: "confirmed",
        evidence: "Native Japanese",
        sourceUrls: ["https://example.test/a"],
        sources: [{ scope: "finding", url: "https://example.test/a" }],
        languageCheck: { verdict: "confirmed", evidence: "Japanese — native." },
      },
    ]);
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({ counted: 1 });
    expect(await listed()).toMatchObject({ state: "verified" });
    // A language check that met the requirement where the search left it unconfirmed reads as met
    // in the person's report too, the way it counts (CM mandarin 12-12: the report said "not
    // confirmed" for people the count included, and the role took back a true statement).
    await qualify(scope.roleId, "a", 3, [
      {
        id: "language",
        statement: "Japanese",
        verificationMethod: "spoken_language",
        status: "insufficient",
        evidence: "Japanese listed; fluency not stated",
        sourceUrls: ["https://example.test/a"],
        sources: [{ scope: "finding", url: "https://example.test/a" }],
        languageCheck: { verdict: "strong" },
      },
    ]);
    expect(await listed()).toMatchObject({ state: "verified" });
    const { assessments } = await readRecruitingAssessmentPage(prisma, scope.roleId, ["a"]);
    expect(assessments.get("a")?.criteria).toEqual([
      expect.objectContaining({ id: "language", status: "confirmed", providerStatus: "insufficient" }),
    ]);
    await revise(4, []);
    expect(await listed()).toMatchObject({ state: "pending" });
    expect(await roleHardRequirementsSnapshot(prisma, scope)).toEqual({
      revision: 4,
      hardCriteria: [],
    });
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({ counted: 0 });
  });
  it("reports direct contacts in their role before any search, selection or send", async () => {
    const role = await openRole("Direct contacts");
    const other = await openRole("Other role without contacts");
    await prisma.recruitingCandidate.create({
      data: { roleId: role.roleId, candidateKey: "direct", contactEmail: "direct@example.test" },
    });
    const read = async (threadId: string) => {
      const [activity] = await readRoleActivity(prisma, actor, { threadId });
      if (!activity) throw new Error("Expected the scoped role activity");
      return activity;
    };
    expect(await read(role.threadId)).toMatchObject({
      hasSavedCandidates: true, progress: { target: null, shortlistedCount: 0 }, search: null,
    });
    expect((await read(other.threadId)).hasSavedCandidates).toBeUndefined();
  });

});
