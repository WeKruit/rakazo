import { approvedMailRecipients } from "@rakazo/db";
import { prepareSendCard } from "./send-cards.js";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { GOOGLE_CALENDAR_ENDPOINT } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calendarChangeInterval,
  confirmCalendarOrganizer,
  googleCalendarToolResult,
} from "./google-calendar-approval.js";
import { McpConnector } from "./mcp-connector.js";
import { ASSIGNMENT, mcpFetch, SERVER, TEST_NETWORK } from "./testing/mcp-connector-fixture.js";

const organizer = { email: "morgan@example.test" };
const guests = [
  { email: "riley@example.test", responseStatus: "needsAction" },
  { email: "priya@example.test", responseStatus: "needsAction" },
];
const event = {
  id: "the-interview",
  status: "confirmed",
  start: { dateTime: "2026-12-10T21:30:00Z", timeZone: "America/Chicago" },
  end: { dateTime: "2026-12-10T22:00:00Z", timeZone: "America/Chicago" },
  organizer,
  attendees: [{ ...organizer, organizer: true, self: true, responseStatus: "accepted" }, ...guests],
};
const raw = {
  content: [{ type: "text" as const, text: JSON.stringify(event) }],
  structuredContent: event,
};
function evidence(result: CallToolResult) {
  const block = result.content[0];
  if (block?.type !== "text" || !block.text.startsWith("Calendar evidence\n"))
    throw new Error("No SDK-readable calendar evidence");
  return JSON.parse(block.text.slice("Calendar evidence\n".length));
}
afterEach(() => vi.unstubAllGlobals());

describe("calendar evidence on the native MCP route", () => {
  it("returns the same booked event, actual guest RSVPs, and write-only notification request through create, update and read", async () => {
    const calls: string[] = [];
    const state = { calls, initializations: 0, failNext: false, callResult: raw };
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, endpoint: GOOGLE_CALENDAR_ENDPOINT } };
    vi.stubGlobal("fetch", mcpFetch(state, GOOGLE_CALENDAR_ENDPOINT));
    const connector = new McpConnector(
      {
        botMcpServer: { findFirst: vi.fn(async () => assignment) },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const readArgs = { eventId: event.id };
    const operations = [
      {
        toolName: "create_event",
        args: {
          summary: "Interview",
          startTime: event.start.dateTime,
          endTime: event.end.dateTime,
          notificationLevel: "ALL",
          attendees: guests,
        },
      },
      {
        toolName: "update_event",
        args: { ...readArgs, notificationLevel: "ALL", startTime: event.start.dateTime },
      },
      { toolName: "get_event", args: readArgs },
    ];
    try {
      for (const { toolName, args } of operations) {
        const results = [];
        for await (const item of connector.execute(
          {
            tool: `mcp__demo__${toolName}`,
            route: { connectorId: "mcp", resourceId: SERVER.id, resourceRevision: 1, toolName },
            executionId: `call-${toolName}`,
            args,
          },
          {
            spaceId: "w1",
            userId: "u1",
            botId: "bot-1",
            signal: new AbortController().signal,
          } as never,
        ))
          results.push(item);
        expect(results).toHaveLength(1);
        const first = results[0];
        expect(first?.type).toBe("result");
        if (first?.type !== "result") throw new Error(JSON.stringify(first));
        const result = first.data as CallToolResult;
        expect(mcpObject(result)).toEqual(event);
        expect(evidence(result)).toEqual({
          event: {
            id: event.id,
            status: "confirmed",
            start: event.start,
            end: event.end,
            organizer,
            reportedGuests: guests,
          },
          ...(toolName === "get_event"
            ? {}
            : {
                requestedNotificationLevel: "ALL",
                guestEmail: "Google Calendar emails this to every guest; it returns no delivery record.",
              }),
        });
      }
      expect(calls).toEqual(["create_event", "update_event", "get_event"]);
    } finally {
      await connector.close();
    }
  });
  it("confirms the organizer only through the assigned calendar reads, as Google lists calendars", async () => {
    const route = {
      connectorId: "mcp",
      resourceId: "assigned",
      resourceRevision: 2,
      toolName: "create_event",
    };
    const authorize = vi.fn();
    // Google's list marks no calendar primary; each event list starts with its calendar's header.
    let calendars: Record<string, unknown>[] = [
      { id: "team@group.calendar.google.com", summary: "Team" },
      { id: "host@example.test", summary: "host@example.test" },
      { id: "colleague@example.test", summary: "colleague@example.test" },
    ];
    const headers: Record<string, Record<string, unknown>> = {
      primary: { summary: "host@example.test", timeZone: "UTC", accessRole: "owner", updated: "2026-12-01T00:00:00Z" },
      "host@example.test": { summary: "host@example.test", timeZone: "UTC", accessRole: "owner", updated: "2026-12-01T00:00:00Z" },
      "colleague@example.test": { summary: "colleague@example.test", timeZone: "UTC", accessRole: "reader", updated: "2026-12-02T00:00:00Z" },
    };
    const connector = {
      resolveCall: vi.fn(async (call) => ({
        tool: { name: call.tool, route: call.route, inputSchema: { type: "object" } },
        call,
      })),
      async *execute(call: { tool: string; args: Record<string, unknown> }) {
        yield {
          type: "result" as const,
          data: {
            content: [],
            structuredContent:
              call.tool === "list_calendars"
                ? { calendars }
                : { ...headers[String(call.args.calendarId)], events: [] },
          },
        };
      },
    };
    const confirm = (requested: string) =>
      confirmCalendarOrganizer(
        { route, authorize, context: { operationId: "op" } as never, connector: connector as never },
        requested,
      );
    await expect(confirm("Host@example.test")).resolves.toBeUndefined();
    expect(authorize).toHaveBeenCalledWith({ ...route, toolName: "list_calendars" });
    expect(authorize).toHaveBeenCalledWith({ ...route, toolName: "list_events" });
    await expect(confirm("colleague@example.test")).rejects.toThrow("cannot send an invitation as colleague@example.test");
    await expect(confirm("unlisted@example.test")).rejects.toThrow("cannot send");
    // A list that does mark the primary calendar is read by that mark.
    calendars = [{ id: "host@example.test", primary: false }, { id: "second@example.test", primary: true }];
    await expect(confirm("host@example.test")).rejects.toThrow("cannot send");
    await expect(confirm("second@example.test")).resolves.toBeUndefined();
    authorize.mockRejectedValueOnce(new Error("unassigned calendar"));
    await expect(confirm("second@example.test")).rejects.toThrow("unassigned calendar");
  });

  it("links only a verified event on the role's specific calendar connection", () => {
    const result = evidence(
      googleCalendarToolResult("get_event", { eventId: event.id }, raw, {
        path: "https://example.test/app/g/role-group",
        sourceId: "calendar-A",
      }),
    );
    const page = new URL(result.event.eventPage);
    expect(page.pathname).toBe("/app/g/role-group");
    expect(page.searchParams.get("view")).toBe("interview");
    expect(page.searchParams.get("event")).toBe("calendar-A:" + event.id);
  });
  it("does not infer an event, guest, or notification scope from unsupplied or conflicting provider data", () => {
    const args = { eventId: event.id, addedAttendees: [{ email: "unproven@example.test" }] };
    expect(evidence(googleCalendarToolResult("update_event", args, { content: [] }))).toMatchObject(
      { event: null, requestedNotificationLevel: "provider_default" },
    );
    expect(
      evidence(googleCalendarToolResult("update_event", { eventId: "some-other-event" }, raw))
        .event,
    ).toBeNull();
    expect(
      evidence(
        googleCalendarToolResult("get_event", args, {
          ...raw,
          structuredContent: { ...event, status: "cancelled" },
        }),
      ).event,
    ).toBeNull();
    const incomplete = {
      ...event,
      attendeesOmitted: true,
      attendees: [{ email: "MORGAN@example.test", self: true }, guests[0]],
    };
    expect(
      evidence(
        googleCalendarToolResult(
          "update_event",
          { ...args, notificationLevel: "NONE" },
          { content: [], structuredContent: incomplete },
        ),
      ),
    ).toMatchObject({
      event: { organizer, reportedGuests: [guests[0]], attendeesOmitted: true },
      requestedNotificationLevel: "NONE",
    });
    const failed = { ...raw, isError: true };
    expect(googleCalendarToolResult("update_event", args, failed)).toBe(failed);
    expect(googleCalendarToolResult("suggest_time", {}, raw)).toBe(raw);
  });
});

describe("interview changes on a role calendar", () => {
  it("uses the same instants for availability and Zoom when a local move crosses DST", () => {
    const original = {
      start: event.start.dateTime,
      end: event.end.dateTime,
      timeZone: event.start.timeZone,
    };
    // At 02:00 clocks advance to 03:00. Preserve the 30 elapsed minutes.
    expect(
      calendarChangeInterval(
        { startTime: "2027-03-14T01:45:00", timeZone: "America/New_York" },
        original,
      ),
    ).toEqual({
      startTime: "2027-03-14T06:45:00.000Z",
      endTime: "2027-03-14T07:15:00.000Z",
    });
    expect(calendarChangeInterval({ endTime: "2026-12-10T16:10:00" }, original)).toEqual({
      startTime: original.start,
      endTime: "2026-12-10T22:10:00.000Z",
    });
  });

  it.each(["2027-03-14T02:15:00", "2027-11-07T01:30:00"])(
    "leaves the missing or repeated wall time %s unresolved without an offset",
    (startTime) => {
      const timeZone = "America/New_York";
      expect(calendarChangeInterval({ startTime, timeZone }).startTime).toBeUndefined();
      const explicit = startTime + "-05:00";
      expect(calendarChangeInterval({ startTime: explicit, timeZone }).startTime).toBe(explicit);
    },
  );

  const slot = { startTime: "2027-01-14T19:30:00Z", endTime: "2027-01-14T20:00:00Z" };
  const busy = { ...event, id: "other", start: { dateTime: slot.startTime }, end: { dateTime: slot.endTime } };
  function review(page: object, original: object = event, owner = "A") {
    const connector = {
      resolveCall: async (call: { route: object }) => ({ tool: { route: call.route, inputSchema: { type: "object" } }, call }),
      async *execute(call: { tool: string }) {
        yield { type: "result", data: { content: [], structuredContent: call.tool === "get_event" ? original : page } };
      },
    };
    return prepareSendCard({
      connector, context: { botId: "main", operationId: "op" }, roleId: "A",
      prisma: { $queryRaw: async () => [{ id: "cal:" + event.id, role: owner }], botMcpServer: { findFirst: async () => ({ allowAllTools: true, server: { revision: 1 } }) } },
      endpoint: GOOGLE_CALENDAR_ENDPOINT,
      route: { connectorId: "mcp", resourceId: "cal", resourceRevision: 1, toolName: "update_event" },
      args: { eventId: event.id, ...slot },
    } as never);
  }
  afterEach(() => vi.useRealTimers());
  it("does not offer a move when the calendar is occupied", async () => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z") });
    await expect(review({ events: [busy] })).rejects.toThrow(/busy/);
  });
  it("shows what it could not check on the card instead of refusing", async () => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z") });
    const allDay = { id: "all-day", summary: "Offsite", start: { date: "2027-01-14" }, end: { date: "2027-01-15" } };
    await expect(review({ events: [allDay], nextPageToken: "page2" })).resolves.toMatchObject({
      display: { calendar: { calendarConflicts: [], calendarMoreEvents: true, calendarUncheckedEvents: [{ summary: "Offsite" }] } },
    });
    await expect(review({ events: "unexpected" })).resolves.toMatchObject({ display: { calendar: { calendarConflicts: [] } } });
    await expect(review({ events: [] }, { id: "unreadable" })).resolves.toMatchObject({ display: { calendar: { originalEvent: null } } });
  });
  it("checks stops and later mail for the original guests on time-only changes", async () => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z") });
    const card = await review({ events: [] });
    expect(approvedMailRecipients(card?.evidence)).toEqual(guests.map(g => g.email));
  });
  it("reads Google's empty page, which has no events field, as a free slot", async () => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z") });
    const page = { summary: "owner@example.test", timeZone: "UTC", accessRole: "owner" };
    await expect(review(page)).resolves.toMatchObject({ display: { calendar: { calendarConflicts: [] } } });
  });
  it("refuses to move the same guest's interview from another role", async () => {
    await expect(review({ events: [] }, event, "B")).rejects.toThrow("different role");
  });
  it("rejects a late reply even with a free calendar", async () => {
    vi.useFakeTimers({ now: Date.parse(slot.startTime) });
    await expect(review({ events: [] })).rejects.toThrow(/future time/);
  });
  it("ignores the event being moved, transparent events and cancellations, but refuses a cancelled original", async () => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z") });
    const page = { events: [event, { ...busy, transparency: "transparent" }, { ...busy, status: "cancelled" }] };
    await expect(review(page)).resolves.toMatchObject({ display: { calendar: { calendarConflicts: [] } } });
    await expect(review(page, { ...event, status: "cancelled" })).rejects.toThrow(/cancelled/);
  });
});
