import { randomUUID } from "node:crypto";
import type { Actor, RecruitingSchedulingPlanInput } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb, type Prisma } from "./client.js";
import { provisionMessagingIdentity } from "./messaging.js";
import { createRecruitingRole, openVerifiedRecruitingCrmWorkspace } from "./recruiting.js";
import {
  bindRecruitingSchedulingOperation,
  createRecruitingSchedulingPlan,
  googleEventArguments,
  loadVerifiedRecruitingSchedulingPlan,
  prepareRecruitingSchedulingPlan,
  readBookedMeeting,
} from "./recruiting-scheduling.js";
import { projectRecruitingInboxMessages } from "./recruiting-global-inbox.js";
import { createRoleCampaign, roleCampaignKey } from "./role-campaigns.js";

const url = process.env.DATABASE_URL;
const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
// These cases book from a candidate's email; the no-email plan has its own case.
type EmailPlanInput = RecruitingSchedulingPlanInput & {
  originalEmail: NonNullable<RecruitingSchedulingPlanInput["originalEmail"]>;
};
const database = process.env.VERIFY_DATABASE === "1" && local ? describe.sequential : describe.skip;

database("scheduling plan persistence (local PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  let actor: Actor;
  let input: EmailPlanInput;
  let revisionId: string;
  let calendarId: string;
  let mailId: string;
  let runId: string;
  const address = `+1555${Math.floor(Math.random() * 9_000_000 + 1_000_000)}`;
  const request = (resourceId: string, toolName: string, args: object) => [
    "__rakazoCatalogTool",
    "direct",
    { route: { connectorId: "mcp", resourceId, resourceRevision: 1, toolName }, args },
  ];

  async function effect(
    source: string,
    tool: string,
    args: object,
    result?: object,
    executionRun = runId,
  ) {
    return prisma.externalEffect.create({
      data: {
        spaceId: actor.spaceId,
        runId: executionRun,
        kind: tool,
        idempotencyKey: randomUUID(),
        status: result ? "completed" : "intended",
        request: request(source, tool, args) as Prisma.InputJsonValue,
        ...(result ? { result: { structuredContent: result } as Prisma.InputJsonValue } : {}),
      },
    });
  }
  /** A run of the agent: live by default, or another (ended) run beside the live one. */
  async function run(status: "running" | "completed" = "running") {
    return prisma.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: identity.botId,
        threadId: identity.threadId,
        status,
        trigger: "user",
        sourceMessageId: input?.originalEmail.savedRead?.messageId,
        initialRecruitingRoleRevisionId: revisionId,
      },
    });
  }
  /** A Google Calendar suggest_time read that offered one 30-minute time. */
  const freeTime = (start: string, end: string, executionRun = runId) =>
    effect(
      calendarId,
      "suggest_time",
      {
        attendeeEmails: ["recruiter@example.test"],
        startTime: start,
        endTime: end,
        durationMinutes: 30,
      },
      { timeSlots: [{ start: { dateTime: start }, end: { dateTime: end } }] },
      executionRun,
    );
  /** The plan's Google Calendar event, as the calendar returns it. */
  const calendarEvent = (
    plan: Pick<RecruitingSchedulingPlanInput, "calendar" | "candidate" | "interviewer">,
    id = "synthetic-event",
  ) => ({
    id,
    status: "confirmed",
    start: {
      dateTime: plan.calendar.start,
      timeZone: plan.interviewer.timeZone,
    },
    end: { dateTime: plan.calendar.end, timeZone: plan.interviewer.timeZone },
    attendees: [{ email: plan.candidate.email }, { email: plan.interviewer.email }],
  });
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
    identity = await provisionMessagingIdentity(
      prisma,
      { provider: "sendblue", address },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
    actor = {
      spaceId: identity.spaceId,
      userId: identity.userId,
      email: "owner@example.test",
      isDeploymentOwner: false,
    };
    const message = await prisma.message.create({
      data: {
        threadId: identity.threadId,
        seq: 0,
        role: "user",
        blocks: [{ kind: "text", text: "Hire an engineer" }],
      },
    });
    const created = await createRecruitingRole(prisma, actor, {
      sourceThreadId: identity.threadId,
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
    revisionId = created.role.currentRevisionId!;
    await prisma.recruitingCandidate.create({
      data: { roleId: created.role.id, candidateKey: "candidate@example.test" },
    });
    for (const kind of ["calendar", "mail"]) {
      const source = await prisma.mcpServer.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          slug: kind,
          name: kind,
          transport: "http",
          endpoint:
            kind === "calendar"
              ? "https://calendarmcp.googleapis.com/mcp/v1"
              : "https://mail.example.test/mcp",
        },
      });
      await prisma.botMcpServer.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          serverId: source.id,
          botId: identity.botId,
          allowAllTools: true,
        },
      });
      if (kind === "calendar") calendarId = source.id;
      else mailId = source.id;
    }
    runId = (await run()).id;
    await prisma.run.update({ where: { id: runId }, data: { sourceMessageId: message.id } });
    const start = "2026-11-01T06:30:00Z",
      end = "2026-11-01T07:00:00Z";
    const availability = await freeTime(start, end);
    const mail = await effect(
      mailId,
      "get_email",
      { id: "original-email" },
      {
        id: "original-email",
        thread_id: "original-thread",
        eaccount: "recruiter@example.test",
        from_address_email: "candidate@example.test",
      },
    );
    input = {
      threadId: identity.threadId,
      roleId: created.role.id,
      expectedRoleRevision: created.role.revision,
      originalEmail: {
        threadId: identity.threadId,
        roleId: created.role.id,
        emailId: "observed-email",
        sourceId: mailId,
        providerMessageId: "original-email",
        providerThreadId: "original-thread",
        eaccount: "recruiter@example.test",
        savedRead: { messageId: message.id, linkedRunId: runId, effectId: mail.id },
        sourceName: "Synthetic mail",
        sender: "candidate@example.test",
        subject: "Interview",
        date: null,
        snippet: false,
      },
      candidate: {
        candidateKey: "candidate@example.test",
        name: "Candidate",
        email: "candidate@example.test",
        timeZone: "America/New_York",
      },
      interviewer: {
        name: "Interviewer",
        email: "recruiter@example.test",
        timeZone: "Europe/London",
      },
      calendar: {
        provider: "google_calendar",
        sourceId: calendarId,
        sourceRevision: 1,
        availabilityEffectId: availability.id,
        start,
        end,
        lengthInMinutes: 30,
      },
    };
  });
  afterAll(async () => {
    try {
      if (identity) {
        await prisma.messagingIdentity.deleteMany({ where: { provider: "sendblue", address } });
        await prisma.organization.deleteMany({ where: { id: identity.spaceId } });
        await prisma.user.deleteMany({ where: { id: identity.userId } });
      }
    } finally {
      await close?.();
    }
  });

  it("creates one immutable plan under concurrent duplicate requests", async () => {
    const plans = await Promise.all([
      createRecruitingSchedulingPlan(prisma, actor, input),
      createRecruitingSchedulingPlan(prisma, actor, input),
    ]);
    expect(plans[0]!.id).toBe(plans[1]!.id);
    expect(
      await prisma.externalEffect.count({
        where: { spaceId: actor.spaceId, kind: "recruiting_scheduling_plan" },
      }),
    ).toBe(1);
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: plans[0]!.id } })).request,
    ).toMatchObject({
      input: { roleId: input.roleId, calendar: input.calendar, candidate: input.candidate },
      mailSourceRevision: 1,
    });
  });
  it("books from the exact role-owned Gmail original and keeps its approved confirmation in that thread", async () => {
    const gmail = await prisma.mcpServer.create({
      data: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        slug: "scheduling-gmail",
        name: "Gmail",
        transport: "streamable_http",
        endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      },
    });
    const assignment = await prisma.botMcpServer.create({
      data: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        serverId: gmail.id,
        botId: identity.botId,
        allowAllTools: false,
        allowedTools: ["get_message", "get_thread", "send_message"],
      },
    });
    const providerId = "gmail-candidate-original",
      thread = "gmail-interview-thread";
    const sender = "ada@example.test",
      mailbox = "owner@example.test";
    const row = {
      id: providerId,
      threadId: thread,
      sender: "Ada Example <ada@example.test>",
      toRecipients: [mailbox],
      date: "2026-10-09T09:00:00Z",
      subject: "Re: Platform interview",
      plaintextBody: "Tuesday at 10 works for me.",
    };
    const read = await effect(
      gmail.id,
      "get_thread",
      { threadId: thread, messageFormat: "FULL_CONTENT" },
      { id: thread, messages: [row] },
    );
    const prepare = (emailId: string, candidateEmail = sender, key?: string, mailSourceId?: string) =>
      prepareRecruitingSchedulingPlan(prisma, actor, {
        threadId: input.threadId,
        runId,
        calendar: { sourceId: calendarId, sourceRevision: 1 },
        emailId,
        mailSourceId,
        start: "2026-12-08T10:00:00-05:00",
        candidate: {
          name: "Ada",
          email: candidateEmail,
          timeZone: "America/New_York",
          ...(key ? { candidateKey: key } : {}),
        },
        interviewer: { name: "Mira", email: "mira@example.test", timeZone: "America/New_York" },
        lengthInMinutes: 30,
      });
    const original = {
      id: gmail.id + ":" + providerId,
      sourceId: gmail.id,
      sourceName: "Gmail",
      eaccount: mailbox,
      providerThreadId: thread,
      providerMessageId: providerId,
      sender,
      recipients: [mailbox],
      subject: row.subject,
      body: row.plaintextBody,
      direction: "received" as const,
      date: row.date,
      snippet: false,
      savedRead: null,
      url: null,
    };
    await expect(prepare(providerId)).rejects.toThrow();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: input.roleId,
      emails: [original],
      observedAt: new Date(),
    });
    await expect(
      prepareRecruitingSchedulingPlan(prisma, actor, {
        threadId: input.threadId,
        runId,
        calendar: { sourceId: calendarId, sourceRevision: 1 },
        start: "2026-12-08T10:00:00-05:00",
        startTimeZone: "America/New_York",
        lengthInMinutes: 30,
        candidate: { name: "Ada", email: sender.toUpperCase(), timeZone: "America/New_York" },
        interviewer: input.interviewer,
      }),
    ).rejects.toThrow(providerId);
    // An unopened Gmail original identifies the exact read and mailbox, including when
    // the provider ID is already known but the original read is still missing.
    const openedLater = { ...original, id: gmail.id + ":unopened", providerMessageId: "unopened" };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: input.roleId,
      emails: [openedLater],
      observedAt: new Date(),
    });
    await expect(prepare("unopened", sender, undefined, gmail.id)).rejects.toThrow(
      JSON.stringify({
        sourceId: gmail.id,
        providerMessageId: "unopened",
        sourceRead: { provider: "gmail", tool: "get_message", arguments: { messageId: "unopened" } },
      }),
    );
    await expect(prepare(providerId, sender, undefined, calendarId)).rejects.toThrow("No authorized read");
    expect((await prepare(providerId, sender, undefined, gmail.id)).originalEmail?.sourceId).toBe(gmail.id);
    await expect(prepare(providerId, "alex@example.test")).rejects.toThrow();
    await expect(prepare(providerId, sender, "email:alex@example.test")).rejects.toThrow();
    expect((await prepare(providerId)).candidate.email).toBe(sender);
    const key = "linkedin:/in/ada-example";
    const sentId = "reviewed-outreach";
    await prisma.recruitingCandidate.create({ data: { roleId: input.roleId, candidateKey: key } });
    await prisma.externalEffect.create({
      data: {
        spaceId: actor.spaceId, runId, kind: `mcp__${gmail.slug}__send_message`,
        idempotencyKey: randomUUID(), status: "completed",
        request: { mailbox, emails: [{ to: [sender] }], candidateBindings: {
          [sender]: { roleId: input.roleId, sourceId: gmail.id, candidateKey: key, name: "Ada" },
        } },
        result: { emails: [{ to: sender, status: "sent", result: { structuredContent: {
          sent: true, from: mailbox, to: sender, messageId: sentId, threadId: thread,
        } } }] },
      },
    });
    await expect(prepare(providerId, sender, key)).rejects.toThrow();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: input.roleId, observedAt: new Date(),
      emails: [{ ...original, id: gmail.id + ":" + sentId, providerMessageId: sentId,
        sender: mailbox, recipients: [sender], direction: "sent" }],
    });
    await expect(prepare(providerId, sender, "linkedin:/in/other-person")).rejects.toThrow();
    const unrelated = { ...row, id: "other-incoming", threadId: "another-thread" };
    await effect(gmail.id, "get_message", { messageId: unrelated.id }, unrelated);
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: input.roleId, observedAt: new Date(),
      emails: [{ ...original, id: gmail.id + ":" + unrelated.id,
        providerMessageId: unrelated.id, providerThreadId: unrelated.threadId }],
    });
    await expect(prepare(unrelated.id, sender, key)).rejects.toThrow("not verified on this Gmail conversation");
    const plan = await prepare(providerId, sender, key);
    expect(plan.originalEmail).toMatchObject({
      providerMessageId: providerId,
      providerThreadId: thread,
      eaccount: mailbox,
      sender,
      sourceId: gmail.id,
      savedRead: { effectId: read.id },
    });
    expect(plan.candidate.email).toBe(sender);
    await effect(
      gmail.id,
      "get_message",
      { messageId: providerId, messageFormat: "FULL_CONTENT" },
      row,
    );
    expect((await prepare(providerId, sender, key)).id).toBe(plan.id);
    expect(
      (
        await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
          threadId: input.threadId,
          planId: plan.id,
        })
      ).originalEmail,
    ).toEqual(plan.originalEmail);
    const booking = await effect(calendarId, "create_event", googleEventArguments(plan));
    const bind = (operation: "book" | "confirm", effectId: string) =>
      bindRecruitingSchedulingOperation(prisma, actor, {
        threadId: input.threadId,
        planId: plan.id,
        operation,
        effectId,
      });
    await bind("book", booking.id);
    const event = calendarEvent(plan);
    await prisma.externalEffect.update({
      where: { id: booking.id },
      data: { status: "completed", result: { structuredContent: event } },
    });
    await effect(calendarId, "get_event", { eventId: event.id }, { ...event });
    const args = {
      to: [sender],
      replyThreadId: thread,
      subject: row.subject,
      body: "Your interview is confirmed.",
    };
    for (const wrong of [
      { ...args, to: ["alex@example.test"] },
      { ...args, replyThreadId: "another-thread" },
      { ...args, bcc: ["alex@example.test"] },
    ]) {
      const attempt = await effect(gmail.id, "send_message", wrong);
      await expect(bind("confirm", attempt.id)).rejects.toThrow();
    }
    const confirmation = await effect(gmail.id, "send_message", args);
    await bind("confirm", confirmation.id);
    await prisma.externalEffect.update({
      where: { id: confirmation.id },
      data: {
        status: "completed",
        result: {
          structuredContent: {
            sent: true,
            to: sender,
            from: mailbox,
            subject: row.subject,
            threadId: thread,
            messageId: "sent-confirmation",
          },
        },
      },
    });
    const verified = await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
      threadId: input.threadId,
      planId: plan.id,
    });
    expect(verified).toMatchObject({
      bookingStatus: "completed",
      confirmationStatus: "completed",
      confirmationEffectId: confirmation.id,
    });
    await expect(
      bind("confirm", (await effect(gmail.id, "send_message", args)).id),
    ).rejects.toThrow();
    await prisma.botMcpServer.update({
      where: { id: assignment.id },
      data: { allowedTools: ["send_message"] },
    });
    await expect(prepare(providerId)).rejects.toThrow();
  });

  it.each(["owner", "role", "source", "mailbox", "thread", "candidate"])(
    "rejects substituted %s evidence without creating a plan",
    async (field) => {
      const changed = structuredClone(input);
      const caller = { ...actor };
      if (field === "owner") caller.userId = "different-owner";
      if (field === "role") changed.roleId = "different-role";
      if (field === "source") changed.originalEmail.sourceId = calendarId;
      if (field === "mailbox") changed.originalEmail.eaccount = "different@example.test";
      if (field === "thread") changed.originalEmail.providerThreadId = "different-thread";
      if (field === "candidate") changed.candidate.email = "different@example.test";
      const before = await prisma.externalEffect.count({
        where: { spaceId: actor.spaceId, kind: "recruiting_scheduling_plan" },
      });
      await expect(createRecruitingSchedulingPlan(prisma, caller, changed)).rejects.toThrow();
      expect(
        await prisma.externalEffect.count({
          where: { spaceId: actor.spaceId, kind: "recruiting_scheduling_plan" },
        }),
      ).toBe(before);
    },
  );
  // Gate 11-28, schedule-interview: the hiring manager was unknown and the candidate was
  // invited as their own interviewer.
  it("refuses a plan that gives the candidate's own address as the interviewer", async () => {
    const changed = structuredClone(input);
    changed.interviewer.email = changed.candidate.email.toUpperCase();
    await expect(createRecruitingSchedulingPlan(prisma, actor, changed)).rejects.toThrow(
      "candidate's own address",
    );
  });
  const booking = () => ({
    threadId: input.threadId,
    runId,
    calendar: { sourceId: calendarId, sourceRevision: 1 },
    interviewer: input.interviewer,
    lengthInMinutes: 30,
  });
  const writer = {
    candidateKey: "candidate@example.test",
    name: "Candidate",
    timeZone: "America/New_York",
  };
  it("persists a hosting interviewer separately from the invited candidate", async () => {
    const plan = await prepareRecruitingSchedulingPlan(prisma, actor, {
      ...booking(),
      emailId: "original-email",
      candidate: writer,
      interviewerIsOrganizer: true,
      startTimeZone: "America/New_York",
      start: "2026-12-08T10:00:00-05:00",
    });
    const reopened = await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
      threadId: input.threadId,
      planId: plan.id,
    });
    expect(reopened.interviewerIsOrganizer).toBe(true);
    expect(googleEventArguments(reopened).attendees).toEqual([
      { email: reopened.candidate.email, displayName: reopened.candidate.name },
    ]);
  });
  it("prepares a plan from the conversation's own mail read", async () => {
    const plan = await prepareRecruitingSchedulingPlan(prisma, actor, {
      ...booking(),
      emailId: "original-email",
      candidate: writer,
      start: "2026-11-01T06:30:00.000Z",
    });
    const { availabilityEffectId: _, ...calendar } = input.calendar;
    expect(plan.calendar).toEqual({
      ...calendar,
      start: new Date(calendar.start).toISOString(),
      end: new Date(calendar.end).toISOString(),
    });
    expect(plan.candidate.email).toBe("candidate@example.test");
    expect(plan.originalEmail!.savedRead).toEqual(input.originalEmail.savedRead);
    await expect(
      prepareRecruitingSchedulingPlan(prisma, actor, {
        ...booking(),
        emailId: "never-read",
        candidate: writer,
        start: "2026-11-01T06:30:00Z",
      }),
    ).rejects.toThrow(/candidate's email/);
  });
  it("uses this candidate's own mail to resolve a repeated time in their stated zone", async () => {
    const emailId = "fall-choice";
    await effect(
      mailId,
      "get_email",
      { id: emailId },
      {
        id: emailId,
        thread_id: "original-thread",
        eaccount: "recruiter@example.test",
        from_address_email: "candidate@example.test",
        body: { html: "<p>I can make <b>1:30 AM EST</b> on November 7.</p>" },
      },
    );
    const prepare = {
      ...booking(),
      candidate: writer,
      emailId,
      startTimeZone: "America/New_York",
      start: "2027-11-07T01:30:00-05:00",
    };
    const clockChoice = {
      source: "candidate_email" as const,
      quote: "1:30 AM EST",
    };
    await expect(prepareRecruitingSchedulingPlan(prisma, actor, prepare)).rejects.toThrow(
      "occurs twice",
    );
    await expect(
      prepareRecruitingSchedulingPlan(prisma, actor, {
        ...prepare,
        emailId: "original-email",
        clockChoice,
      }),
    ).rejects.toThrow("occurs twice");
    const plan = await prepareRecruitingSchedulingPlan(prisma, actor, {
      ...prepare,
      clockChoice,
    });
    expect(plan.calendar.start).toBe("2027-11-07T06:30:00.000Z");
    expect(plan.clockChoice).toEqual({ ...clockChoice, sourceId: emailId });
    expect(plan.bookingEffectId).toBeNull();
  });
  it("binds a free-text occurrence answer to the question about this candidate", async () => {
    const email = "candidate@example.test";
    const other = "another@example.test";
    const question = await prisma.message.create({
      data: {
        threadId: identity.threadId,
        seq: 5000,
        role: "bot",
        blocks: [
          {
            kind: "ask",
            text: `Which occurrence for ${email}?`,
            answer: "拨慢后的那一次。",
            actions: [
              { id: "choice-1", label: "First · 2027-11-07T01:30 EDT (UTC-04:00)" },
              { id: "choice-2", label: "Second · 2027-11-07T01:30 EST (UTC-05:00)" },
            ],
          },
        ],
      },
    });
    const quote = "拨慢后的那一次。";
    const answer = await prisma.message.create({
      data: {
        threadId: identity.threadId,
        seq: 5001,
        role: "user",
        replyToMessageId: question.id,
        blocks: [{ kind: "text", text: quote }],
      },
    });
    const replyRun = await run("completed");
    await prisma.run.update({ where: { id: replyRun.id }, data: { sourceMessageId: answer.id } });
    const prepare = (address: string) =>
      prepareRecruitingSchedulingPlan(prisma, actor, {
        ...booking(),
        runId: replyRun.id,
        candidate: { ...writer, candidateKey: address, email: address },
        startTimeZone: "America/New_York",
        start: "2027-11-07T01:30:00-05:00",
        clockChoice: { source: "recruiter_message", quote },
      });
    await expect(prepare(other)).rejects.toThrow("did not identify this candidate");
    expect((await prepare(email)).clockChoice).toEqual({
      source: "recruiter_message",
      sourceId: answer.id,
      quote,
    });
  });
  // Plan appendix 5 row 20 and E21: the recruiter's "next Thursday at 3pm" reached no card
  // unless a free-time read happened to list that exact slot; it books that date in their zone.
  it("prepares the agreed time without a free-time read that offered it", async () => {
    const plan = await prepareRecruitingSchedulingPlan(prisma, actor, {
      ...booking(),
      interviewer: { ...input.interviewer, timeZone: "America/New_York" },
      emailId: "original-email",
      candidate: writer,
      start: "2026-12-03T15:00:00-05:00",
    });
    expect(plan.calendar).toEqual({
      provider: "google_calendar",
      sourceId: calendarId,
      sourceRevision: 1,
      start: "2026-12-03T20:00:00.000Z",
      end: "2026-12-03T20:30:00.000Z",
      lengthInMinutes: 30,
    });
    expect(googleEventArguments(plan)).toMatchObject({
      startTime: "2026-12-03T20:00:00.000Z",
      timeZone: "America/New_York",
    });
  });
  it("prepares a plan for a person the recruiter named only by address", async () => {
    const person = {
      email: "typed@example.test",
      name: "Typed Person",
      timeZone: "America/New_York",
    };
    const prepare = (candidate: Record<string, string>) =>
      prepareRecruitingSchedulingPlan(prisma, actor, {
        ...booking(),
        candidate: candidate as never,
        start: "2026-11-01T06:30:00.000Z",
      });
    const plan = await prepare(person);
    expect(plan.originalEmail).toBeNull();
    expect(plan.mailRead).toBeNull();
    expect(plan.candidate.email).toBe("typed@example.test");
    const { availabilityEffectId: _, ...calendar } = input.calendar;
    expect(plan.calendar).toEqual({
      ...calendar,
      start: new Date(calendar.start).toISOString(),
      end: new Date(calendar.end).toISOString(),
    });
    const { email: __, ...nameless } = person;
    await expect(prepare(nameless)).rejects.toThrow(/candidate.email/);
  });
  it("prepares nothing on a calendar the bot may not book on", async () => {
    await prisma.botMcpServer.updateMany({
      where: { botId: identity.botId, serverId: calendarId },
      data: { allowAllTools: false, allowedTools: ["suggest_time"] },
    });
    try {
      await expect(
        prepareRecruitingSchedulingPlan(prisma, actor, {
          ...booking(),
          emailId: "original-email",
          candidate: writer,
          start: "2026-11-05T06:30:00Z",
        }),
      ).rejects.toThrow();
    } finally {
      await prisma.botMcpServer.updateMany({
        where: { botId: identity.botId },
        data: { allowAllTools: true },
      });
    }
  });
  // 11-27 play: a second Google plan for the same candidate and time failed on every booking
  // ("Approval arguments must contain only JSON values"): Google plans have no event type.
  it("replaces an unanswered Google booking with a newer plan's", async () => {
    const google = await prisma.mcpServer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        slug: "google-calendar",
        name: "Google Calendar",
        transport: "http",
        endpoint: "https://calendarmcp.googleapis.com/mcp/v1",
      },
    });
    const made: string[] = [];
    try {
      await prisma.botMcpServer.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          serverId: google.id,
          botId: identity.botId,
          allowAllTools: true,
        },
      });
      const start = new Date(input.calendar.start).toISOString();
      const end = new Date(input.calendar.end).toISOString();
      const free = await effect(
        google.id,
        "suggest_time",
        { startTime: start, endTime: end, durationMinutes: 30 },
        { timeSlots: [{ start: { dateTime: start }, end: { dateTime: end } }] },
      );
      made.push(free.id);
      const calendar = {
        provider: "google_calendar" as const,
        sourceId: google.id,
        sourceRevision: 1,
        availabilityEffectId: free.id,
        start,
        end,
        lengthInMinutes: 30,
      };
      const book = async (interviewer: typeof input.interviewer) => {
        const plan = await createRecruitingSchedulingPlan(prisma, actor, {
          ...input,
          calendar,
          interviewer,
        });
        const created = await effect(google.id, "create_event", googleEventArguments(plan));
        made.push(plan.id, created.id);
        await bindRecruitingSchedulingOperation(prisma, actor, {
          threadId: input.threadId,
          planId: plan.id,
          operation: "book",
          effectId: created.id,
        });
        return created;
      };
      const first = await book(input.interviewer);
      await book({ name: "Priya", email: "priya@example.test", timeZone: "America/Chicago" });
      expect(
        (await prisma.externalEffect.findUniqueOrThrow({ where: { id: first.id } })).status,
      ).toBe("denied");
    } finally {
      // Later tests read the conversation's newest calendar read; this one's calendar is gone.
      await prisma.externalEffect.deleteMany({ where: { id: { in: made } } });
      await prisma.botMcpServer.deleteMany({ where: { serverId: google.id } });
      await prisma.mcpServer.delete({ where: { id: google.id } });
    }
  });
  it("accepts a local Instantly mail read under the official server's narrow grant", async () => {
    await prisma.botMcpServer.updateMany({
      where: { botId: identity.botId, serverId: mailId },
      data: { allowAllTools: false, allowedTools: ["get_email", "list_emails"] },
    });
    await prisma.botMcpServer.updateMany({
      where: { botId: identity.botId, serverId: calendarId },
      data: {
        allowAllTools: false,
        allowedTools: ["suggest_time", "create_event", "get_event"],
      },
    });
    try {
      await effect(
        mailId,
        "native_instantly_get_email",
        { id: "native-email" },
        {
          id: "native-email",
          thread_id: "original-thread",
          eaccount: "recruiter@example.test",
          from_address_email: "candidate@example.test",
        },
      );
      const plan = await prepareRecruitingSchedulingPlan(prisma, actor, {
        ...booking(),
        emailId: "native-email",
        candidate: writer,
        start: "2026-11-01T06:30:00Z",
      });
      expect(plan.originalEmail!.providerMessageId).toBe("native-email");
    } finally {
      await prisma.botMcpServer.updateMany({
        where: { botId: identity.botId },
        data: { allowAllTools: true },
      });
    }
  });
  it("claims one booking across different runs and preserves the same binding on retry", async () => {
    const plan = await createRecruitingSchedulingPlan(prisma, actor, input);
    const args = googleEventArguments(plan);
    const first = await effect(calendarId, "create_event", args);
    const second = await effect(
      calendarId,
      "create_event",
      args,
      undefined,
      (await run("completed")).id,
    );
    const bind = (effectId: string) =>
      bindRecruitingSchedulingOperation(prisma, actor, {
        threadId: input.threadId,
        planId: plan.id,
        operation: "book",
        effectId,
      });
    const outcomes = await Promise.allSettled([bind(first.id), bind(second.id)]);
    expect(outcomes.filter((value) => value.status === "fulfilled")).toHaveLength(1);
    const saved = await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
      threadId: input.threadId,
      planId: plan.id,
    });
    expect([first.id, second.id]).toContain(saved.bookingEffectId);
    expect((await bind(saved.bookingEffectId!)).bookingEffectId).toBe(saved.bookingEffectId);
    await prisma.externalEffect.update({
      where: { id: saved.bookingEffectId! },
      data: { status: "uncertain", result: { uncertain: true } },
    });
    await expect(bind(saved.bookingEffectId === first.id ? second.id : first.id)).rejects.toThrow();
  });
  it("rejects evidence from a previous role epoch even on the same actor and thread", async () => {
    await prisma.run.update({
      where: { id: runId },
      data: { initialRecruitingRoleRevisionId: null },
    });
    try {
      await expect(createRecruitingSchedulingPlan(prisma, actor, input)).rejects.toThrow();
    } finally {
      await prisma.run.update({
        where: { id: runId },
        data: { initialRecruitingRoleRevisionId: revisionId },
      });
    }
  });
  it("rejects a disabled source and a revoked membership on existing plan reads", async () => {
    const plan = await createRecruitingSchedulingPlan(prisma, actor, input);
    await prisma.mcpServer.update({ where: { id: calendarId }, data: { enabled: false } });
    try {
      await expect(
        loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
          threadId: input.threadId,
          planId: plan.id,
        }),
      ).rejects.toThrow();
    } finally {
      await prisma.mcpServer.update({ where: { id: calendarId }, data: { enabled: true } });
    }
    const member = await prisma.spaceMember.findFirstOrThrow({
      where: { spaceId: actor.spaceId, userId: actor.userId },
    });
    await prisma.spaceMember.delete({ where: { id: member.id } });
    try {
      await expect(
        loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
          threadId: input.threadId,
          planId: plan.id,
        }),
      ).rejects.toThrow();
    } finally {
      await prisma.spaceMember.create({ data: member });
    }
  });
  it("binds one exact-thread confirmation after verified booking readback and never substitutes another mailbox", async () => {
    const start = "2026-11-02T06:30:00Z",
      end = "2026-11-02T07:00:00Z";
    const available = await freeTime(start, end);
    const confirmationInput = {
      ...input,
      calendar: { ...input.calendar, start, end, availabilityEffectId: available.id },
    };
    const plan = await createRecruitingSchedulingPlan(prisma, actor, {
      ...confirmationInput,
      interviewer: { ...confirmationInput.interviewer, name: "Confirmation test" },
      requests: { guests: ["panel@example.test"], notes: "" },
    });
    const booking = await effect(calendarId, "create_event", googleEventArguments(plan));
    await bindRecruitingSchedulingOperation(prisma, actor, {
      threadId: confirmationInput.threadId,
      planId: plan.id,
      operation: "book",
      effectId: booking.id,
    });
    const event = calendarEvent(plan);
    const organizer = { email: "organizer@example.test", organizer: true };
    const booked = {
      ...event,
      organizer,
      attendees: [...event.attendees, { email: "panel@example.test" }, organizer],
    };
    await prisma.externalEffect.update({
      where: { id: booking.id },
      data: { status: "completed", result: { structuredContent: booked } },
    });
    const args = {
      reply_to_uuid: "original-email",
      eaccount: "recruiter@example.test",
      body: { text: "Confirmed" },
    };
    const first = await effect(mailId, "native_instantly_reply_to_email", args);
    const second = await effect(
      mailId,
      "native_instantly_reply_to_email",
      args,
      undefined,
      (await run("completed")).id,
    );
    const bind = (effectId: string) =>
      bindRecruitingSchedulingOperation(prisma, actor, {
        threadId: confirmationInput.threadId,
        planId: plan.id,
        operation: "confirm",
        effectId,
      });
    const prepareConfirmationCard = () =>
      loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
        threadId: confirmationInput.threadId,
        planId: plan.id,
        forConfirmation: true,
      });
    await expect(prepareConfirmationCard()).rejects.toThrow("get_event");
    await expect(bind(first.id)).rejects.toThrow();
    await effect(calendarId, "get_event", { eventId: booked.id }, booked);
    expect((await prepareConfirmationCard()).id).toBe(plan.id);
    const wrong = await effect(mailId, "native_instantly_reply_to_email", {
      ...args,
      eaccount: "wrong@example.test",
    });
    await expect(bind(wrong.id)).rejects.toThrow();
    const outcomes = await Promise.allSettled([bind(first.id), bind(second.id)]);
    expect(outcomes.filter((value) => value.status === "fulfilled")).toHaveLength(1);
    const saved = await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
      threadId: confirmationInput.threadId,
      planId: plan.id,
    });
    expect(saved.bookingEffectId).toBe(booking.id);
    expect([first.id, second.id]).toContain(saved.confirmationEffectId);
    expect((await bind(saved.confirmationEffectId!)).confirmationEffectId).toBe(
      saved.confirmationEffectId,
    );

    const read = () =>
      loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
        threadId: confirmationInput.threadId,
        planId: plan.id,
      });
    for (const [result, expected] of [
      [{ status: "error", message: "Synthetic failure" }, "failed"],
      [{ ...booked, attendees: [] }, "uncertain"],
      [event, "uncertain"],
      [{ ...booked, attendeesOmitted: true }, "uncertain"],
      [
        { ...booked, attendees: [...booked.attendees, { email: "someone-else@example.test" }] },
        "uncertain",
      ],
    ] as const) {
      await prisma.externalEffect.update({
        where: { id: booking.id },
        data: { status: "completed", result: { structuredContent: result } },
      });
      expect((await read()).bookingStatus).toBe(expected);
    }
    await prisma.externalEffect.update({
      where: { id: booking.id },
      data: { status: "completed", result: { structuredContent: booked } },
    });
    expect(await read()).toMatchObject({ bookingStatus: "completed", bookingEventId: booked.id });
    const sentId = randomUUID();
    await prisma.externalEffect.update({
      where: { id: saved.confirmationEffectId! },
      data: { status: "completed", result: { structuredContent: { id: sentId } } },
    });
    expect((await read()).confirmationStatus).toBe("uncertain");
    await effect(
      mailId,
      "get_email",
      { id: sentId },
      {
        id: sentId,
        thread_id: "original-thread",
        reply_to_uuid: "original-email",
        eaccount: "recruiter@example.test",
        from_address_email: "recruiter@example.test",
        to_address_email_list: input.candidate.email,
        ue_type: 3,
        timestamp_email: new Date().toISOString(),
        body: { text: "Confirmed" },
      },
    );
    expect((await read()).confirmationStatus).toBe("completed");
    await prisma.externalEffect.update({
      where: { id: saved.confirmationEffectId! },
      data: { status: "uncertain", result: { uncertain: true } },
    });
    await expect(
      bind(saved.confirmationEffectId === first.id ? second.id : first.id),
    ).rejects.toThrow();
  });
  it("rejects a replaced mail source epoch even when the retained read is rewritten to the new epoch", async () => {
    const plan = await createRecruitingSchedulingPlan(prisma, actor, input);
    const id = input.originalEmail.savedRead!.effectId;
    const mail = await prisma.externalEffect.findUniqueOrThrow({ where: { id } });
    const changed = structuredClone(mail.request) as unknown as [
      string,
      string,
      { route: { resourceRevision: number } },
    ];
    changed[2].route.resourceRevision = 2;
    await prisma.mcpServer.update({ where: { id: mailId }, data: { revision: 2 } });
    await prisma.externalEffect.update({
      where: { id },
      data: { request: changed as Prisma.InputJsonValue },
    });
    try {
      await expect(
        loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
          threadId: input.threadId,
          planId: plan.id,
        }),
      ).rejects.toThrow();
    } finally {
      await prisma.mcpServer.update({ where: { id: mailId }, data: { revision: 1 } });
      await prisma.externalEffect.update({
        where: { id },
        data: { request: mail.request as Prisma.InputJsonValue },
      });
    }
  });
  async function legacyFixture() {
    if ((await prisma.bot.count({ where: { spaceId: actor.spaceId, userId: actor.userId } })) < 2)
      await prisma.bot.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          name: "Second assistant",
          color: "blue",
        },
      });
    const server = await prisma.mcpServer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        slug: `legacy-${randomUUID()}`,
        name: "Legacy CRM",
        transport: "http",
      },
    });
    const botIds = (
      await prisma.bot.findMany({
        where: { spaceId: actor.spaceId, userId: actor.userId },
        select: { id: true },
      })
    ).map((bot) => bot.id);
    await prisma.botMcpServer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        serverId: server.id,
        botId: identity.botId,
        allowAllTools: true,
      },
    });
    const target = {
      mcpServerId: server.id,
      serverRevision: 1,
      organizationId: randomUUID(),
      crmRoleId: randomUUID(),
      crmClientId: randomUUID(),
      clientLabel: "Client",
      roleLabel: "Legacy role",
    };
    const opened = await openVerifiedRecruitingCrmWorkspace(prisma, actor, {
      target,
      verifiedBotId: identity.botId,
      botIds,
      roleText: "Existing synthetic role",
    });
    const role = await prisma.recruitingRole.findUniqueOrThrow({ where: { id: opened.roleId } });
    const candidateId = randomUUID(),
      campaignId = randomUUID();
    const projectionScope = {
      spaceId: actor.spaceId,
      userId: actor.userId,
      mcpServerId: server.id,
      organizationId: target.organizationId,
    };
    const projected = await prisma.recruitingCrmRole.create({
      data: {
        ...projectionScope,
        crmRoleId: target.crmRoleId,
        clientId: target.crmClientId,
        clientLabel: target.clientLabel,
        roleLabel: target.roleLabel,
        syncedAt: new Date(),
      },
    });
    const contact = await prisma.recruitingCrmContact.create({
      data: {
        ...projectionScope,
        crmCandidateId: candidateId,
        name: "Candidate",
        email: input.candidate.email,
        contactStatus: "unknown",
        outreachStatus: "unknown",
        clientLabel: target.clientLabel,
        roleLabel: target.roleLabel,
        syncedAt: new Date(),
      },
    });
    await prisma.recruitingCrmRoleContact.create({
      data: { roleId: projected.id, contactId: contact.id, syncedAt: new Date() },
    });
    const execution = await prisma.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: identity.botId,
        threadId: opened.threadId,
        status: "running",
        trigger: "user",
        initialRecruitingRoleRevisionId: role.currentRevisionId,
      },
    });
    const providerMessageId = randomUUID(),
      providerThreadId = randomUUID();
    await prisma.recruitingCrmMessage.create({
      data: {
        ...projectionScope,
        crmMessageId: providerMessageId,
        crmCandidateId: candidateId,
        crmRoleId: target.crmRoleId,
        threadId: providerThreadId,
        direction: "received",
        sender: input.candidate.email,
        recipients: ["recruiter@example.test"],
        syncedAt: new Date(),
      },
    });
    const email = {
      id: providerMessageId,
      thread_id: providerThreadId,
      eaccount: "recruiter@example.test",
      campaign_id: campaignId,
      from_address_email: input.candidate.email,
    };
    const mail = await effect(mailId, "get_email", { id: providerMessageId }, email, execution.id);
    const availability = await freeTime(input.calendar.start, input.calendar.end, execution.id);
    const legacy: EmailPlanInput = {
      ...structuredClone(input),
      threadId: opened.threadId,
      roleId: opened.roleId,
      expectedRoleRevision: role.revision,
      candidate: { ...input.candidate, candidateKey: candidateId },
      calendar: { ...input.calendar, availabilityEffectId: availability.id },
      originalEmail: {
        ...input.originalEmail,
        threadId: opened.threadId,
        roleId: opened.roleId,
        sourceId: server.id,
        savedRead: null,
        providerMessageId,
        providerThreadId,
        campaignId,
        crm: {
          serverRevision: 1,
          organizationId: target.organizationId,
          crmRoleId: target.crmRoleId,
          candidateId,
          threadId: providerThreadId,
          campaignId,
          direction: "received",
          eaccount: "recruiter@example.test",
        },
      },
    };
    return { legacy, server, mail, email, execution, target };
  }
  it("adopts one exact native mail read for a legacy CRM attachment without earlier chat", async () => {
    const f = await legacyFixture();
    expect(await prisma.message.count({ where: { threadId: f.legacy.threadId } })).toBe(0);
    expect(f.legacy.originalEmail.savedRead).toBeNull();
    expect(f.legacy.originalEmail.sourceId).not.toBe(mailId);
    const plan = await createRecruitingSchedulingPlan(prisma, actor, f.legacy);
    expect(plan.originalEmail!.providerMessageId).toBe(f.email.id);
    expect(plan.originalEmail!.providerThreadId).toBe(f.email.thread_id);
    expect(plan.originalEmail!.eaccount).toBe(f.email.eaccount);
    expect(plan.originalEmail!.sourceId).toBe(f.server.id);
    expect(plan.originalEmail!.savedRead).toBeNull();
    expect(plan.mailSourceId).toBe(mailId);
    expect(plan.mailRead!.effectId).toBe(f.mail.id);
    expect(plan.mailRead!.messageId).toBeNull();
  });
  it.each(["organization", "campaign", "missing-message", "mailbox"])(
    "rejects a foreign legacy %s without adopting the native read",
    async (field) => {
      const f = await legacyFixture();
      if (field === "organization") f.legacy.originalEmail.crm!.organizationId = randomUUID();
      else if (field === "missing-message")
        await prisma.recruitingCrmMessage.deleteMany({ where: { mcpServerId: f.server.id } });
      else if (field === "mailbox") {
        f.legacy.originalEmail.eaccount = "foreign@example.test";
        f.legacy.originalEmail.crm!.eaccount = "foreign@example.test";
      } else {
        f.legacy.originalEmail.campaignId = randomUUID();
        f.legacy.originalEmail.crm!.campaignId = f.legacy.originalEmail.campaignId;
      }
      await expect(createRecruitingSchedulingPlan(prisma, actor, f.legacy)).rejects.toThrow();
      expect(
        await prisma.externalEffect.count({
          where: { runId: f.execution.id, kind: "recruiting_scheduling_plan" },
        }),
      ).toBe(0);
    },
  );
  it("rejects two equally matching native mail sources instead of choosing one", async () => {
    const f = await legacyFixture();
    const second = await prisma.mcpServer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        slug: `mail-${randomUUID()}`,
        name: "Second mailbox source",
        transport: "http",
        endpoint: "https://second.example.test/mcp",
      },
    });
    await prisma.botMcpServer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        serverId: second.id,
        botId: identity.botId,
        allowAllTools: true,
      },
    });
    await effect(second.id, "get_email", { id: f.email.id }, f.email, f.execution.id);
    await expect(createRecruitingSchedulingPlan(prisma, actor, f.legacy)).rejects.toThrow();
  });
  it("does not bypass an uncertain booking by creating a cosmetically changed plan", async () => {
    const plan = await createRecruitingSchedulingPlan(prisma, actor, {
      ...input,
      interviewer: { ...input.interviewer, name: "Renamed interviewer", timeZone: "UTC" },
    });
    const alternate = await effect(
      calendarId,
      "create_event",
      googleEventArguments({ ...plan, interviewer: input.interviewer }),
      undefined,
      (await run("completed")).id,
    );
    await expect(
      bindRecruitingSchedulingOperation(prisma, actor, {
        threadId: input.threadId,
        planId: plan.id,
        operation: "book",
        effectId: alternate.id,
      }),
    ).rejects.toThrow();
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: alternate.id } })).status,
    ).toBe("intended");
  });
  it("rejects changed request bytes on a previously bound execution", async () => {
    const plan = await createRecruitingSchedulingPlan(prisma, actor, input);
    const id = plan.bookingEffectId!;
    const original = await prisma.externalEffect.findUniqueOrThrow({ where: { id } });
    const changed = structuredClone(original.request) as unknown as [
      string,
      string,
      { args: Record<string, unknown> },
    ];
    changed[2].args.metadata = { changedAfterBinding: true };
    await prisma.externalEffect.update({
      where: { id },
      data: { request: changed as Prisma.InputJsonValue },
    });
    try {
      await expect(
        bindRecruitingSchedulingOperation(prisma, actor, {
          threadId: input.threadId,
          planId: plan.id,
          operation: "book",
          effectId: id,
        }),
      ).rejects.toThrow();
    } finally {
      await prisma.externalEffect.update({
        where: { id },
        data: { request: original.request as Prisma.InputJsonValue },
      });
    }
  });
  it("resolves a native LinkedIn candidate through the existing campaign mapping without CRM import", async () => {
    const candidateKey = "https://www.linkedin.com/in/synthetic-candidate";
    await prisma.recruitingCandidate.create({ data: { roleId: input.roleId, candidateKey } });
    const campaignId = randomUUID(),
      leadId = randomUUID();
    const mapping = await createRoleCampaign(
      prisma,
      {
        key: roleCampaignKey(mailId, input.roleId),
        spaceId: actor.spaceId,
        userId: actor.userId,
        roleId: input.roleId,
        mcpServerId: mailId,
        runId,
        link: "own",
      },
      {
        campaignId,
        eaccount: "recruiter@example.test",
        leads: { [candidateKey]: { leadId, email: input.candidate.email } },
      },
    );
    const mail = await effect(
      mailId,
      "get_email",
      { id: "linkedin-email" },
      {
        id: "linkedin-email",
        thread_id: "linkedin-thread",
        eaccount: "recruiter@example.test",
        from_address_email: input.candidate.email,
        campaign_id: campaignId,
        lead: input.candidate.email.toUpperCase(),
        lead_id: leadId,
      },
    );
    const linked = {
      ...input,
      candidate: { ...input.candidate, candidateKey },
      originalEmail: {
        ...input.originalEmail,
        providerMessageId: "linkedin-email",
        providerThreadId: "linkedin-thread",
        campaignId,
        savedRead: { ...input.originalEmail.savedRead!, effectId: mail.id },
      },
    };
    expect(
      (await createRecruitingSchedulingPlan(prisma, actor, linked)).candidate.candidateKey,
    ).toBe(candidateKey);
    await prisma.recruitingCandidate.create({
      data: { roleId: input.roleId, candidateKey: "https://www.linkedin.com/in/unmapped" },
    });
    await expect(
      createRecruitingSchedulingPlan(prisma, actor, {
        ...linked,
        candidate: { ...linked.candidate, candidateKey: "https://www.linkedin.com/in/unmapped" },
      }),
    ).rejects.toThrow();
    await prisma.recruitingRoleCampaign.update({
      where: { id: mapping.id },
      data: { campaignId: randomUUID() },
    });
    await expect(createRecruitingSchedulingPlan(prisma, actor, linked)).rejects.toThrow();
  });
  let staleCase = 0;
  const link = "https://us02web.zoom.us/j/81234567890?pwd=guest";
  const externalMeeting = { provider: "zoom" as const, sourceId: "zoom", sourceRevision: 1 };
  const linkedEvent = { location: link, description: `Interview agenda\n\nMeeting link: ${link}` };
  async function staleBookingFixture(meeting?: "meet" | "zoom") {
    const start = `2026-12-${String(++staleCase).padStart(2, "0")}T06:30:00Z`;
    const end = start.replace("06:30", "07:00");
    const availability = await freeTime(start, end);
    const selected = {
      ...input,
      ...(meeting === "meet" && { addGoogleMeetUrl: true as const }),
      ...(meeting === "zoom" && {
        invitationBody: "Interview agenda",
        externalMeeting,
      }),
      calendar: { ...input.calendar, start, end, availabilityEffectId: availability.id },
    };
    const plan = await createRecruitingSchedulingPlan(prisma, actor, selected);
    const booking = await effect(calendarId, "create_event", googleEventArguments(plan));
    await bindRecruitingSchedulingOperation(prisma, actor, {
      threadId: input.threadId,
      planId: plan.id,
      operation: "book",
      effectId: booking.id,
    });
    const booked = calendarEvent(plan, randomUUID());
    await prisma.externalEffect.update({
      where: { id: booking.id },
      data: {
        status: "completed",
        result: meeting === "zoom"
          ? { structuredContent: { ...booked, ...linkedEvent }, bookedMeetingLink: link, externalMeeting }
          : { structuredContent: booked },
        createdAt: new Date(Date.now() - 2000),
        updatedAt: new Date(Date.now() - 1000),
      },
    });
    const read = await effect(calendarId, "get_event", { eventId: booked.id }, booked);
    const reply = await effect(mailId, "native_instantly_reply_to_email", {
      reply_to_uuid: "original-email",
      eaccount: "recruiter@example.test",
      body: { text: "Confirmed" },
    });
    const bind = () =>
      bindRecruitingSchedulingOperation(prisma, actor, {
        threadId: input.threadId,
        planId: plan.id,
        operation: "confirm",
        effectId: reply.id,
      });
    return { plan, booking, booked, read, reply, bind, selected };
  }
  it.each(
    ["delete_event", "update_event"].flatMap((tool) =>
      ["completed", "executing", "uncertain"].map((status) => [tool, status]),
    ),
  )("invalidates earlier read after %s becomes %s", async (tool, status) => {
    const f = await staleBookingFixture();
    const moved = { start: "2027-01-01T06:30:00Z", end: "2027-01-01T07:00:00Z" };
    const changed = await effect(calendarId, tool!, {
      eventId: f.booked.id,
      ...(tool === "update_event" ? { startTime: moved.start, endTime: moved.end } : {}),
    });
    await prisma.externalEffect.update({
      where: { id: changed.id },
      data: {
        status: status!,
        result: {
          structuredContent:
            tool === "delete_event"
              ? { id: f.booked.id, status: "cancelled" }
              : { ...f.booked, start: { dateTime: moved.start }, end: { dateTime: moved.end } },
        },
      },
    });
    await expect(f.bind()).rejects.toThrow();
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: f.reply.id } })).status,
    ).toBe("intended");
    // A later read showing the original time never revives a moved or deleted booking.
    await effect(calendarId, "get_event", { eventId: f.booked.id }, f.booked);
    await expect(f.bind()).rejects.toThrow();
  });
  it.each(["source", "revision", "uid"])(
    "does not invalidate a read for unrelated mutation %s",
    async (dimension) => {
      const f = await staleBookingFixture();
      const changed = await effect(dimension === "source" ? mailId : calendarId, "delete_event", {
        eventId: dimension === "uid" ? "unrelated-event" : f.booked.id,
      });
      const changeRequest = structuredClone(changed.request) as unknown as [
        string,
        string,
        { route: { resourceRevision: number } },
      ];
      if (dimension === "revision") changeRequest[2].route.resourceRevision = 2;
      await prisma.externalEffect.update({
        where: { id: changed.id },
        data: {
          request: changeRequest as Prisma.InputJsonValue,
          status: "completed",
          result: { structuredContent: { id: f.booked.id, status: "cancelled" } },
        },
      });
      expect((await f.bind()).confirmationEffectId).toBe(f.reply.id);
    },
  );
  it.each(["delete_event", "update_event"])(
    "requires a fresh read after a failed %s",
    async (tool) => {
      const f = await staleBookingFixture();
      const mutation = await effect(
        calendarId,
        tool,
        { eventId: f.booked.id },
        { isError: true, message: "Provider rejected change" },
      );
      await expect(f.bind()).rejects.toThrow();
      const fresh = await effect(calendarId, "get_event", { eventId: f.booked.id }, f.booked);
      const observed = await prisma.externalEffect.findUniqueOrThrow({
        where: { id: mutation.id },
      });
      await prisma.externalEffect.update({
        where: { id: fresh.id },
        data: { createdAt: observed.updatedAt },
      });
      await expect(f.bind()).rejects.toThrow();
      await prisma.externalEffect.update({
        where: { id: fresh.id },
        data: { createdAt: new Date(observed.updatedAt.getTime() + 1) },
      });
      expect((await f.bind()).confirmationEffectId).toBe(f.reply.id);
    },
  );
  it("keeps one Meet invitation pending until that event returns a link", async () => {
    const f = await staleBookingFixture("meet");
    const read = () =>
      loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
        threadId: input.threadId,
        planId: f.plan.id,
      });
    const pending = { bookingStatus: "pending", bookingEventId: f.booked.id };
    expect(await read()).toMatchObject(pending);
    // Google's event read carries the link in conferenceData, not conferenceUrl.
    const video = { ...f.booked, conferenceData: { videoEntryPoint: { uri: "https://meet.google.com/abc-defg-hij" } } };
    // Same slot, same guests, wrong booking. Neither the plan nor a reply may use its link.
    await effect(calendarId, "get_event", { eventId: "other" }, { ...video, id: "other" });
    expect(await read()).toMatchObject(pending);
    await expect(f.bind()).rejects.toThrow();
    await effect(calendarId, "get_event", { eventId: f.booked.id }, video);
    expect(await read()).toMatchObject({
      bookingStatus: "completed",
      bookingEventId: f.booked.id,
      bookingEffectId: f.booking.id,
    });
    expect((await f.bind()).confirmationEffectId).toBe(f.reply.id);
    await effect(calendarId, "get_event", { eventId: f.booked.id }, {
      ...video, status: "cancelled",
    });
    expect((await read()).bookingStatus).toBe("cancelled");
  });
  it("checks the booked Zoom link in both fields of the original Google event before confirming", async () => {
    const f = await staleBookingFixture("zoom");
    const status = async () =>
      (await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
        threadId: input.threadId, planId: f.plan.id,
      })).bookingStatus;
    const original = { ...f.booked, ...linkedEvent };
    const changed = link.replace("guest", "other");
    for (const event of [
      { ...original, location: changed },
      { ...original, description: linkedEvent.description.replace(link, changed) },
      { ...original, description: linkedEvent.description.replace("agenda", "changed") },
      { ...original, attendees: [] },
    ]) {
      await effect(calendarId, "get_event", { eventId: original.id }, event);
      expect(await status()).toBe("uncertain");
      await expect(f.bind()).rejects.toThrow();
    }
    await effect(calendarId, "get_event", { eventId: "other" }, { ...original, id: "other" });
    expect(await status()).toBe("uncertain");
    await effect(calendarId, "get_event", { eventId: original.id }, original);
    expect(await status()).toBe("completed");
    expect(await f.bind()).toMatchObject({ verifiedEventId: original.id, bookedMeetingLink: link });
  });
  it("reconciles an uncertain Zoom booking only from its exact link and a later read", async () => {
    const f = await staleBookingFixture("zoom");
    await prisma.externalEffect.update({
      where: { id: f.booking.id },
      data: { status: "uncertain", result: { uncertain: true, bookedMeetingLink: link } },
    });
    const status = async () =>
      (await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
        threadId: input.threadId, planId: f.plan.id,
      })).bookingStatus;
    const wrong = link.replace("guest", "other");
    await effect(calendarId, "get_event", { eventId: "other" }, {
      ...f.booked, id: "other", location: wrong, description: linkedEvent.description.replace(link, wrong),
    });
    expect(await status()).toBe("uncertain");
    await expect(f.bind()).rejects.toThrow();
    await effect(calendarId, "get_event", { eventId: f.booked.id }, { ...f.booked, ...linkedEvent });
    expect(await status()).toBe("completed");
    expect((await f.bind()).verifiedEventId).toBe(f.booked.id);
  });
  it("never confirms a definitively failed booking from a copied calendar entry", async () => {
    const f = await staleBookingFixture("zoom");
    await prisma.externalEffect.update({
      where: { id: f.booking.id },
      data: {
        status: "failed", result: { bookedMeetingLink: link, externalMeeting },
        updatedAt: new Date(Date.now() - 1000),
      },
    });
    await effect(calendarId, "get_event", { eventId: f.booked.id }, { ...f.booked, ...linkedEvent });
    await expect(f.bind()).rejects.toThrow();
  });
  it.each(["completed", "uncertain"])(
    "scopes changes to the account, calendar and original event (%s)",
    async (state) => {
      const f = await staleBookingFixture("zoom");
      const calendar = { sourceId: calendarId, sourceRevision: 1 };
      const read = (eventId = f.booked.id) => readBookedMeeting(prisma, actor, calendar, eventId, link);
      if (state === "uncertain") {
        await prisma.externalEffect.update({
          where: { id: f.booking.id },
          data: { status: state, result: { uncertain: true, bookedMeetingLink: link, externalMeeting } },
        });
        expect(await read()).toBeUndefined();
        await effect(calendarId, "get_event", { eventId: f.booked.id }, { ...f.booked, ...linkedEvent });
      }
      expect(await read()).toEqual(externalMeeting);
      const copied = { ...f.booked, id: randomUUID(), ...linkedEvent };
      await effect(calendarId, "get_event", { eventId: copied.id }, copied);
      expect(await read(copied.id)).toBeUndefined();
      expect(await read()).toEqual(externalMeeting);
      for (const other of [{ ...calendar, sourceId: mailId }, { ...calendar, sourceRevision: 2 }]) {
        expect(await readBookedMeeting(prisma, actor, other, f.booked.id, link)).toBeUndefined();
      }
      expect(await readBookedMeeting(prisma, { ...actor, userId: randomUUID() }, calendar, f.booked.id, link))
        .toBeUndefined();
      expect(await readBookedMeeting(prisma, actor, calendar, f.booked.id, link + "wrong"))
        .toBeUndefined();
    },
  );
  it("allows a fresh Meet approval only for a failed Zoom attempt that never sent an invite", async () => {
    const f = await staleBookingFixture("zoom");
    const { externalMeeting: _, ...selected } = f.selected;
    const fallback = await createRecruitingSchedulingPlan(prisma, actor, {
      ...selected, addGoogleMeetUrl: true,
    });
    const booking = await effect(calendarId, "create_event", googleEventArguments(fallback));
    const bind = () => bindRecruitingSchedulingOperation(prisma, actor, {
      threadId: input.threadId, planId: fallback.id, operation: "book", effectId: booking.id,
    });
    const unsent = { meetingLinkUnavailable: true, sent: false };
    for (const data of [
      { status: "uncertain", result: unsent },
      { status: "failed", result: { sent: false } },
      { status: "failed", result: { meetingLinkUnavailable: true } },
    ]) {
      await prisma.externalEffect.update({ where: { id: f.booking.id }, data });
      await expect(bind()).rejects.toThrow("already have an operation");
    }
    await prisma.externalEffect.update({
      where: { id: f.booking.id }, data: { status: "failed", result: unsent },
    });
    expect((await bind()).bookingEffectId).toBe(booking.id);
    expect((await prisma.externalEffect.findUniqueOrThrow({ where: { id: booking.id } })).status)
      .toBe("intended");
  });
  it("settles an uncertain booking from a later read of its calendar", async () => {
    const f = await staleBookingFixture();
    const uncertain = await prisma.externalEffect.update({
      where: { id: f.booking.id },
      data: { status: "uncertain", result: { uncertain: true } },
    });
    const status = async () =>
      (
        await loadVerifiedRecruitingSchedulingPlan(prisma, actor, {
          threadId: input.threadId,
          planId: f.plan.id,
        })
      ).bookingStatus;
    // A preceding read at the same persisted millisecond cannot establish the booking's outcome.
    await prisma.externalEffect.update({
      where: { id: f.read.id },
      data: { createdAt: uncertain.updatedAt },
    });
    expect(await status()).toBe("uncertain");
    await expect(f.bind()).rejects.toThrow();
    await effect(
      calendarId,
      "list_events",
      { startTime: f.plan.calendar.start, endTime: f.plan.calendar.end },
      { events: [{ ...f.booked, attendees: [] }] },
    );
    expect(await status()).toBe("uncertain");
    await effect(
      calendarId,
      "list_events",
      { startTime: f.plan.calendar.start, endTime: f.plan.calendar.end },
      { events: [f.booked] },
    );
    expect(await status()).toBe("completed");
    await effect(calendarId, "get_event", { eventId: f.booked.id }, f.booked);
    expect((await f.bind()).confirmationEffectId).toBe(f.reply.id);
  });
  it("invalidates old plan after the same owner's mutation from another thread", async () => {
    const f = await staleBookingFixture();
    const bot = await prisma.bot.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: "Other calendar assistant",
        color: "blue",
      },
    });
    await prisma.botMcpServer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: bot.id,
        serverId: calendarId,
        allowAllTools: true,
      },
    });
    const thread = await prisma.thread.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, botId: bot.id },
    });
    const other = await prisma.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        threadId: thread.id,
        botId: bot.id,
        status: "running",
        trigger: "user",
      },
    });
    await effect(
      calendarId,
      "delete_event",
      { eventId: f.booked.id },
      { id: f.booked.id, status: "cancelled" },
      other.id,
    );
    await expect(f.bind()).rejects.toThrow();
  });
  it.each(["completed", "uncertain"])(
    "invalidates a stale read after an attendee change is %s",
    async (status) => {
      const f = await staleBookingFixture();
      const mutation = await effect(calendarId, "update_event", {
        eventId: f.booked.id,
        attendees: [f.plan.candidate.email, f.plan.interviewer.email, "panel@example.test"],
      });
      await prisma.externalEffect.update({
        where: { id: mutation.id },
        data: { status, result: { structuredContent: f.booked } },
      });
      await expect(f.bind()).rejects.toThrow();
      await effect(calendarId, "get_event", { eventId: f.booked.id }, f.booked);
      if (status === "uncertain") await expect(f.bind()).rejects.toThrow();
      else expect((await f.bind()).confirmationEffectId).toBe(f.reply.id);
    },
  );
});
