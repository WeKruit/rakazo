import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb } from "../../db/src/client.js";
import { provisionMessagingIdentity } from "../conversations/messaging.js";
import { createRecruitingRole } from "../roles/recruiting.js";
import {
  endedInterviewsWithoutOutcome,
  interviewEndedWakeKey,
  interviewsStartingBetween,
  readRecruitingInterviewOutcomes,
  roleInterviewGuest,
  recordRecruitingInterviewOutcome,
} from "./recruiting-interview-outcomes.js";
import { readSavedInterviews, saveRoleInterviews } from "./recruiting-interviews.js";
import { IsolationError } from "../../db/src/scope.js";

const url = process.env.DATABASE_URL;
const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
const database = process.env.VERIFY_DATABASE === "1" && local ? describe.sequential : describe.skip;

database("saved Interview reads (local PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let botId: string;
  let threadId: string;
  let roleId: string;
  const read = (checkedAt: string, ...events: { id: string; start: string }[]) =>
    ({ status: "ready", checkedAt, events }) as unknown as RecruitingCorrespondence;

  beforeAll(async () => {
    const db = createDb(url!);
    prisma = db.prisma;
    close = async () => {
      try {
        await prisma.$disconnect();
      } finally {
        await db.pool.end();
      }
    };
    const identity = await provisionMessagingIdentity(
      prisma,
      {
        provider: "sendblue",
        address: `+1555${Math.floor(Math.random() * 9_000_000 + 1_000_000)}`,
      },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
    actor = {
      spaceId: identity.spaceId,
      userId: identity.userId,
      email: "owner@example.test",
      isDeploymentOwner: false,
    };
    botId = identity.botId;
    threadId = identity.threadId;
    const message = await prisma.message.create({
      data: {
        threadId,
        seq: 0,
        role: "user",
        blocks: [{ kind: "text", text: "Hire an engineer" }],
      },
    });
    const role = await createRecruitingRole(prisma, actor, {
      sourceThreadId: threadId,
      expectedRevision: 0,
      title: "Synthetic role",
      sourceRefs: [
        {
          id: "jd",
          kind: "original_material",
          anchor: { kind: "message", messageId: message.id, locator: "text:0" },
          readState: "read",
          readAt: new Date().toISOString(),
        },
      ],
      criteria: [],
      preferences: [],
      definitionQuestions: [],
    });
    roleId = role.role.id;
  });
  afterAll(async () => close?.());

  it("saves one row per interview and reads every role back in start order", async () => {
    const saved = await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read(
        "2026-12-11T10:00:00.000Z",
        { id: "late", start: "2026-12-20T10:00:00.000Z" },
        { id: "early", start: "2026-12-15T10:00:00.000Z" },
      ),
      scheduling: { plans: [] },
    });
    expect(saved).toBe(true);
    const reads = await readSavedInterviews(prisma, actor, [roleId, "missing-role"]);
    expect([...reads.keys()]).toEqual([roleId]);
    const role = reads.get(roleId)!;
    expect(role.correspondence.events.map((event) => event.id)).toEqual(["early", "late"]);
    expect(role.scheduling).toEqual({ plans: [] });
    expect(
      await readSavedInterviews(prisma, { userId: "someone-else", spaceId: actor.spaceId }, [
        roleId,
      ]),
    ).toEqual(new Map());
  });

  it("writes nothing when only the check time changed, and replaces the interviews otherwise", async () => {
    const before = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read(
        "2026-12-11T11:00:00.000Z",
        { id: "late", start: "2026-12-20T10:00:00.000Z" },
        { id: "early", start: "2026-12-15T10:00:00.000Z" },
      ),
      scheduling: { plans: [] },
    });
    const unchanged = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    expect(unchanged.checkedAt).toEqual(before.checkedAt);

    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T12:00:00.000Z", {
        id: "moved",
        start: "2026-12-16T10:00:00.000Z",
      }),
      scheduling: { plans: [] },
    });
    const events = (await readSavedInterviews(prisma, actor, [roleId])).get(roleId)!.correspondence
      .events;
    expect(events.map((event) => event.id)).toEqual(["moved"]);
  });

  it("keeps the saved plans when a reader saves without them", async () => {
    const before = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T12:30:00.000Z", {
        id: "moved",
        start: "2026-12-16T10:00:00.000Z",
      }),
      scheduling: undefined,
    });
    const unchanged = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    expect(unchanged.digest).toBe(before.digest);
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T12:40:00.000Z", {
        id: "booked",
        start: "2026-12-17T10:00:00.000Z",
      }),
      scheduling: undefined,
    });
    const saved = (await readSavedInterviews(prisma, actor, [roleId])).get(roleId)!;
    expect(saved.correspondence.events.map((event) => event.id)).toEqual(["booked"]);
    expect(saved.scheduling).toEqual({ plans: [] });
  });

  it("excludes a stale guest match from the saved page, feedback and reminders when another role booked it", async () => {
    const { userId, spaceId } = actor;
    const group = await prisma.chatGroup.create({ data: { userId, spaceId, name: "Other role" } });
    const other = await prisma.thread.create({ data: { userId, spaceId, groupId: group.id } });
    const message = await prisma.message.create({
      data: { threadId: other.id, seq: 0, role: "user", blocks: [{ kind: "text", text: "Another role" }] },
    });
    const created = await createRecruitingRole(prisma, actor, {
      sourceThreadId: other.id, expectedRevision: 0, title: "Another role",
      sourceRefs: [{ id: "jd", kind: "original_material", anchor: { kind: "message", messageId: message.id, locator: "text:0" },
        readState: "read", readAt: new Date().toISOString() }],
      criteria: [], preferences: [], definitionQuestions: [],
    });
    const run = await prisma.run.create({
      data: { userId, spaceId, botId, threadId: other.id, status: "completed", trigger: "user",
        initialRecruitingRoleRevisionId: created.role.currentRevisionId },
    });
    await prisma.externalEffect.create({
      data: { spaceId, runId: run.id, status: "completed", kind: "create_event", idempotencyKey: run.id,
        request: ["__rakazoCatalogTool", "direct", { route: { connectorId: "mcp", resourceId: "calendar", toolName: "create_event" }, args: {} }],
        result: { structuredContent: { id: "owned" } } },
    });
    const event = {
      id: "calendar:owned", start: "2027-01-14T18:30:00Z", end: "2027-01-14T19:00:00Z",
      candidateKey: "candidate", kind: "event", status: "booked", roleAssociation: "contact",
    };
    await saveRoleInterviews(prisma, actor, {
      roleId, threadId, correspondence: read(event.start, event, { ...event, id: "another-calendar:owned" }), scheduling: undefined,
    });
    const saved = (await readSavedInterviews(prisma, actor, [roleId])).get(roleId)!;
    expect(saved.correspondence.events.map(e => e.id)).toEqual(["another-calendar:owned"]);
    await expect(recordRecruitingInterviewOutcome(prisma, actor, {
      roleId, eventId: event.id, outcome: "hold",
    }, { recordedBy: "recruiter" })).rejects.toThrow(IsolationError);
    const ended = await endedInterviewsWithoutOutcome(prisma, {
      since: new Date(event.start), now: new Date(event.end), limit: 100,
    });
    expect(ended.filter(e => e.roleId === roleId).map(e => e.eventId)).toEqual(["another-calendar:owned"]);
  });

  it("records interview outcomes with their round and lists ended interviews once", async () => {
    const now = new Date("2026-12-15T18:00:00.000Z");
    const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
    const interview = (id: string, startHoursAgo: number, extra: Record<string, unknown> = {}) => ({
      id,
      kind: "event",
      candidateKey: "sourced:a",
      title: `Interview ${id}`,
      start: at(startHoursAgo),
      end: at(startHoursAgo - 1),
      timeZone: "UTC",
      attendees: ["a@example.test"],
      status: "booked",
      location: null,
      url: null,
      ...extra,
    });
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read(
        "2026-12-15T17:00:00.000Z",
        interview("first", 30),
        interview("called-off", 20, { status: "cancelled" }),
        interview("second", 5),
        interview("third", 3),
        interview("other-person", 4, { candidateKey: "sourced:b" }),
        interview("no-candidate", 4, { candidateKey: undefined }),
        interview("typed-address", 3.5, {
          candidateKey: undefined,
          candidateEmail: "c@example.test",
        }),
        interview("upcoming", -5),
      ),
      scheduling: undefined,
    });
    const ended = await endedInterviewsWithoutOutcome(prisma, {
      since: new Date(now.getTime() - 24 * 3_600_000),
      now,
      limit: 1000,
    });
    const mine = ended.filter((item) => item.roleId === roleId);
    // "first" ended more than a day ago; cancelled, candidate-less and upcoming ones never wait.
    expect(mine.map((item) => [item.eventId, item.round])).toEqual([
      ["second", 2],
      ["other-person", 1],
      ["typed-address", 1],
      ["third", 3],
    ]);
    const conversation = await prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
    expect(mine[0]).toMatchObject({
      threadId,
      groupId: conversation.groupId,
      botId: conversation.botId,
      candidateKey: "sourced:a",
      end: at(4),
    });
    // A person the booking invited by address, not saved in the role, still has rounds.
    expect(mine[2]).toMatchObject({ candidateKey: null, candidateEmail: "c@example.test" });

    const recorded = await recordRecruitingInterviewOutcome(
      prisma,
      actor,
      { roleId, eventId: "second", outcome: "advance", feedback: " Strong system design " },
      { recordedBy: "recruiter" },
    );
    expect(recorded).toMatchObject({
      candidateKey: "sourced:a",
      round: 2,
      outcome: "advance",
      feedback: "Strong system design",
      nextStep: null,
      recordedBy: "recruiter",
    });
    // Recording again replaces it; a given round replaces the count.
    await recordRecruitingInterviewOutcome(
      prisma,
      actor,
      { roleId, eventId: "second", round: 1, outcome: "hold", nextStep: "Wait for the client" },
      { recordedBy: "agent" },
    );
    expect(await readRecruitingInterviewOutcomes(prisma, actor, [roleId])).toEqual([
      expect.objectContaining({
        eventId: "second",
        round: 1,
        outcome: "hold",
        feedback: null,
        recordedBy: "agent",
      }),
    ]);
    await expect(
      recordRecruitingInterviewOutcome(
        prisma,
        actor,
        { roleId, eventId: "not-an-interview", outcome: "pass" },
        { recordedBy: "recruiter" },
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      recordRecruitingInterviewOutcome(
        prisma,
        { userId: "someone-else", spaceId: actor.spaceId },
        { roleId, eventId: "third", outcome: "pass" },
        { recordedBy: "recruiter" },
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(
      await readRecruitingInterviewOutcomes(
        prisma,
        { userId: "someone-else", spaceId: actor.spaceId },
        [roleId],
      ),
    ).toEqual([]);

    // A conversation that has moved to another role hears nothing about this one.
    await prisma.thread.update({ where: { id: threadId }, data: { activeRecruitingRoleId: null } });
    const moved = await endedInterviewsWithoutOutcome(prisma, {
      since: new Date(now.getTime() - 24 * 3_600_000),
      now,
      limit: 1000,
    });
    expect(moved.filter((item) => item.roleId === roleId)).toEqual([]);
    await prisma.thread.update({
      where: { id: threadId },
      data: { activeRecruitingRoleId: roleId },
    });

    // An interview whose outcome card is in the role's conversation is not listed again.
    await prisma.message.create({
      data: {
        threadId,
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "outcome card" }],
        clientNonce: interviewEndedWakeKey(roleId, "third"),
      },
    });
    const left = await endedInterviewsWithoutOutcome(prisma, {
      since: new Date(now.getTime() - 24 * 3_600_000),
      now,
      limit: 1000,
    });
    expect(left.filter((item) => item.roleId === roleId).map((item) => item.eventId)).toEqual([
      "other-person",
      "typed-address",
    ]);
  });

  it("refuses a save once the conversation no longer has the role", async () => {
    await prisma.thread.update({ where: { id: threadId }, data: { activeRecruitingRoleId: null } });
    const saved = await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T13:00:00.000Z"),
      scheduling: undefined,
    });
    expect(saved).toBe(false);
    const events = (await readSavedInterviews(prisma, actor, [roleId])).get(roleId)!.correspondence
      .events;
    expect(events.map((event) => event.id)).toContain("third");
  });

  it("lists upcoming interviews with a candidate in a start window, with their rounds", async () => {
    const now = new Date("2026-12-16T18:00:00.000Z");
    const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
    const interview = (id: string, startHoursAhead: number, extra: Record<string, unknown> = {}) => ({
      id,
      kind: "event",
      candidateKey: "sourced:u",
      title: `Interview ${id}`,
      start: at(startHoursAhead),
      end: at(startHoursAhead + 1),
      timeZone: "UTC",
      attendees: ["u@example.test"],
      status: "booked",
      location: null,
      url: null,
      ...extra,
    });
    await prisma.thread.update({ where: { id: threadId }, data: { activeRecruitingRoleId: roleId } });
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read(
        "2026-12-16T17:00:00.000Z",
        interview("held", -48),
        interview("tomorrow", 22),
        interview("tomorrow-off", 21, { status: "cancelled" }),
        interview("tomorrow-nobody", 23, { candidateKey: undefined }),
        // The plan a booking came from, before the read matches it to the calendar event.
        interview("plan:tomorrow", 22.5),
        interview("next-week", 24 * 7),
        interview("soon", 1),
      ),
      scheduling: undefined,
    });
    const window = (fromHours: number, toHours: number) =>
      interviewsStartingBetween(prisma, {
        from: new Date(now.getTime() + fromHours * 3_600_000),
        to: new Date(now.getTime() + toHours * 3_600_000),
        limit: 1000,
      }).then((rows) => rows.filter((row) => row.roleId === roleId));
    const dayBefore = await window(20, 24);
    expect(dayBefore.map((item) => [item.eventId, item.round])).toEqual([["tomorrow", 3]]);
    expect(dayBefore[0]).toMatchObject({ threadId, candidateKey: "sourced:u", start: at(22) });
    const hourBefore = await window(0.5, 1.25);
    expect(hourBefore.map((item) => [item.eventId, item.round])).toEqual([["soon", 2]]);

    // A guest on a booked interview of the run's role may be emailed; a guest only on a
    // cancelled one, or a stranger, may not.
    const run = await prisma.run.create({
      data: {
        threadId,
        botId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        status: "completed",
        trigger: "user_message",
      },
    });
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read(
        "2026-12-16T17:30:00.000Z",
        interview("booked", 22, { attendees: ["u@example.test", "Interviewer@Example.test"] }),
        interview("off", 23, { status: "cancelled", attendees: ["gone@example.test"] }),
      ),
      scheduling: undefined,
    });
    await expect(roleInterviewGuest(prisma, run.id, "interviewer@example.test")).resolves.toBe(true);
    await expect(roleInterviewGuest(prisma, run.id, "gone@example.test")).resolves.toBe(false);
    await expect(roleInterviewGuest(prisma, run.id, "stranger@example.test")).resolves.toBe(false);
  });
});
