import type { CallToolResult } from "@modelcontextprotocol/client";
import { GOOGLE_CALENDAR_ENDPOINT } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { afterEach, describe, expect, it, vi } from "vitest";
import { googleCalendarToolResult, primaryCalendarOrganizer } from "./google-calendar-approval.js";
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
          ...(toolName === "get_event" ? {} : { requestedNotificationLevel: "ALL" }),
          notificationDispatchEvidence: "not_provided",
          notificationDeliveryEvidence: "not_provided",
        });
      }
      expect(calls).toEqual(["create_event", "update_event", "get_event"]);
    } finally {
      await connector.close();
    }
  });
  it("identifies the primary organizer only through the assigned calendar read", async () => {
    const route = {
      connectorId: "mcp",
      resourceId: "assigned",
      resourceRevision: 2,
      toolName: "create_event",
    };
    const authorize = vi.fn();
    const pages = [
      { id: "guest@example.test", primary: false },
      { id: "host@example.test", primary: true },
    ];
    const connector = {
      resolveCall: vi.fn(async (call) => ({
        tool: { name: call.tool, route: call.route, inputSchema: { type: "object" } },
        call,
      })),
      async *execute() {
        yield {
          type: "result" as const,
          data: { content: [], structuredContent: { calendars: pages } },
        };
      },
    };
    const read = () =>
      primaryCalendarOrganizer({
        route,
        authorize,
        context: {} as never,
        connector: connector as never,
      });
    expect(await read()).toBe("host@example.test");
    expect(authorize).toHaveBeenCalledWith({ ...route, toolName: "list_calendars" });
    pages.push({ id: "second@example.test", primary: true });
    await expect(read()).rejects.toThrow("organizer");
    authorize.mockRejectedValueOnce(new Error("unassigned calendar"));
    await expect(read()).rejects.toThrow("unassigned calendar");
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
