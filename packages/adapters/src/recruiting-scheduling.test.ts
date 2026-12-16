import { eventMeetingLink, RecruitingSchedulingPlanSchema, SchedulingTimeZoneSchema, zoomMeetingId } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { googleEventMatches } from "@rakazo/db";
import {
  assertSchedulingCall,
  schedulingBookingArguments,
  schedulingPlanHash,
  schedulingPlanReview,
} from "./recruiting-scheduling.js";

function fixture() {
  const plan = RecruitingSchedulingPlanSchema.parse({
    id: "plan",
    createdAt: "2026-10-23T00:00:00Z",
    threadId: "thread",
    roleId: "role",
    roleTitle: "Engineer",
    expectedRoleRevision: 1,
    originalEmail: {
      sourceId: "crm",
      providerMessageId: "message",
      providerThreadId: "conversation",
      campaignId: "campaign",
      eaccount: "host@example.test",
      savedRead: null,
      threadId: "thread",
      roleId: "role",
      emailId: "crm-message",
      sourceName: "CRM",
      sender: "candidate@example.test",
      subject: "Interview",
      date: null,
      snippet: false,
    },
    candidate: {
      candidateKey: "candidate",
      name: "Candidate",
      email: "candidate@example.test",
      timeZone: "America/New_York",
    },
    interviewer: { name: "Host", email: "host@example.test", timeZone: "Europe/London" },
    calendar: {
      provider: "google_calendar",
      sourceId: "calendar",
      sourceRevision: 1,
      start: "2026-11-01T05:30:00Z",
      end: "2026-11-01T06:00:00Z",
      lengthInMinutes: 30,
    },
    mailSourceId: "mail",
    mailSourceRevision: 1,
    mailRead: { effectId: "read", linkedRunId: "run", messageId: null },
    bookingEffectId: null,
    confirmationEffectId: null,
    bookingStatus: null,
    confirmationStatus: null,
  });
  const route = {
    connectorId: "mcp",
    resourceId: "calendar",
    resourceRevision: 1,
    toolName: "create_event",
  };
  const args = schedulingBookingArguments(plan);
  return { plan, route, args };
}
describe("explicit scheduling plan dispatch", () => {
  it("accepts exact booking arguments and shows independently zoned DST instants", () => {
    const f = fixture();
    expect(() => assertSchedulingCall(f.plan, "book", f.route, f.args)).not.toThrow();
    const review = schedulingPlanReview(f.plan, "book");
    expect(review).toContain("Engineer");
    expect(review).toContain("GMT-04:00");
    expect(review).toContain("GMT-05:00");
    expect(review).toContain("Europe/London");
  });
  // Plan E21: "next Thursday at 3pm" must read back on the card as that weekday, date and zone.
  it("shows the weekday, date, time zone, both people and the invitation on the card", () => {
    const f = fixture();
    const plan = RecruitingSchedulingPlanSchema.parse({
      ...f.plan,
      interviewer: { ...f.plan.interviewer, timeZone: "America/New_York" },
      calendar: {
        ...f.plan.calendar,
        start: "2026-12-03T20:00:00.000Z",
        end: "2026-12-03T20:30:00.000Z",
      },
    });
    const review = schedulingPlanReview(plan, "book");
    // Both people in one zone: one line, month spelled out (12-06 play: "08/12/2026" on a US card).
    expect(review).toContain("Time: Thursday, 3 December 2026 at 15:00 GMT-05:00 – 15:30 (America/New_York, 30 minutes)");
    expect(review).toContain("Candidate: Candidate <candidate@example.test>");
    expect(review).toContain("Invited interviewer: Host <host@example.test>");
    expect(review).toContain("Invitation: Candidate / Host: Engineer");
    const device = schedulingPlanReview(plan, "book", "en", "America/Los_Angeles");
    expect(device).toContain("Your time: Thursday, 3 December 2026 at 12:00 GMT-08:00 – 12:30 (America/Los_Angeles, 30 minutes)");
    expect(device).toContain("America/New_York");
    expect(schedulingPlanReview(plan, "book", "en", "America/New_York")).toEqual(review);
  });
  it("shows and dispatches the same candidate-facing invitation and binds edits to a new review", () => {
    const { plan } = fixture();
    const invitationBody = "We look forward to discussing your platform engineering experience.";
    const changed = RecruitingSchedulingPlanSchema.parse({ ...plan, invitationBody });
    expect(schedulingPlanReview(changed, "book")).toContain(invitationBody);
    const chinese = schedulingPlanReview(changed, "book", "zh");
    expect(chinese).toContain("批准后");
    expect(chinese).toContain("候选人当地时间");
    expect(chinese).toContain(invitationBody);
    expect(schedulingBookingArguments(changed)).toMatchObject({ description: invitationBody });
    expect(schedulingPlanHash(changed)).not.toEqual(schedulingPlanHash(plan));
  });
  it("binds a requested Meet to the reviewed booking and requires the calendar's conference URL", () => {
    const { plan } = fixture();
    const video = RecruitingSchedulingPlanSchema.parse({ ...plan, addGoogleMeetUrl: true });
    expect(schedulingPlanHash(video)).not.toEqual(schedulingPlanHash(plan));
    expect(schedulingPlanReview(video, "book")).toContain("Google Meet");
    expect(schedulingBookingArguments(video).addGoogleMeetUrl).toBe(true);
    const event = {
      id: "booked",
      attendees: schedulingBookingArguments(video).attendees,
      start: { dateTime: video.calendar.start },
      end: { dateTime: video.calendar.end },
    };
    expect(googleEventMatches(video, event)).toBe(false);
    for (const conferenceUrl of [
      "https://",
      "http://meet.google.com/abc-defg-hij",
      "https://meet.google.com/",
      "https://meet.google.com@wrong.example.test/abc-defg-hij",
      "https://meet.google.com.wrong.example.test/abc-defg-hij",
    ]) expect(googleEventMatches(video, { ...event, conferenceUrl })).toBe(false);
    expect(
      googleEventMatches(video, { ...event, conferenceUrl: "https://meet.google.com/abc-defg-hij" }),
    ).toBe(true);
    expect(
      googleEventMatches(video, { ...event, conferenceUrl: "https://meet.example.test/booked" }),
    ).toBe(true);
  });
  it("books a Zoom plan with its join link as the location, and names the link on the card", () => {
    const { plan } = fixture();
    const zoom = RecruitingSchedulingPlanSchema.parse({
      ...plan,
      externalMeeting: { provider: "zoom", sourceId: "zoom", sourceRevision: 1 },
    });
    expect(schedulingBookingArguments(zoom)).not.toHaveProperty("addGoogleMeetUrl");
    expect(schedulingPlanReview(zoom, "book")).toContain("Meeting link: Zoom");
    const fallback = RecruitingSchedulingPlanSchema.parse({
      ...plan, addGoogleMeetUrl: true, meetingLinkFallback: { requested: "zoom", reason: "not_connected" },
    });
    expect(schedulingPlanReview(fallback, "book")).toContain("Google Meet for this interview because Zoom isn't connected");
    expect(schedulingPlanHash(fallback)).not.toEqual(schedulingPlanHash(zoom));
    const event = {
      id: "booked",
      attendees: schedulingBookingArguments(zoom).attendees,
      start: { dateTime: zoom.calendar.start },
      end: { dateTime: zoom.calendar.end },
    };
    expect(googleEventMatches(zoom, event)).toBe(false);
    const link = "https://zoom.us/j/81234567890?pwd=x";
    const sent = { ...event, location: link, description: `Meeting link: ${link}` };
    expect(googleEventMatches(zoom, sent, { bookedMeetingLink: link })).toBe(true);
    expect(googleEventMatches(zoom, { ...sent, description: "" }, { bookedMeetingLink: link })).toBe(false);
    expect(googleEventMatches(zoom, sent, { bookedMeetingLink: "https://zoom.us/j/81234567891" })).toBe(false);
  });
  it("reads one meeting link from Google's conference or a Zoom join link in the location", () => {
    expect(eventMeetingLink({ conferenceData: { videoEntryPoint: { uri: "https://meet.google.com/abc-defg-hij" } } }))
      .toBe("https://meet.google.com/abc-defg-hij");
    expect(eventMeetingLink({ location: " https://us02web.zoom.us/j/81234567890?pwd=x " }))
      .toBe("https://us02web.zoom.us/j/81234567890?pwd=x");
    // A room name or an address in the location is not a link.
    expect(eventMeetingLink({ location: "Room 4, 1 Main St" })).toBeUndefined();
    expect(zoomMeetingId("https://zoom.us/j/81234567890")).toBe("81234567890");
    for (const url of [
      "http://zoom.us/j/81234567890",
      "https://zoom.us.evil.example/j/81234567890",
      "https://evilzoom.us/j/81234567890",
      "https://user@zoom.us/j/81234567890",
      "https://zoom.us/s/81234567890",
      "https://zoom.us/j/123",
    ]) expect(zoomMeetingId(url)).toBeUndefined();
  });
  it.each([
    { startTime: "2026-11-01T06:30:00Z" },
    { endTime: "2026-11-01T07:00:00Z" },
    { attendees: [{ email: "other@example.test" }] },
    { timeZone: "America/New_York" },
    { notificationLevel: "NONE" },
  ])("rejects changed booking scope %j", (patch) => {
    const f = fixture();
    expect(() => assertSchedulingCall(f.plan, "book", f.route, { ...f.args, ...patch })).toThrow();
  });
  // 2026-10-28: an agent's hand-built booking arguments were rejected twice and it gave up.
  it("books the reviewed plan's own arguments when the agent passes none", () => {
    const f = fixture();
    expect(() =>
      assertSchedulingCall(f.plan, "book", f.route, schedulingBookingArguments(f.plan)),
    ).not.toThrow();
  });
  it("books a Google Calendar plan as one event inviting candidate, interviewer and guests", () => {
    const f = fixture();
    const plan = RecruitingSchedulingPlanSchema.parse({
      ...f.plan,
      requests: { guests: ["priya@example.test"], notes: "" },
    });
    const route = { ...f.route, toolName: "create_event" };
    const args = schedulingBookingArguments(plan);
    expect(args).toMatchObject({
      startTime: plan.calendar.start,
      endTime: plan.calendar.end,
      attendees: [
        { email: "candidate@example.test" },
        { email: "host@example.test" },
        { email: "priya@example.test" },
      ],
    });
    expect(() => assertSchedulingCall(plan, "book", route, args)).not.toThrow();
    expect(() =>
      assertSchedulingCall(plan, "book", route, {
        ...args,
        attendees: "attendees" in args ? args.attendees.slice(0, 2) : [],
      }),
    ).toThrow();
    expect(() =>
      assertSchedulingCall(plan, "book", { ...route, toolName: "update_event" }, args),
    ).toThrow();
    expect(schedulingPlanReview(plan, "book")).toContain("priya@example.test");
  });
  it("shows the interviewer as calendar organizer without adding their address as a guest", () => {
    const f = fixture();
    const plan = { ...f.plan, interviewerIsOrganizer: true as const };
    const args = schedulingBookingArguments(plan);
    expect(args.attendees).toEqual([
      { email: plan.candidate.email, displayName: plan.candidate.name },
    ]);
    const event = {
      id: "scheduled",
      start: { dateTime: plan.calendar.start },
      end: { dateTime: plan.calendar.end },
      attendees: args.attendees,
    };
    expect(
      googleEventMatches(plan, { ...event, organizer: { email: plan.interviewer.email } }),
    ).toBe(true);
    expect(googleEventMatches(plan, { ...event, organizer: { email: "other@example.test" } })).toBe(
      false,
    );
    expect(schedulingPlanReview(plan, "book")).toContain(
      `Calendar organizer: ${plan.interviewer.name} <${plan.interviewer.email}>`,
    );
    expect(() =>
      assertSchedulingCall(plan, "book", f.route, {
        ...args,
        attendees: [...args.attendees, { email: plan.interviewer.email }],
      }),
    ).toThrow();
  });
  it("uses explicit native mail source while preserving CRM origin", () => {
    const { plan } = fixture();
    const route = {
      connectorId: "mcp",
      resourceId: "mail",
      resourceRevision: 1,
      toolName: "native_instantly_reply_to_email",
    };
    const args = {
      reply_to_uuid: "message",
      eaccount: "host@example.test",
      subject: "Confirmed",
      body: { text: "Exact confirmation" },
    };
    expect(() => assertSchedulingCall(plan, "confirm", route, args)).not.toThrow();
    for (const patch of [
      { reply_to_uuid: "other" },
      { eaccount: "other@example.test" },
      { cc_address_email_list: "extra@example.test" },
    ])
      expect(() => assertSchedulingCall(plan, "confirm", route, { ...args, ...patch })).toThrow();
    expect(() =>
      assertSchedulingCall(plan, "confirm", { ...route, resourceId: "crm" }, args),
    ).toThrow();
  });
  it("hashes immutable context and bridge, not changing operation status", () => {
    const { plan } = fixture();
    const hash = schedulingPlanHash(plan);
    expect(
      schedulingPlanHash({ ...plan, bookingEffectId: "effect", bookingStatus: "completed" }),
    ).toBe(hash);
    expect(schedulingPlanHash({ ...plan, mailSourceId: "different" })).not.toBe(hash);
    const clockChoice = {
      source: "candidate_email" as const,
      sourceId: "email",
      quote: "1:30 AM EDT",
    };
    expect(schedulingPlanHash({ ...plan, clockChoice })).not.toBe(hash);
    expect(schedulingPlanReview({ ...plan, clockChoice }, "book")).toContain(clockChoice.quote);
    expect(
      schedulingPlanHash({ ...plan, interviewer: { ...plan.interviewer, timeZone: "Asia/Tokyo" } }),
    ).not.toBe(hash);
  });
  it("rejects missing or non-IANA participant zones", () => {
    for (const zone of ["", "EST", "UTC+2", "Not/AZone"])
      expect(SchedulingTimeZoneSchema.safeParse(zone).success).toBe(false);
  });
});

it("binds saved requests in review and confirmation while keeping guest booking scope unchanged", () => {
  const f = fixture();
  const plan = {
    ...f.plan,
    requests: {
      guests: ["panel@example.test"],
      notes: "Bring the design doc.\n  Keep this exact wording.",
    },
  };
  expect(schedulingPlanHash(plan)).not.toBe(schedulingPlanHash(f.plan));
  expect(schedulingPlanReview(plan, "book")).toContain("panel@example.test");
  expect(schedulingPlanReview(plan, "confirm")).toContain(plan.requests.notes);
  expect(() => assertSchedulingCall(plan, "book", f.route, f.args)).toThrow();
  const route = {
    connectorId: "mcp",
    resourceId: plan.mailSourceId!,
    resourceRevision: plan.mailSourceRevision!,
    toolName: "native_instantly_reply_to_email",
  };
  const args = {
    reply_to_uuid: "message",
    eaccount: "host@example.test",
    subject: "Confirmed",
    body: { text: "Your interview is confirmed." },
  };
  expect(() => assertSchedulingCall(plan, "confirm", route, args)).toThrow(
    "preserve the reviewed notes",
  );
  expect(() =>
    assertSchedulingCall(plan, "confirm", route, {
      ...args,
      body: { text: `${args.body.text}\n${plan.requests.notes}` },
    }),
  ).not.toThrow();
});
