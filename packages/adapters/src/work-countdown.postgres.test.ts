import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db"
import { createRecruitingRole } from "@rakazo/domain/roles";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EmailEmulator } from "./email-emulator.js";
import {
  chooseLongSearch,
  reconcileLongSearchEmails,
  workEstimateForRecruiter,
} from "./recruiting/search/long-search-notice.js";
import { waitForRecruitingAgentRun } from "./recruiting-agent-run-wait.js";
import {
  currentWorkEstimate,
  finishWorkEstimate,
  startWorkEstimate,
  waitWithCountdown,
} from "./work-estimate.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;
const MINUTE = 60_000;

/**
 * A search that outlives its countdown, walked through the real follow-up job against the
 * database: the recruiter gets one overdue observation for the search, quiet
 * check-ins in between, and the countdown ends when the search does.
 */
describePostgres("big-work countdown follow-up (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `countdown-org-${suffix}`;
  const spaceId = `countdown-space-${suffix}`;
  const userId = `countdown-user-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({
      data: { id: userId, name: "Synthetic recruiter", email: `${userId}@example.test` },
    });
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Synthetic countdown",
        slug: organizationId,
        createdAt: new Date(),
        spaces: { create: { id: spaceId, name: "Synthetic countdown" } },
      },
    });
  });
  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    } finally {
      await close();
    }
  });

  /** A crew conversation where the recruiter just asked for 100 more people. */
  async function conversation() {
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Sourcer", color: "ink" },
    });
    const group = await prisma.chatGroup.create({ data: { spaceId, userId, name: "Crew" } });
    await prisma.chatGroupMember.create({ data: { groupId: group.id, botId: bot.id } });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const asked = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 0,
        role: "user",
        blocks: [{ kind: "text", text: "再找 100 个人" }],
      },
    });
    const turn = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        status: "completed",
        trigger: "user",
        sourceMessageId: asked.id,
      },
    });
    return { bot, thread, turn, askedAt: asked.createdAt.getTime() };
  }

  let answers = 0;
  /** One provider answer to an agent_run call, saved the way the executor saves it. */
  async function answer(runId: string, agentRunId: string, status: string) {
    await prisma.externalEffect.create({
      data: {
        spaceId,
        runId,
        kind: "connector_call",
        idempotencyKey: `countdown-answer-${suffix}-${answers++}`,
        status: "completed",
        request: { "3": { toolName: "agent_run" } },
        result: { content: [{ type: "text", text: JSON.stringify({ id: agentRunId, status }) }] },
      },
    });
  }

  /** The agent's session takes each wake it was given, as its lane would. */
  async function finishWakes(threadId: string) {
    await prisma.sessionInput.updateMany({
      where: { session: { threadId }, trigger: "recruiting_research", deliveredAt: null },
      data: { deliveredAt: new Date() },
    });
  }

  async function wakes(threadId: string) {
    const inputs = await prisma.sessionInput.findMany({
      where: { session: { threadId }, trigger: "recruiting_research" },
      orderBy: { seq: "asc" },
      select: { payload: true },
    });
    return inputs.map((input) => ({
      task: { prompt: String((input.payload as { text: string }).text) },
    }));
  }

  it("keeps the original estimate and records exactly one overdue and one completed observation across concurrent polls", async () => {
    const { bot, thread, turn } = await conversation();
    const agentRunId = `agent_run_${suffix}`;
    const jobs = { enqueue: vi.fn(async (_job: unknown) => undefined) };
    const events = { wakeSessions: vi.fn(async () => undefined) };
    const payload = { threadId: thread.id, botId: bot.id, agentRunId };
    let provider = "running";
    const readRun = async (id: string) => ({
      content: [{ type: "text", text: JSON.stringify({ id, status: provider }) }],
    });
    await answer(turn.id, agentRunId, "queued");
    const started = await startWorkEstimate(prisma, turn, {
      ref: agentRunId,
      kind: "search",
      people: 100,
    });
    expect(started?.estimateMs).toBe(2 * MINUTE);
    const t0 = Date.parse(started!.startedAt);

    const poll = (at: number) =>
      waitForRecruitingAgentRun({ prisma, jobs, events, readRun }, payload, at);
    await poll(t0 + MINUTE);
    expect(await wakes(thread.id)).toHaveLength(0);
    await Promise.all([poll(t0 + 2.5 * MINUTE), poll(t0 + 2.5 * MINUTE)]);
    await poll(t0 + 5 * MINUTE);
    const overdue = await wakes(thread.id);
    expect(overdue).toHaveLength(1);
    expect(overdue[0]?.task.prompt).toContain(`search ${agentRunId} expired`);
    expect(jobs.enqueue).toHaveBeenCalledTimes(4);
    expect(
      await currentWorkEstimate(prisma, { spaceId, threadId: thread.id }, t0 + 2.5 * MINUTE),
    ).toMatchObject({ kind: "search", people: 100 });

    // It ends at the provider: one notice, however often the job runs.
    provider = "completed";
    await waitForRecruitingAgentRun({ prisma, jobs, events, readRun }, payload, t0 + 6 * MINUTE);
    await waitForRecruitingAgentRun({ prisma, jobs, events, readRun }, payload, t0 + 6 * MINUTE);
    const woken = await wakes(thread.id);
    expect(woken).toHaveLength(2);
    expect(woken[1]?.task?.prompt).toContain(`${agentRunId} has ended`);

    // The agent collected it: the job stops and the countdown is gone.
    await finishWakes(thread.id);
    await answer(turn.id, agentRunId, "completed");
    await waitForRecruitingAgentRun({ prisma, jobs, events, readRun }, payload, t0 + 7 * MINUTE);
    expect(await wakes(thread.id)).toHaveLength(2);
    expect(
      await currentWorkEstimate(prisma, { spaceId, threadId: thread.id }, t0 + 7 * MINUTE),
    ).toBeNull();
  });

  it("ends an agent's wait on background work when the countdown runs out", async () => {
    const { bot, thread, turn } = await conversation();
    const agentRunId = `agent_run_wait_${suffix}`;
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const events = { wakeSessions: vi.fn(async () => undefined) };
    await answer(turn.id, agentRunId, "running");
    const started = await startWorkEstimate(prisma, turn, {
      ref: agentRunId,
      kind: "search",
      people: 100,
    });
    const scope = { spaceId, threadId: thread.id };
    const asked: Array<number | undefined> = [];
    // The agent asks for the tool's default 10 minutes; the wait ends with the 2-minute countdown.
    let now = Date.parse(started!.startedAt) + 1_000;
    const result = await waitWithCountdown(
      prisma,
      scope,
      600,
      async (timeoutSeconds) => {
        asked.push(timeoutSeconds);
        now += (timeoutSeconds ?? 0) * 1_000;
        return { timedOut: true };
      },
      () => now,
    );
    expect(asked[0]).toBeGreaterThan(100);
    expect(asked[0]).toBeLessThanOrEqual(122);
    expect(result).toMatchObject({ countdown: expect.stringContaining("about 2 minutes ran out") });

    // The agent reported in its own turn, so the follow-up job adds no second line for it.
    await waitForRecruitingAgentRun(
      {
        prisma,
        jobs,
        events,
        readRun: async (id) => ({
          content: [{ type: "text", text: JSON.stringify({ id, status: "running" }) }],
        }),
      },
      { threadId: thread.id, botId: bot.id, agentRunId },
      now + 10_000,
    );
    const woken = await wakes(thread.id);
    expect(woken).toHaveLength(0);

    // A shorter wait than the countdown is left as asked, with no report.
    const short = await waitWithCountdown(
      prisma,
      scope,
      30,
      async (timeoutSeconds) => {
        asked.push(timeoutSeconds);
        return { timedOut: true };
      },
      () => now + 20_000,
    );
    expect(asked[1]).toBe(30);
    expect(short).not.toHaveProperty("countdown");
  });

  async function roleConversation() {
    const { bot, thread, turn } = await conversation();
    const actor: Actor = {
      userId,
      spaceId,
      email: `${userId}@example.test`,
      isDeploymentOwner: false,
    };
    const asked = await prisma.message.findFirstOrThrow({ where: { threadId: thread.id } });
    const { role } = await createRecruitingRole(prisma, actor, {
      sourceThreadId: thread.id,
      expectedRevision: 0,
      title: "Synthetic role",
      sourceRefs: [
        {
          id: "source-jd",
          kind: "original_material",
          anchor: { kind: "message", messageId: asked.id, locator: "text:0" },
          readState: "read",
          readAt: "2026-10-23T00:00:00.000Z",
        },
      ],
      preferences: [],
      definitionQuestions: [],
      criteria: [],
    });
    await prisma.thread.update({
      where: { id: thread.id },
      data: { activeRecruitingRoleId: role.id },
    });
    return { bot, thread, turn, role };
  }

  it("keeps one countdown across waves of the same search", async () => {
    const { bot, thread, turn, role } = await roleConversation();
    const save = (count: number, from: number) =>
      prisma.recruitingCandidate.createMany({
        data: Array.from({ length: count }, (_, i) => ({
          roleId: role.id,
          candidateKey: `person-${from + i}`,
        })),
      });
    await save(10, 0);
    const scope = { spaceId, threadId: thread.id };
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const events = { wakeSessions: vi.fn(async () => undefined) };

    // The first wave asks for 200 people: a 5-minute countdown toward 210 in Results.
    const first = await startWorkEstimate(prisma, turn, {
      ref: `agent_run_wave1_${suffix}`,
      kind: "search",
      people: 200,
    });
    expect(first?.estimateMs).toBe(5 * MINUTE);
    const t0 = Date.parse(first!.startedAt);

    // The next run disappeared before its estimate could be filed. The running countdown
    // must not close or become eligible for a completion email.
    await startWorkEstimate(prisma, { ...turn, id: `gone-${suffix}` }, {
      ref: `agent_run_gone_${suffix}`, kind: "search", people: 191,
    });
    expect(await currentWorkEstimate(prisma, scope)).toMatchObject({ startedAt: first!.startedAt });

    // Nine people later the agent starts the next wave for the remaining 191: no new note,
    // and the recruiter's countdown keeps running from where it was.
    await save(9, 10);
    const waveId = `agent_run_wave2_${suffix}`;
    await answer(turn.id, waveId, "running");
    const second = await startWorkEstimate(prisma, turn, {
      ref: waveId,
      kind: "search",
      people: 191,
    });
    expect(second).toBeNull();
    const shown = await currentWorkEstimate(prisma, scope, t0 + 3 * MINUTE);
    expect(shown).toMatchObject({
      people: 200,
      estimateMs: 5 * MINUTE,
      startedAt: first!.startedAt,
    });

    // The second wave continues the original deadline and reports it just once.
    const payload = { threadId: thread.id, botId: bot.id, agentRunId: waveId };
    const readRun = async (id: string) => ({
      content: [{ type: "text", text: JSON.stringify({ id, status: "running" }) }],
    });
    await waitForRecruitingAgentRun({ prisma, jobs, events, readRun }, payload, t0 + 5.5 * MINUTE);
    expect(await wakes(thread.id)).toHaveLength(1);

    // The recruiter asks again before that target is met: a new ask with its own countdown.
    await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "user",
        blocks: [{ kind: "text", text: "再找 100 个人" }],
      },
    });
    const again = await startWorkEstimate(prisma, turn, {
      ref: `agent_run_wave3_${suffix}`,
      kind: "search",
      people: 100,
    });
    expect(again?.estimateMs).toBe(2 * MINUTE);

    // A new ask after the target is met starts its own countdown too.
    await save(191, 19);
    const next = await startWorkEstimate(prisma, turn, {
      ref: `agent_run_wave4_${suffix}`,
      kind: "search",
      people: 100,
    });
    expect(next?.estimateMs).toBe(2 * MINUTE);
  });

  it("emails the recruiter once when a long search they asked about ends, by choice or standing preference", async () => {
    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
    const owner = { spaceId, userId };
    const email = new EmailEmulator();
    const reconcile = (batchSize = 50) =>
      reconcileLongSearchEmails({ prisma, email, webOrigin: "https://app.example.test", now: new Date(), batchSize });
    const search = async (ref: string) => {
      const { bot, thread, turn } = await conversation();
      await startWorkEstimate(prisma, { id: turn.id, spaceId, threadId: thread.id }, { ref, kind: "search", people: 10 });
      const end = async (ranMs: number, endedAt = Date.now() - 1000) => {
        await finishWorkEstimate(prisma, spaceId, ref);
        await prisma.externalEffect.updateMany({
          where: { idempotencyKey: `work_estimate:${ref}` },
          data: { createdAt: new Date(endedAt - ranMs), updatedAt: new Date(endedAt) },
        });
        await prisma.message.create({
          data: { threadId: thread.id, seq: 1, role: "bot", botId: bot.id, createdAt: new Date(endedAt + 1), blocks: [{ kind: "text", text: "Results are in." }] },
        });
      };
      return { thread, end, link: `https://app.example.test/app/g/${thread.groupId}` };
    };
    const emailed = (link: string) => email.sent.filter((mail) => mail.text.includes(link)).length;

    // This search only: asked first, then emailed exactly once after it ends and is reported.
    const once = await search(`agent_run_once_${suffix}`);
    expect((await workEstimateForRecruiter(prisma, owner, once.thread.id))?.longSearch).toBe("ask");
    expect(
      (await chooseLongSearch(prisma, owner, once.thread.id, { choice: "email", remember: false }))?.longSearch,
    ).toBe("email");
    await reconcile();
    expect(email.sent).toHaveLength(0);
    // Neither older nor newer unrequested searches may consume the only slot.
    const earlier = await search(`agent_run_earlier_${suffix}`);
    await earlier.end(10_000, Date.now() - 2 * MINUTE);
    await once.end(30_000, Date.now() - MINUTE);
    const skipped = await search(`agent_run_skipped_${suffix}`);
    await skipped.end(10_000);
    await Promise.all([reconcile(1), reconcile(1)]);
    expect(emailed(once.link)).toBe(1);
    await reconcile();
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]).toMatchObject({ to: `${userId}@example.test` });
    expect(email.sent[0]!.text).toContain("https://app.example.test/app/g/");
    const notice = (ref: string) =>
      prisma.externalEffect.findUniqueOrThrow({
        where: { idempotencyKey: `long_search_notice:${ref}` },
        select: { status: true, result: true },
      });
    const onceEstimate = await prisma.externalEffect.findUniqueOrThrow({
      where: { idempotencyKey: `work_estimate:agent_run_once_${suffix}` },
      select: { id: true },
    });
    expect(await notice(onceEstimate.id)).toMatchObject({ status: "completed", result: { sent: expect.any(String) } });

    // A recruiter without a verified email gets no email, and the row says why.
    await prisma.user.update({ where: { id: userId }, data: { emailVerified: false } });
    const unverified = await search(`agent_run_unverified_${suffix}`);
    await chooseLongSearch(prisma, owner, unverified.thread.id, { choice: "email", remember: false });
    await unverified.end(2 * MINUTE);
    await reconcile();
    expect(email.sent).toHaveLength(1);
    const unverifiedEstimate = await prisma.externalEffect.findUniqueOrThrow({
      where: { idempotencyKey: `work_estimate:agent_run_unverified_${suffix}` },
      select: { id: true },
    });
    expect(await notice(unverifiedEstimate.id)).toMatchObject({
      status: "failed",
      result: { failed: "the recruiter has no verified email" },
    });
    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });

    // A standing "keep waiting" stops asking and never emails.
    const quiet = await search(`agent_run_quiet_${suffix}`);
    await chooseLongSearch(prisma, owner, quiet.thread.id, { choice: "wait", remember: true });
    const later = await search(`agent_run_later_${suffix}`);
    expect((await workEstimateForRecruiter(prisma, owner, later.thread.id))?.longSearch).toBe("wait");
    await quiet.end(5 * MINUTE);
    await later.end(5 * MINUTE);
    await reconcile();
    expect(email.sent).toHaveLength(1);

    // A standing "email me" emails a search that ran past a minute, not a quick one.
    const chosen = await search(`agent_run_chosen_${suffix}`);
    await chooseLongSearch(prisma, owner, chosen.thread.id, { choice: "email", remember: true });
    await chosen.end(30_000);
    const long = await search(`agent_run_long_${suffix}`);
    const quick = await search(`agent_run_quick_${suffix}`);
    expect((await workEstimateForRecruiter(prisma, owner, long.thread.id))?.longSearch).toBe("email");
    await long.end(3 * MINUTE, Date.now() - MINUTE);
    await quick.end(20_000);
    await Promise.all([reconcile(1), reconcile(1)]);
    expect(emailed(long.link)).toBe(1);
    await reconcile();
    expect(emailed(chosen.link)).toBe(1);
    expect(emailed(long.link)).toBe(1);
    expect(emailed(quick.link)).toBe(0);
    expect(emailed(once.link)).toBe(1);

    // A correction while the search is open replaces the earlier choice.
    const corrected = await search(`agent_run_corrected_${suffix}`);
    await chooseLongSearch(prisma, owner, corrected.thread.id, { choice: "email", remember: false });
    expect((await chooseLongSearch(prisma, owner, corrected.thread.id, {
      choice: "wait", remember: false,
    }))?.longSearch).toBe("wait");
    await corrected.end(2 * MINUTE);
    await reconcile();
    expect(emailed(corrected.link)).toBe(0);
  });

  it.each([40, 70, 20])("notifies once after two %is waves of one search", async (seconds) => {
    const { thread, turn } = await roleConversation();
    const owner = { spaceId, userId };
    const email = new EmailEmulator();
    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
    const standing = seconds === 20 ? "wait" : "email";
    await prisma.notificationPreference.upsert({
      where: { spaceId_userId: owner },
      create: { ...owner, longSearch: standing }, update: { longSearch: standing },
    });
    const first = `agent_run_${seconds}_a_${suffix}`;
    const next = `agent_run_${seconds}_b_${suffix}`;
    const started = await startWorkEstimate(prisma, turn, { ref: first, kind: "search", people: 100 });
    const t0 = Date.parse(started!.startedAt);
    if (standing === "wait")
      await chooseLongSearch(prisma, owner, thread.id, { choice: "email", remember: false });
    await startWorkEstimate(prisma, turn, { ref: next, kind: "search", people: 40 });
    const span = seconds * 1_000;
    const reconcile = () => reconcileLongSearchEmails({
      prisma, email, webOrigin: "https://app.example.test", now: new Date(t0 + 2 * span + 6 * MINUTE), batchSize: 50,
    });
    const sent = () => email.sent.filter((mail) => mail.text.includes(`/app/g/${thread.groupId}`));
    await prisma.externalEffect.update({
      where: { idempotencyKey: `work_estimate:${first}` }, data: { updatedAt: new Date(t0 + span) },
    });
    expect(await workEstimateForRecruiter(prisma, owner, thread.id, t0 + 2 * span)).toMatchObject({
      startedAt: started!.startedAt, longSearch: "email",
    });
    await reconcile();
    expect(sent()).toHaveLength(0);
    await finishWorkEstimate(prisma, spaceId, next);
    await prisma.externalEffect.update({
      where: { idempotencyKey: `work_estimate:${next}` },
      data: { createdAt: new Date(t0 + span), updatedAt: new Date(t0 + 2 * span) },
    });
    await Promise.all([reconcile(), reconcile()]);
    expect(sent()).toHaveLength(1);
  });
});
