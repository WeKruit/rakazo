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
it("also allows exactly the one named test mailbox that replies as a candidate", () => {
  vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ALSO", "Candidate@Test-Mailbox.example");
  expect(() => requireInternalRecipients(["candidate@test-mailbox.example", "qa@wekruit.com"])).not.toThrow();
  for (const outside of ["other@test-mailbox.example", "candidate+x@test-mailbox.example", "a@example.com"])
    expect(() => requireInternalRecipients([outside])).toThrow();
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
