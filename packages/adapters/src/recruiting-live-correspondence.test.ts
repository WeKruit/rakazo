import type { ConnectorProvider, JobPublisher } from "@rakazo/adapter-kit";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, listRecruitingSchedulingPlans } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CALENDAR_FRESH_MS,
  CALENDAR_KEEP_MS,
  refreshInboxBehindSavedMail,
  refreshRecruitingCorrespondence,
} from "./recruiting-live-correspondence.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  listRecruitingSchedulingPlans: vi.fn(async () => ({ plans: [], slots: [], partial: false })),
}));
const actor: Actor = {
  userId: "live-user",
  spaceId: "live-space",
  email: "recruiter@example.test",
  isDeploymentOwner: false,
};
const source = (kind: "calendar" | "instantly") => ({
  id: kind,
  name: kind,
  revision: 1,
  enabled: true,
  secretId: "secret",
  endpoint: null,
  transport: "streamable_http",
  provider: { kind, tools: [] },
  assignments: [{ botId: "main", allowAllTools: true, allowedTools: [] }],
});
const empty = (): RecruitingCorrespondence => ({
  roleId: "role",
  status: "not_checked",
  checkedAt: null,
  connectionChanged: false,
  connections: [{ name: "calendar", status: "configured", checkIssue: null }],
  emails: [],
  events: [],
  contacts: [],
  partial: false,
  nextCursor: null,
});
const campaignId = "00000000-0000-4000-8000-000000000001";
/** A role campaign row as the table holds it. */
const roleCampaign = (key: string, campaign: string, state: Record<string, unknown> = {}) => ({
  key,
  campaignId: campaign,
  roleId: "role",
  campaignName: null,
  eaccount: null,
  state,
});
function fixture() {
  const assignment = vi.fn(async () => ({ botId: "main", allowAllTools: true, allowedTools: [] }));
  const rawQuery = vi.fn(async (_statement: TemplateStringsArray): Promise<unknown[]> => []);
  const prisma = {
    recruitingRole: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [{ id: "role", title: "Data role", sourceThreadId: "thread" }]),
    },
    recruitingRoleCampaign: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [
        roleCampaign("instantly-role-campaign:instantly:role", campaignId, {
          leads: { person: { email: "candidate@example.test" } },
        }),
      ]),
    },
    externalEffect: { findMany: vi.fn(async () => []) },
    botMcpServer: { findFirst: assignment },
    thread: { findFirst: vi.fn(async () => ({ id: "thread" })) },
    // The account's other campaigns that emailed the role's people; none unless a test says so.
    $queryRaw: rawQuery,
  } as unknown as PrismaClient;
  return { prisma, assignment, rawQuery };
}
afterEach(() => vi.useRealTimers());
describe("live role correspondence", () => {
  it("reads calendar on open, matches role contacts and caches without caching access", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-30T12:00:00Z"));
    const { prisma, assignment } = fixture();
    const execute = vi.fn(async function* () {
      yield {
        type: "result",
        data: {
          structuredContent: {
            events: [
              {
                id: "owned",
                summary: "Candidate interview",
                start: { dateTime: "2026-10-31T12:00:00Z" },
                end: { dateTime: "2026-10-31T13:00:00Z" },
                attendees: [{ email: "candidate@example.test" }],
              },
              {
                id: "other",
                summary: "Other role interview",
                start: { dateTime: "2026-10-31T15:00:00Z" },
                end: { dateTime: "2026-10-31T16:00:00Z" },
                attendees: [{ email: "other@example.test" }],
              },
              {
                // The recruiter's own address is also a saved contact here (as the stage test
                // contacts are): owning or organizing the calendar does not make the event theirs.
                id: "own-calendar",
                summary: "Another role's interview",
                start: { dateTime: "2026-10-31T17:00:00Z" },
                end: { dateTime: "2026-10-31T18:00:00Z" },
                attendees: [
                  { email: "other@example.test" },
                  { email: "candidate@example.test", self: true, organizer: true },
                ],
              },
            ],
          },
        },
      } as const;
    });
    const deps = { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> };
    const first = empty();
    await refreshRecruitingCorrespondence(
      deps,
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      first,
    );
    expect(first.events.map((event) => event.id)).toEqual(["calendar:owned"]);
    expect(first.status).toBe("ready");
    vi.advanceTimersByTime(5000);
    const second = empty();
    await refreshRecruitingCorrespondence(
      deps,
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      second,
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(second.events).toEqual(first.events);
    vi.advanceTimersByTime(30_000);
    await refreshRecruitingCorrespondence(
      deps,
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      empty(),
    );
    expect(execute).toHaveBeenCalledTimes(2);
    assignment.mockResolvedValueOnce(null as never);
    await expect(
      refreshRecruitingCorrespondence(
        deps,
        actor,
        { roleId: "role", threadId: "thread", view: "interview" },
        [source("calendar")],
        empty(),
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it("shows an interview booked in this role's conversation for an email nobody saved, as cancelled once cancelled", async () => {
    const { prisma } = fixture();
    const booked = {
      request: [
        "__rakazoCatalogTool",
        "direct",
        {
          route: {
            connectorId: "mcp",
            resourceId: "calendar",
            resourceRevision: 1,
            toolName: "create_event",
          },
          args: { summary: "Call", attendees: [{ email: "typed@example.test" }] },
        },
      ],
      result: { structuredContent: { id: "booked" } },
      updatedAt: new Date(0),
    };
    vi.mocked(prisma.externalEffect.findMany).mockImplementation((async (query: {
      where: { OR?: unknown };
    }) => (query.where.OR ? [booked] : [])) as never);
    const event = (id: string, status: string, email: string) => ({
      id,
      status,
      summary: id,
      start: { dateTime: "2026-12-01T20:00:00Z" },
      end: { dateTime: "2026-12-01T20:30:00Z" },
      attendees: [{ email: "recruiter@example.test", self: true }, { email }],
    });
    let events = [
      event("booked", "confirmed", "typed@example.test"),
      event("unrelated", "confirmed", "someone@example.test"),
    ];
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { events } } } as const;
    });
    const deps = { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> };
    const read = async (user: string) => {
      const output = empty();
      await refreshRecruitingCorrespondence(
        deps,
        { ...actor, userId: user },
        { roleId: "role", threadId: "thread", view: "interview" },
        [source("calendar")],
        output,
      );
      return output.events.map(({ id, status, roleAssociation }) => ({
        id,
        status,
        roleAssociation,
      }));
    };
    expect(await read("typed-email-user")).toEqual([
      { id: "calendar:booked", status: "booked", roleAssociation: "booking" },
    ]);
    events = [event("booked", "cancelled", "typed@example.test")];
    expect(await read("typed-email-cancelled-user")).toEqual([
      { id: "calendar:booked", status: "cancelled", roleAssociation: "booking" },
    ]);
  });
  it("reads the calendar again after this conversation moves or cancels an interview", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
    const { prisma } = fixture();
    const write = (toolName: string, args: Record<string, unknown>, result: unknown) => ({
      request: [
        "__rakazoCatalogTool",
        "direct",
        {
          route: { connectorId: "mcp", resourceId: "calendar", resourceRevision: 1, toolName },
          args,
        },
      ],
      result,
      updatedAt: new Date(),
    });
    const at = (start: string) => ({
      id: "iv",
      status: "confirmed",
      summary: "Riley interview",
      start: { dateTime: start, timeZone: "America/Chicago" },
      end: { dateTime: start.replace(":00:00Z", ":30:00Z") },
      attendees: [{ email: "candidate@example.test" }],
    });
    let writes: unknown[] = [];
    vi.mocked(prisma.externalEffect.findMany).mockImplementation((async (query: {
      where: { OR?: unknown };
    }) => (query.where.OR ? writes : [])) as never);
    let events = [at("2026-12-10T15:00:00Z")];
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { events } } } as const;
    });
    const deps = { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> };
    const read = async () => {
      const output = empty();
      await refreshRecruitingCorrespondence(
        deps,
        { ...actor, userId: "moved-user" },
        { roleId: "role", threadId: "thread", view: "interview" },
        [source("calendar")],
        output,
      );
      return output.events.map(({ id, start, status, location, meetingLinkInDescription, meetingLinkOutcome }) => ({
        id, start, status, ...(location && { location }), ...(meetingLinkInDescription && { meetingLinkInDescription }),
        ...(meetingLinkOutcome && { meetingLinkOutcome }),
      }));
    };
    expect(await read()).toEqual([
      { id: "calendar:iv", start: "2026-12-10T15:00:00Z", status: "booked" },
    ]);
    vi.advanceTimersByTime(5000);
    events = [at("2026-12-11T16:00:00Z")];
    // Within the fresh window and with no change by this conversation, the read is reused.
    expect((await read())[0]?.start).toBe("2026-12-10T15:00:00Z");
    vi.advanceTimersByTime(1000);
    const link = "https://zoom.us/j/81234567890?pwd=abc";
    const moved = { ...at("2026-12-11T16:00:00Z"), updated: "2026-12-08T12:00:06Z",
      location: link, description: "Meeting link: " + link };
    // The calendar list still has the earlier start when the move receipt arrives.
    events = [{ ...at("2026-12-10T15:00:00Z"), updated: "2026-12-08T12:00:01Z" } as typeof events[number]];
    writes = [write("update_event", { eventId: "iv" }, { structuredContent: moved, meetingLinkFollowUp: { outcome: "moved" } })];
    expect(await read()).toEqual([
      { id: "calendar:iv", start: "2026-12-11T16:00:00Z", status: "booked", location: link, meetingLinkInDescription: true, meetingLinkOutcome: "moved" },
    ]);
    expect(execute).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1000);
    vi.advanceTimersByTime(11 * 60_000);
    events = [{ ...moved, status: "cancelled" }];
    expect((await read())[0]?.status).toBe("cancelled");
    vi.advanceTimersByTime(1000);
    // A delayed list response cannot bring back a cancelled invitation or its link.
    events = [{ ...moved, conferenceUrl: "https://meet.google.com/abc-defg-hij" } as typeof moved];
    writes = [write("delete_event", { eventId: "iv" }, { content: [], meetingLinkFollowUp: { outcome: "deleted" } }), ...writes];
    expect(await read()).toEqual([
      { id: "calendar:iv", start: "2026-12-11T16:00:00Z", status: "cancelled", meetingLinkOutcome: "deleted" },
    ]);
  });
  it.each([true, false])(
    "lists the planned invitees when the interviewer is organizer: %s",
    async (organizer) => {
      const { prisma } = fixture();
      const candidate = "person@example.test";
      const interviewer = "interviewer@example.test";
      const guest = "reviewer@example.test";
      vi.mocked(listRecruitingSchedulingPlans).mockResolvedValueOnce({
        plans: [
          {
            id: "with-guest",
            roleTitle: "Designer",
            candidate: { name: "Morgan", email: candidate, timeZone: "UTC" },
            interviewer: { name: "Quinn", email: interviewer, timeZone: "UTC" },
            interviewerIsOrganizer: organizer,
            requests: { guests: [guest], notes: "" },
            calendar: { start: "2026-12-08T15:00:00Z", end: "2026-12-08T15:30:00Z" },
          },
        ],
        slots: [],
        partial: false,
      } as never);
      const output = empty();
      await refreshRecruitingCorrespondence(
        { prisma, connectors: { execute: vi.fn() } },
        actor,
        { roleId: "role", threadId: "thread", view: "interview" },
        [],
        output,
      );
      expect(output.events).toHaveLength(1);
      expect(output.events[0]).toMatchObject({
        id: "plan:with-guest",
        status: "planned",
        attendees: organizer ? [candidate, guest] : [candidate, interviewer, guest],
      });
      expect(output.events[0]).not.toHaveProperty("attendeeResponses");
    },
  );
  it("shows only the rescheduled provider event for a previously booked plan", async () => {
    const { prisma } = fixture();
    const start = "2026-12-09T15:00:00Z";
    const end = "2026-12-09T15:30:00Z";
    vi.mocked(listRecruitingSchedulingPlans).mockResolvedValueOnce({
      plans: [
        {
          id: "original-plan",
          roleTitle: "Designer",
          candidate: {
            name: "Morgan Lane",
            email: "candidate@example.test",
            timeZone: "UTC",
            candidateKey: "linkedin:morgan",
          },
          interviewer: { email: "client@example.test" },
          requests: { guests: ["original-guest@example.test"], notes: "" },
          calendar: {
            sourceId: "calendar",
            start: "2026-12-08T15:00:00Z",
            end: "2026-12-08T15:30:00Z",
          },
          bookingStatus: "completed",
          bookingEffectId: "approved-create",
          bookingEventId: "same-event",
        },
      ],
      slots: [],
      partial: false,
    } as never);
    const execute = vi.fn(async function* () {
      yield {
        type: "result",
        data: {
          structuredContent: {
            events: [
              {
                id: "same-event",
                summary: "Rescheduled interview",
                conferenceUrl: "https://meet.google.com/abc-defg-hij",
                status: "confirmed",
                start: { dateTime: start },
                end: { dateTime: end },
                attendees: [{ email: "candidate@example.test", responseStatus: "accepted" }],
              },
            ],
          },
        },
      } as const;
    });
    const output = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      { ...actor, userId: "moved-calendar-user" },
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      output,
    );
    expect(output.events).toHaveLength(1);
    expect(output.events[0]).toMatchObject({
      id: "calendar:same-event",
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      start,
      roleAssociation: "booking",
      candidateKey: "linkedin:morgan",
      attendees: ["candidate@example.test"],
      attendeeResponses: [{ email: "candidate@example.test", status: "accepted" }],
    });
  });
  it("keeps the same guest's booked event out of the other role even on a cached calendar read", async () => {
    const { prisma, rawQuery } = fixture();
    rawQuery.mockResolvedValue([{ id: "calendar:other-role", role: "another" }]);
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { events: [{
        id: "other-role", status: "confirmed", start: { dateTime: "2027-01-14T18:30:00Z" },
        end: { dateTime: "2027-01-14T19:00:00Z" }, attendees: [{ email: "candidate@example.test" }],
      }] } } } as const;
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const output = empty();
      await refreshRecruitingCorrespondence(
        { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
        { ...actor, userId: "same-guest" },
        { roleId: "role", threadId: "thread", view: "interview" },
        [source("calendar")], output,
      );
      expect(output.events).toEqual([]);
    }
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("names the saved candidate an event is with by a guest's saved email", async () => {
    const { prisma } = fixture();
    const execute = vi.fn(async function* () {
      yield {
        type: "result",
        data: {
          structuredContent: {
            events: [
              {
                id: "manual",
                summary: "Intro call",
                status: "confirmed",
                start: { dateTime: "2026-12-09T15:00:00Z" },
                end: { dateTime: "2026-12-09T15:30:00Z" },
                attendees: [{ email: "recruiter@example.test" }, { email: "Saved@Example.test" }],
              },
            ],
          },
        },
      } as const;
    });
    const output = empty();
    output.contacts.push({
      candidateKey: "linkedin:saved",
      linkedinUrl: null,
      emails: [{ address: "saved@example.test", status: null }],
      phones: [],
      source: "role",
      checkedAt: "2026-12-01T00:00:00Z",
    });
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      { ...actor, userId: "contact-match-user" },
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      output,
    );
    expect(output.events).toEqual([
      expect.objectContaining({
        id: "calendar:manual",
        roleAssociation: "contact",
        candidateKey: "linkedin:saved",
      }),
    ]);
  });
  it("does not read the calendar for a role with nobody to match", async () => {
    const { prisma } = fixture();
    vi.mocked(prisma.recruitingRoleCampaign.findMany).mockResolvedValue([] as never);
    const execute = vi.fn();
    const output = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      output,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(output).toMatchObject({ status: "empty", events: [], partial: false });
  });
  it("replaces an earlier saved check issue once the calendar reads now, and records a new failure", async () => {
    // Regression: a check saved under the previous calendar connection kept the Interview page in error.
    const { prisma } = fixture();
    const earlier = { status: "unsupported" as const, checkedAt: "2026-12-14T16:40:51.988Z" };
    const output = {
      ...empty(),
      connections: [{ name: "calendar", status: "configured" as const, checkIssue: earlier }],
    };
    await refreshRecruitingCorrespondence(
      {
        prisma,
        connectors: {
          execute: vi.fn(async function* () {
            yield { type: "result", data: { structuredContent: { events: [] } } } as const;
          }),
        } as Pick<ConnectorProvider, "execute">,
      },
      { ...actor, userId: "check-issue-user" },
      {
        roleId: "role",
        threadId: "thread",
        view: "interview",
        contactEmails: ["candidate@example.test"],
      },
      [source("calendar")],
      output,
    );
    expect(output).toMatchObject({ status: "empty", partial: false });
    expect(output.connections[0]!.checkIssue).toBeNull();
    const failing = {
      ...empty(),
      connections: [{ name: "calendar", status: "configured" as const, checkIssue: earlier }],
    };
    await refreshRecruitingCorrespondence(
      {
        prisma,
        connectors: {
          execute: vi.fn(() => {
            throw new Error("calendar down");
          }),
        } as unknown as Pick<ConnectorProvider, "execute">,
      },
      { ...actor, userId: "check-issue-failing-user" },
      {
        roleId: "role",
        threadId: "thread",
        view: "interview",
        contactEmails: ["candidate@example.test"],
      },
      [source("calendar")],
      failing,
    );
    expect(failing).toMatchObject({ status: "failed", partial: true });
    expect(failing.connections[0]!.checkIssue?.status).toBe("failed");
  });
  it("serves an older calendar read at once and refreshes it in the background", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-30T12:00:00Z"));
    const { prisma } = fixture();
    const page = (id: string) => ({
      type: "result",
      data: {
        structuredContent: {
          events: [
            {
              id,
              summary: "Candidate interview",
              start: { dateTime: "2026-10-31T12:00:00Z" },
              end: { dateTime: "2026-10-31T13:00:00Z" },
              attendees: [{ email: "candidate@example.test" }],
            },
          ],
        },
      },
    });
    let release: (() => void) | undefined;
    const execute = vi
      .fn()
      .mockImplementationOnce(async function* () {
        yield page("first");
      })
      .mockImplementationOnce(async function* () {
        // The provider is slow: the page must not wait for this read.
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        yield page("second");
      });
    const deps = { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> };
    const open = async () => {
      const output = empty();
      await refreshRecruitingCorrespondence(
        deps,
        { ...actor, userId: "stale-while-refresh" },
        { roleId: "role", threadId: "thread", view: "interview" },
        [source("calendar")],
        output,
      );
      return output.events.map((event) => event.id);
    };
    expect(await open()).toEqual(["calendar:first"]);
    vi.advanceTimersByTime(CALENDAR_FRESH_MS + 1);
    expect(await open()).toEqual(["calendar:first"]);
    expect(execute).toHaveBeenCalledTimes(2);
    release?.();
    await vi.waitFor(async () => expect(await open()).toEqual(["calendar:second"]));
    expect(execute).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(CALENDAR_KEEP_MS + 1);
    execute.mockImplementationOnce(async function* () {
      yield page("third");
    });
    expect(await open()).toEqual(["calendar:third"]);
  });
  it("looks up only this role's mail campaigns", async () => {
    const { prisma } = fixture();
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { events: [] } } } as const;
    });
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      { ...actor, userId: "exact-campaign-keys" },
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar"), source("instantly")],
      empty(),
    );
    expect(prisma.recruitingRoleCampaign.findMany).toHaveBeenCalledWith({
      where: { spaceId: actor.spaceId, roleId: "role" },
      orderBy: { createdAt: "asc" },
    });
  });
  it("reads the account calendar once for all roles opened together", async () => {
    const { prisma, assignment } = fixture();
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { events: [] } } } as const;
    });
    const deps = { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> };
    const role = (roleId: string, botId: string) =>
      refreshRecruitingCorrespondence(
        deps,
        { ...actor, userId: "shared-calendar" },
        { roleId, threadId: `thread-${roleId}`, view: "interview" },
        [
          {
            ...source("calendar"),
            assignments: [{ botId, allowAllTools: true, allowedTools: [] }],
          },
        ],
        empty(),
      );
    await Promise.all([role("a", "main-a"), role("b", "main-b"), role("c", "main-c")]);
    expect(execute).toHaveBeenCalledTimes(1);
    // Each role's own access is still checked before and after it uses the shared read.
    expect(assignment.mock.calls.length).toBeGreaterThanOrEqual(6);
  });
  it("does not share cached personal calendars across accounts", async () => {
    const { prisma } = fixture();
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { events: [] } } } as const;
    });
    const deps = { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> };
    await refreshRecruitingCorrespondence(
      deps,
      { ...actor, userId: "cache-a" },
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      empty(),
    );
    await refreshRecruitingCorrespondence(
      deps,
      { ...actor, userId: "cache-b" },
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      empty(),
    );
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it("follows calendar continuation when the role's interview is on a later provider page", async () => {
    const { prisma } = fixture();
    const execute = vi.fn(async function* (call: { args: Record<string, unknown> }) {
      const later = call.args.pageToken === "next";
      const row = {
        id: later ? "interview" : "unrelated",
        summary: "Interview",
        start: { dateTime: "2026-10-31T12:00:00Z" },
        end: { dateTime: "2026-10-31T13:00:00Z" },
        attendees: [{ email: later ? "candidate@example.test" : "unrelated@example.test" }],
      };
      yield {
        type: "result",
        data: {
          structuredContent: {
            events: later ? [row] : [],
            ...(later ? {} : { nextPageToken: "next" }),
          },
        },
      } as const;
    });
    const output = empty();
    const calendar = {
      ...source("calendar"),
      id: "pagination-calendar",
      provider: { kind: "calendar", tools: [] },
    };
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } },
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [calendar],
      output,
    );
    expect(execute).toHaveBeenCalledTimes(2);
    expect(output.events.map((event) => event.id)).toEqual([`${calendar.id}:interview`]);
    expect(output.partial).toBe(false);
  });
  it("follows campaign mail pagination and keeps definitive received direction", async () => {
    const { prisma } = fixture();
    let includeOtherContact = false;
    const email = (index: number) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      timestamp_created: "2026-10-30T12:00:00Z",
      timestamp_email: "2026-10-30T12:00:00Z",
      message_id: `msg-${index}`,
      subject: `Reply ${index}`,
      from_address_email:
        includeOtherContact && index === 15 ? "another@example.test" : "candidate@example.test",
      to_address_email_list: "recruiter@example.test",
      body: { text: "Interested" },
      organization_id: "00000000-0000-4000-8000-000000000002",
      campaign_id: campaignId,
      eaccount: "recruiter@example.test",
      ue_type: 2,
    });
    const execute = vi.fn(async function* (call: { args: Record<string, unknown> }) {
      const start = Number(call.args.starting_after ?? 0);
      const end = Math.min(start + 100, 205);
      yield {
        type: "result",
        data: {
          structuredContent: {
            items: Array.from({ length: end - start }, (_, index) => email(index + start)),
            ...(end < 205 ? { next_starting_after: String(end) } : {}),
          },
        },
      } as const;
    });
    const output = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      actor,
      { roleId: "role", threadId: "thread", view: "inbox", pageEnd: 200 },
      [source("instantly")],
      output,
    );
    expect(output.emails).toHaveLength(205);
    expect(output.emails.every((email) => email.direction === "received")).toBe(true);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[1]?.[0].args.starting_after).toBe("100");
    includeOtherContact = true;
    execute.mockClear();
    const exact = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      actor,
      { roleId: "role", threadId: "thread", view: "inbox", contactEmail: "candidate@example.test" },
      [source("instantly")],
      exact,
    );
    expect(execute.mock.calls.every(([call]) => call.args.lead === "candidate@example.test")).toBe(
      true,
    );
    expect(exact.emails).toHaveLength(204);
    expect(exact.emails.every((mail) => mail.sender === "candidate@example.test")).toBe(true);
  });
  it("shows a reply the mail service filed under another of the account's campaigns when the role emailed that person", async () => {
    // The service files a person's reply under their newest campaign: Ada, emailed by the role and
    // then by a one-off from the main conversation, answered there, and the role's Inbox was empty.
    const { prisma, rawQuery } = fixture();
    const oneOff = "00000000-0000-4000-8000-0000000000c2";
    const email = (id: number, campaign: string, ue_type: 1 | 2, lead: string) => ({
      id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
      timestamp_created: "2026-10-30T12:00:00Z",
      timestamp_email: "2026-10-30T12:00:00Z",
      message_id: `msg-${id}`,
      subject: "Data role",
      from_address_email: ue_type === 2 ? lead : "recruiter@example.test",
      to_address_email_list: ue_type === 2 ? "recruiter@example.test" : lead,
      body: { text: ue_type === 2 ? "Not looking." : "Hi" },
      organization_id: "00000000-0000-4000-8000-000000000002",
      campaign_id: campaign,
      lead,
      eaccount: "recruiter@example.test",
      ue_type,
    });
    rawQuery.mockImplementation(async (statement) => {
      const sql = statement.join("?");
      if (sql.includes("AS campaign_id FROM external_effects")) return [{ campaign_id: oneOff }];
      if (sql.includes("AS email FROM external_effects")) return [{ email: "ada@example.test" }];
      return [];
    });
    const jobs = { enqueue: vi.fn(async (_job: { payload: unknown }) => undefined) };
    const execute = vi.fn(async function* (call: { args: Record<string, unknown> }) {
      const items =
        call.args.campaign_id === campaignId
          ? [email(1, campaignId, 1, "ada@example.test")]
          : [
              email(2, oneOff, 2, "ada@example.test"),
              // Someone the role never emailed stays out of the role's Inbox.
              email(3, oneOff, 2, "stranger@example.test"),
            ];
      yield { type: "result", data: { structuredContent: { items } } } as const;
    });
    const output = empty();
    await refreshRecruitingCorrespondence(
      {
        prisma,
        connectors: { execute } as Pick<ConnectorProvider, "execute">,
        jobs: jobs as unknown as JobPublisher,
      },
      { ...actor, userId: "cross-campaign" },
      { roleId: "role", threadId: "thread", view: "inbox", pageEnd: 50 },
      [source("instantly")],
      output,
    );
    const calls = execute.mock.calls as unknown as [{ args: Record<string, unknown> }][];
    expect(calls.map((call) => call[0].args.campaign_id)).toEqual([campaignId, oneOff]);
    expect(output.status).toBe("ready");
    expect(
      output.emails.map((row) => [row.sender, row.direction, row.campaignId]).toSorted(),
    ).toEqual([
      ["ada@example.test", "received", oneOff],
      ["recruiter@example.test", "sent", campaignId],
    ]);
    // The account Inbox stores Ada's reply for the role too, as read from that campaign.
    const stored = jobs.enqueue.mock.calls
      .map(
        ([job]) =>
          (job.payload as { observation: { campaignId: string; emails: { sender: string }[] } })
            .observation,
      )
      .find((observation) => observation.campaignId === oneOff);
    expect(stored).toMatchObject({ roleId: "role", threadId: "thread", sourceId: "instantly" });
    expect(stored?.emails.map((row) => row.sender)).toEqual(["ada@example.test"]);
  });
  it("reads the role's imported campaign beside its own", async () => {
    const { prisma } = fixture();
    const imported = "00000000-0000-4000-8000-000000000009";
    vi.mocked(prisma.recruitingRoleCampaign.findMany).mockResolvedValueOnce([
      roleCampaign("instantly-role-campaign:instantly:role", campaignId),
      roleCampaign("instantly-role-campaign:instantly:role:history", imported),
    ] as never);
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { items: [] } } } as const;
    });
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      { ...actor, userId: "imported-campaign" },
      { roleId: "role", threadId: "thread", view: "inbox", pageEnd: 50 },
      [source("instantly")],
      empty(),
    );
    const calls = execute.mock.calls as unknown as [{ args: Record<string, unknown> }][];
    expect(calls.map((call) => call[0].args.campaign_id)).toEqual([campaignId, imported]);
  });
  it("reads a campaign cloned for the role, once, and no other source's", async () => {
    // gate d06ea499, send-at-night: a follow-up wave went out from a cloned draft and its mail
    // never reached the Inbox.
    const { prisma } = fixture();
    const clone = "00000000-0000-4000-8000-000000000010";
    vi.mocked(prisma.recruitingRoleCampaign.findMany).mockResolvedValueOnce([
      roleCampaign("instantly-role-campaign:instantly:role", campaignId),
      roleCampaign(`instantly-role-campaign:instantly:role:campaign:${campaignId}`, campaignId),
      roleCampaign(`instantly-role-campaign:instantly:role:campaign:${clone}`, clone),
      roleCampaign(
        "instantly-role-campaign:elsewhere:role:campaign:x",
        "00000000-0000-4000-8000-000000000011",
      ),
    ] as never);
    const execute = vi.fn(async function* () {
      yield { type: "result", data: { structuredContent: { items: [] } } } as const;
    });
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      { ...actor, userId: "cloned-campaign" },
      { roleId: "role", threadId: "thread", view: "inbox", pageEnd: 50 },
      [source("instantly")],
      empty(),
    );
    const calls = execute.mock.calls as unknown as [{ args: Record<string, unknown> }][];
    expect(calls.map((call) => call[0].args.campaign_id)).toEqual([campaignId, clone]);
  });
  it("rejects malformed calendar event identities before generating event keys", async () => {
    const { prisma } = fixture();
    const base = {
      summary: "Interview",
      start: { dateTime: "2026-10-31T12:00:00Z" },
      end: { dateTime: "2026-10-31T13:00:00Z" },
      attendees: [{ email: "candidate@example.test" }],
    };
    const rows = [undefined, null, 17, {}, "", "   ", "valid-a", "valid-b"].map((id) => ({
      ...base,
      id,
    }));
    const execute = async function* () {
      yield { type: "result", data: { structuredContent: { events: rows } } } as const;
    };
    const calendar = {
      ...source("calendar"),
      id: "malformed-calendar",
      provider: { kind: "calendar", tools: [] },
    };
    const output = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } },
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [calendar],
      output,
    );
    expect(output.events.map((event) => event.id)).toEqual([
      `${calendar.id}:valid-a`,
      `${calendar.id}:valid-b`,
    ]);
    expect(output.partial).toBe(true);
  });
  it("reports provider failures instead of a fabricated connection requirement", async () => {
    const { prisma } = fixture();
    const execute = async function* () {
      yield { type: "error", message: "provider unavailable" } as const;
    };
    const output = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } },
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [source("calendar")],
      output,
    );
    expect(output.status).toBe("failed");
    expect(output.connections[0]?.status).toBe("configured");
    expect(output.partial).toBe(true);
  });
  it("shows no replies for a role without a campaign instead of an unknown count", async () => {
    const { prisma } = fixture();
    vi.mocked(prisma.recruitingRoleCampaign.findMany).mockResolvedValueOnce([] as never);
    const execute = vi.fn(async function* () {});
    const output = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as Pick<ConnectorProvider, "execute"> },
      actor,
      { roleId: "role", threadId: "thread", view: "inbox" },
      [source("instantly")],
      output,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(output.status).toBe("empty");
    expect(output.partial).toBe(false);
  });
  it("does not read a calendar that has no connection yet", async () => {
    const { prisma } = fixture();
    const execute = vi.fn(async function* () {
      yield { type: "error", message: "unauthenticated" } as const;
    });
    const output = empty();
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } },
      actor,
      { roleId: "role", threadId: "thread", view: "interview" },
      [{ ...source("calendar"), secretId: null }],
      output,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(output.status).not.toBe("failed");
  });
});

it.each(["pending", "failed"])(
  "queues the actual live page without awaiting %s persistence or re-dating cached rows",
  async (publisher) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-30T12:00:00Z"));
    const { prisma } = fixture();
    const finishes: Array<() => void> = [];
    const enqueue = vi.fn((_job: unknown) =>
      publisher === "failed"
        ? Promise.reject(new Error("private test publisher failure"))
        : new Promise<void>((resolve) => finishes.push(resolve)),
    );
    const execute = vi.fn(async function* () {
      vi.advanceTimersByTime(5000);
      yield {
        type: "result" as const,
        data: {
          structuredContent: {
            items: [
              {
                id: "00000000-0000-4000-8000-000000000003",
                campaign_id: campaignId,
                timestamp_created: "2026-10-30T10:00:00Z",
                timestamp_email: "2026-10-30T10:00:00Z",
                message_id: "message-3",
                subject: "Actual provider reply",
                from_address_email: "candidate@example.test",
                to_address_email_list: "recruiter@example.test",
                body: { text: "Interested" },
                organization_id: "00000000-0000-4000-8000-000000000002",
                eaccount: "recruiter@example.test",
                ue_type: 2,
              },
            ],
          },
        },
      };
    });
    const output = empty();
    output.emails = [
      {
        id: "old",
        sourceId: "old-source",
        sourceName: "old",
        providerMessageId: "old",
        savedRead: null,
        sender: null,
        recipients: [],
        subject: "old",
        body: "Cached older body",
        snippet: false,
        date: null,
        url: null,
      },
    ];
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute }, jobs: { enqueue } as never },
      actor,
      { roleId: "role", threadId: "thread", view: "inbox" },
      [source("instantly")],
      output,
    );
    expect(output.emails).toHaveLength(2);
    expect(output.status).toBe("ready");
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue.mock.calls[0]![0]).toMatchObject({
      name: "recruiting_inbox.project",
      payload: {
        observation: {
          threadId: "thread",
          roleId: "role",
          sourceId: "instantly",
          sourceRevision: 1,
          botId: "main",
          campaignId,
          observedAt: "2026-10-30T12:00:00.000Z",
          emails: [
            expect.objectContaining({ body: "Interested", eaccount: "recruiter@example.test" }),
          ],
        },
      },
    });
    for (const finish of finishes) finish();
  },
);

it("recognizes a shortened provider list as a preview and reads only the selected email's actual full body", async () => {
  const { prisma } = fixture();
  const id = "00000000-0000-4000-8000-000000000009";
  const fullBody = "Complete actual body. ".repeat(3000);
  let preview = "Preview [truncated — use get_email for full content]";
  const provider = {
    id,
    timestamp_created: "2026-10-30T12:00:00Z",
    timestamp_email: "2026-10-30T12:00:00Z",
    message_id: "message",
    subject: "Reply",
    from_address_email: "candidate@example.test",
    to_address_email_list: "recruiter@example.test",
    organization_id: "00000000-0000-4000-8000-000000000002",
    campaign_id: campaignId,
    eaccount: "recruiter@example.test",
    thread_id: "provider-thread",
    ue_type: 2,
  };
  const execute = vi.fn(async function* (call: {
    route?: { toolName: string };
    args: Record<string, unknown>;
  }) {
    yield {
      type: "result" as const,
      data: {
        structuredContent:
          call.route?.toolName === "native_instantly_get_email"
            ? { ...provider, body: { text: fullBody } }
            : {
                items: [
                  {
                    ...provider,
                    body: { text: preview },
                  },
                ],
              },
      },
    };
  });
  const output = empty();
  await refreshRecruitingCorrespondence(
    { prisma, connectors: { execute } as never },
    actor,
    { roleId: "role", threadId: "thread", view: "inbox" },
    [source("instantly")],
    output,
  );
  expect(output.emails[0]).toMatchObject({ body: "Preview ", snippet: true });
  const selected = output.emails[0]!;
  const complete = empty();
  const enqueue = vi.fn(async () => {});
  await refreshRecruitingCorrespondence(
    { prisma, connectors: { execute } as never, jobs: { enqueue } as never },
    actor,
    { roleId: "role", threadId: "thread", view: "inbox", message: selected },
    [source("instantly")],
    complete,
  );
  expect(execute).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls[1]![0]).toMatchObject({
    route: { toolName: "native_instantly_get_email" },
    args: { id },
  });
  expect(complete.emails[0]).toMatchObject({ body: fullBody, snippet: false });
  preview = fullBody;
  const bounded = empty();
  await refreshRecruitingCorrespondence(
    { prisma, connectors: { execute } as never },
    actor,
    { roleId: "role", threadId: "thread", view: "inbox" },
    [source("instantly")],
    bounded,
  );
  expect(bounded.emails[0]).toMatchObject({ body: fullBody, snippet: false });
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      payload: {
        observation: expect.objectContaining({
          emails: [expect.objectContaining({ body: fullBody })],
        }),
      },
    }),
  );
});

it.each(["id", "campaign_id", "thread_id", "eaccount"])(
  "refuses a full-body response with a changed %s",
  async (field) => {
    const { prisma } = fixture();
    const selected = {
      id: "instantly:00000000-0000-4000-8000-000000000009",
      providerMessageId: "00000000-0000-4000-8000-000000000009",
      providerThreadId: "thread",
      sourceId: "instantly",
      sourceName: "Mail",
      campaignId,
      eaccount: "recruiter@example.test",
      savedRead: null,
      sender: null,
      recipients: [],
      subject: "Reply",
      body: "Preview",
      snippet: true,
      date: null,
      url: null,
    };
    const row = {
      id: selected.providerMessageId,
      campaign_id: campaignId,
      thread_id: "thread",
      eaccount: selected.eaccount,
      timestamp_created: "2026-10-30T12:00:00Z",
      timestamp_email: "2026-10-30T12:00:00Z",
      message_id: "message",
      subject: "Reply",
      from_address_email: "candidate@example.test",
      to_address_email_list: "recruiter@example.test",
      organization_id: "00000000-0000-4000-8000-000000000002",
      body: { text: "Foreign body" },
      [field]:
        field === "eaccount" ? "foreign@example.test" : "00000000-0000-4000-8000-000000000099",
    };
    const execute = vi.fn(async function* () {
      yield { type: "result" as const, data: { structuredContent: row } };
    });
    const output = empty();
    const enqueue = vi.fn(async () => {});
    await refreshRecruitingCorrespondence(
      { prisma, connectors: { execute } as never, jobs: { enqueue } as never },
      actor,
      { roleId: "role", threadId: "thread", view: "inbox", message: selected },
      [source("instantly")],
      output,
    );
    expect(output.emails).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  },
);

describe("role Inbox behind saved mail", () => {
  const page = (): RecruitingCorrespondence =>
    ({ status: "not_checked", partial: false, emails: [], events: [] }) as unknown as RecruitingCorrespondence;
  const email = { id: "live-mail" } as RecruitingCorrespondence["emails"][number];

  it("shows the mail service's mail when it answers within the wait", async () => {
    const output = page();
    await refreshInboxBehindSavedMail(async (live) => {
      live.emails.push(email);
      live.status = "ready";
    }, output);
    expect(output).toMatchObject({ status: "ready", partial: false, emails: [email] });
  });

  it("answers from saved mail, marked partial, while a slow read finishes behind it", async () => {
    const output = page();
    let finish!: () => void;
    let deadline: AbortSignal | undefined;
    const behind = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await refreshInboxBehindSavedMail(
      async (live, signal) => {
        deadline = signal;
        await behind;
        live.emails.push(email);
      },
      output,
      5,
    );
    expect(output).toMatchObject({ partial: true, emails: [] });
    expect(deadline?.aborted).toBe(false);
    finish();
    await behind;
    expect(output.emails).toEqual([]);
  });

  it("fails the page when the read fails within the wait", async () => {
    await expect(
      refreshInboxBehindSavedMail(async () => {
        throw new IsolationError();
      }, page()),
    ).rejects.toBeInstanceOf(IsolationError);
  });
});
