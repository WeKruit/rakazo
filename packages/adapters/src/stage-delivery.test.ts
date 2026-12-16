import { ZOOM_MCP_ENDPOINT, ZOOM_MEETING_TOOLS } from "@rakazo/core";
import { McpSession } from "./mcp-transport.js";
import { createInstantlyMailboxFixture, threadHistoryRoute } from "./testing/mcp-connector-fixture.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { instantlyRest } from "./instantly-native-writes.js";
import { writeOutcomeUnknown } from "./send-outcome.js";
import {
  checkStageCalendarGuests,
  requireStageConnectorRead,
  requireInternalRecipients,
} from "./stage-delivery.js";

beforeEach(() => vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "true"));
afterEach(() => vi.unstubAllEnvs());

it("checks the exact domain of every envelope recipient", () => {
  expect(() =>
    requireInternalRecipients(["Adam+qa@WeKruit.com"]),
  ).not.toThrow();
  for (const outside of [
    "a@example.com",
    "a@sub.wekruit.com",
    "a@wekruit.com.evil.test",
    "outside@test.net, b@wekruit.com",
    null,
  ]) {
    expect(() =>
      requireInternalRecipients(["qa@wekruit.com", outside]),
    ).toThrow();
  }
  vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "false");
  expect(() => requireInternalRecipients(["a@example.com"])).not.toThrow();
});
it("reads all campaign pages before activation and rejects a mixed batch before enrollment", async () => {
  const calls: string[] = [];
  const rest = instantlyRest(
    async (url, init) => {
      calls.push(url.pathname);
      if (init.method === "GET") return Response.json({ id: "c1" });
      const after = JSON.parse(String(init.body)).starting_after;
      return Response.json(
        after
          ? { items: [{ email: "outside@example.net" }] }
          : { items: [{ email: "qa@wekruit.com" }], next_starting_after: "p2" },
      );
    },
    "fixture",
    new AbortController().signal,
  );
  await expect(rest("POST", "/campaigns/c1/activate")).rejects.toThrow();
  expect(calls).toEqual([
    "/api/v2/campaigns/c1",
    "/api/v2/leads/list",
    "/api/v2/leads/list",
  ]);
  await expect(
    rest("POST", "/leads/add", {
      leads: [{ email: "qa@wekruit.com" }, { email: "outside@example.net" }],
    }),
  ).rejects.toThrow();
  expect(calls).toHaveLength(3);
});
it("checks the actual sender of the original and all reply CCs", async () => {
  const calls: string[] = [];
  const rest = instantlyRest(
    async (url) => {
      calls.push(url.pathname);
      return Response.json({
        id: "m",
        from_address_email: "admin@wekruit.com",
      });
    },
    "fixture",
    new AbortController().signal,
  );
  await expect(
    rest("POST", "/emails/reply", {
      reply_to_uuid: "m",
      cc_address_email_list: "a@wekruit.com, b@external.test",
    }),
  ).rejects.toThrow();
  expect(calls).toEqual(["/api/v2/emails/m"]);
});
it("checks every forward recipient and copy before the provider is called, and a refusal is not sent", async () => {
  const calls: string[] = [];
  const rest = instantlyRest(
    async (url) => {
      calls.push(url.pathname);
      return Response.json({ id: "sent" });
    },
    "fixture",
    new AbortController().signal,
  );
  for (const payload of [
    { reply_to_uuid: "m", to_address_email_list: "outside@example.net" },
    { reply_to_uuid: "m", to_address_email_list: "qa@wekruit.com", cc_address_email_list: "b@external.test" },
    { reply_to_uuid: "m" },
  ])
    // A refused send is a definite "not sent", so it never blocks the corrected retry as unknown.
    await expect(rest("POST", "/emails/forward", payload)).rejects.toSatisfy(
      (error) => !writeOutcomeUnknown(error),
    );
  expect(calls).toEqual([]);
  await rest("POST", "/emails/forward", { reply_to_uuid: "m", to_address_email_list: "qa@wekruit.com" });
  expect(calls).toEqual(["/api/v2/emails/forward"]);
});
it.each(["update_event", "delete_event", "respond_to_event"])(
  "checks the complete original guests before %s",
  async (tool) => {
    const args = { eventId: "e", addedAttendees: [{ email: "a@wekruit.com" }] };
    await expect(
      checkStageCalendarGuests(tool, args, async () => ({
        id: "e",
        attendees: [{ email: "a@external.test" }],
      })),
    ).rejects.toThrow();
    await expect(
      checkStageCalendarGuests(tool, args, async () => ({
        id: "e",
        attendeesOmitted: true,
      })),
    ).rejects.toThrow();
    await expect(
      checkStageCalendarGuests(tool, args, async () => ({
        id: "e",
        organizer: { email: "b@wekruit.com" },
        attendees: [{ email: "a@wekruit.com" }],
      })),
    ).resolves.toBeUndefined();
  },
);
it("checks every invite recipient before create", async () => {
  const read = vi.fn();
  await expect(
    checkStageCalendarGuests(
      "create_event",
      {
        attendees: [{ email: "a@external.test" }],
        attendeeEmails: ["a@wekruit.com"],
      },
      read,
    ),
  ).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it("rejects an external campaign BCC even if all queued leads are internal", async () => {
  const calls: string[] = [];
  const rest = instantlyRest(
    async (url) => {
      calls.push(url.pathname);
      return Response.json({ id: "c1", bcc_list: ["outside@example.test"] });
    },
    "fixture",
    new AbortController().signal,
  );
  await expect(rest("POST", "/campaigns/c1/activate")).rejects.toThrow(
    "@wekruit.com",
  );
  expect(calls).toEqual(["/api/v2/campaigns/c1"]);
});

it("refuses an alternate connector that would send, forward or invite, even when labeled read-only", () => {
  for (const operation of [
    "GMAIL_SEND_DRAFT",
    "outlook-forward-email",
    "GOOGLECALENDAR_EVENTS_MOVE",
    "manage",
    "list_and_send",
    "response",
  ]) {
    expect(() => requireStageConnectorRead(operation, true)).toThrow();
  }
  expect(() =>
    requireStageConnectorRead("GMAIL_GET_MESSAGE", true),
  ).not.toThrow();
});

it("lets the shared stage ask for mailbox order quotes but never place one", async () => {
  const bodies: unknown[] = [];
  const rest = instantlyRest(
    async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ order_placed: false });
    },
    "fixture",
    new AbortController().signal,
  );
  const order = { order_type: "pre_warmed_up", items: [{ domain: "example.com" }] };
  await expect(rest("POST", "/dfy-email-account-orders", order)).rejects.toThrow();
  await expect(
    rest("POST", "/dfy-email-account-orders", { ...order, simulation: false }),
  ).rejects.toThrow();
  await rest("POST", "/dfy-email-account-orders", { ...order, simulation: true });
  expect(bodies).toEqual([{ ...order, simulation: true }]);
});

it("keeps Zoom out of direct and deferred agent tools, including an existing unrestricted grant", async () => {
  const f = createInstantlyMailboxFixture(ZOOM_MCP_ENDPOINT);
  f.assignment.allowAllTools = true;
  f.state.tools = ZOOM_MEETING_TOOLS.map((name) => ({ name, inputSchema: { type: "object" } }));
  try {
    expect(await f.connector.discoverTools(f.context as never)).toEqual([]);
    await expect(f.connector.resolveCall({
      tool: "meeting_create", executionId: "direct", args: {},
      route: { ...threadHistoryRoute, toolName: "meeting_create" },
    }, f.context as never)).rejects.toThrow(/No tool/);
    expect(f.state.initializations).toBe(0);
  } finally {
    await f.connector.close();
    vi.unstubAllGlobals();
  }
});

it("uses the connected account and live tool fields for Zoom without admitting additional recipients", async () => {
  const f = createInstantlyMailboxFixture(ZOOM_MCP_ENDPOINT);
  const call = vi.spyOn(McpSession.prototype, "callTool");
  f.assignment.allowedTools = ZOOM_MEETING_TOOLS;
  // Exercise schema translation, without assuming this spelling is Zoom's deployed schema.
  const tools = [
    { name: "meeting_create", inputSchema: { type: "object", properties: {
      userId: { type: "string" }, topic: { type: "string" }, startTime: { type: "string" },
      duration: { type: "integer" }, timezone: { type: "string" }, type: { type: "integer" },
    }} },
    { name: "meeting_update", inputSchema: { type: "object", properties: {
      meeting_id: { type: "integer" }, start_time: { type: "string" },
    }} },
    { name: "meeting_delete", inputSchema: { type: "object" } },
  ];
  f.state.tools = tools;
  const execute = (toolName: string, args: Record<string, unknown>) =>
    f.collect(args, { ...threadHistoryRoute, toolName });
  const start = "2027-01-01T19:00:00Z";
  const meeting = { topic: "Interview", type: 2, duration: 20, timezone: "America/Chicago" };
  try {
    await execute("meeting_create", { ...meeting, start_time: start });
    await execute("meeting_update", { meetingId: "12345678901", start_time: start });
    await execute("meeting_delete", { meetingId: "12345678901" });
    expect(call.mock.calls.map(([name, args]) => [name, args])).toEqual([
      ["meeting_create", { ...meeting, userId: "me", startTime: start }],
      ["meeting_update", { meeting_id: 12345678901, start_time: start }],
      ["meeting_delete", { meetingId: "12345678901" }],
    ]);
    for (const unsafe of [
      { meeting_invitees: [{ email: "external@example.org" }] },
      { settings: { alternative_hosts: "external@example.org" } },
      { userId: "external@example.org" },
      { topic: { invitees: ["external@example.org"] } },
    ]) {
      expect(await execute("meeting_create", { ...meeting, start_time: start, ...unsafe }))
        .toMatchObject([{ type: "error" }]);
    }
    expect(call).toHaveBeenCalledTimes(3);
  } finally {
    call.mockRestore();
    await f.connector.close();
    vi.unstubAllGlobals();
  }
});

it("preserves Zoom's own refusal for the meeting card and leaves other operations available", async () => {
  const f = createInstantlyMailboxFixture(ZOOM_MCP_ENDPOINT);
  f.assignment.allowedTools = ZOOM_MEETING_TOOLS;
  const refusal = "Missing required OAuth scope: meeting:update:meeting";
  Object.assign(f.state, { callResult: { isError: true, content: [{ type: "text", text: refusal }] } });
  try {
    const update = await f.collect(
      { meetingId: "12345678901", start_time: "2027-01-01T19:00:00Z" },
      { ...threadHistoryRoute, toolName: "meeting_update" },
    );
    expect(update).toMatchObject([{ type: "result", data: { isError: true, content: [{ text: refusal }] } }]);
    Object.assign(f.state, { callResult: { content: [] } });
    await f.collect({ meetingId: "12345678901" }, { ...threadHistoryRoute, toolName: "meeting_delete" });
    expect(f.state.calls).toEqual(["meeting_update", "meeting_delete"]);
  } finally {
    await f.connector.close();
    vi.unstubAllGlobals();
  }
});

it("checks the alternate Google added-guest list before a move", async () => {
  await expect(checkStageCalendarGuests(
    "update_event", { eventId: "e", addedAttendeeEmails: ["outside@example.test"] },
    async () => ({ id: "e" }),
  )).rejects.toThrow();
});
