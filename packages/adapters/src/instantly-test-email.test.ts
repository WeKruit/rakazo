import { expect, it, vi } from "vitest";
import { IsolationError } from "@rakazo/db";
import { fakeRoleCampaigns, fakeSendingMailboxes } from "@rakazo/db/test-support";
import { InstantlyEmulator } from "@rakazo/providers/instantly";
import { prepareSendCard } from "./send-cards.js";
import { createInstantlyMailboxFixture, logicalHref, threadHistoryRoute } from "./testing/mcp-connector-fixture.js";
import { requireActiveSendingMailbox } from "./instantly-senders.js";
import { GmailSendInput } from "./gmail-send.js";
import { campaignFieldRefusal } from "./campaign-send-card.js";
import { EMPTY_ACTIVATION_DISPLAY, instantlyRest, InstantlyRestError, Step } from "./instantly-native-writes.js";
import {
  composeTestEmails,
  confirmedTestRequest,
  sendTestEmails,
  testEmailDisplay,
  testEmailRequest,
} from "./instantly-test-email.js";

it("keeps an existing test label once, including on a reply with no subject", () => {
  const drafts = [
    { subject: "[TEST]Hello", body: "One" },
    { subject: "", body: "Two" },
    { subject: "[Test] A second note", body: "Three" },
    { subject: "[TEST]", body: "Four" },
    { subject: "[test]\tNotes", body: "Five" },
  ];
  const emails = composeTestEmails({ campaign: undefined, binding: null, drafts });
  expect(emails.map(email => email.subject)).toEqual([
    "[TEST]Hello", "[Test] Re: Hello", "[Test] A second note", "[TEST]", "[test]\tNotes",
  ]);
});

it("prepares a complete test draft without a campaign, mailbox setup or lead lookup", async () => {
  const roles = fakeRoleCampaigns();
  const senders = fakeSendingMailboxes();
  const owner = { userId: "owner", spaceId: "space", mcpServerId: "source" };
  const execute = vi.fn();
  const drafts = [{ subject: "Hello", body: "Line one\n\nLine two" }];
  const to = "me@example.test";
  const card = (args: Record<string, unknown> = { drafts }, roleId: string | null = "role") => prepareSendCard({
    prisma: {
      recruitingRoleCampaign: roles.delegate,
      recruitingSendingMailbox: senders.delegate,
      sendingMailboxAssignment: { findFirst: async () => ({ displayName: "Only assigned" }) },
    } as never,
    context: { ...owner, operationId: "run", traceId: "trace", botId: "bot", signal: new AbortController().signal },
    connector: { execute } as never,
    threadId: "thread", roleId, executionId: "review",
    route: { connectorId: "mcp", resourceId: "source", toolName: "native_instantly_send_test_email" },
    args: { to: [to], ...args },
  });
  senders.seed({ ...owner, email: "elsewhere@example.test", mcpServerId: "different", defaultAt: new Date() });
  senders.seed({ ...owner, email: "foreign@example.test", userId: "other" });
  senders.seed({ ...owner, email: "outside@example.test", spaceId: "other" });
  await expect(card()).rejects.toThrow(/mailbox/);
  const from = "team@example.test";
  senders.seed({ ...owner, email: from, displayName: "Team" });
  const ready = await card();
  expect(ready?.request).toMatchObject({ role_id: "role", test: { from, senderId: expect.any(String), emails: [{ subject: "[Test] Hello" }] } });
  expect(ready?.display?.instantlyTest).toMatchObject({ from, fromName: "Team", emails: [{ body: drafts[0]!.body }] });
  const mail = new InstantlyEmulator([{ email: from }]);
  const rest = instantlyRest((url, init) => mail.fetch(url, init), "test", new AbortController().signal);
  await sendTestEmails(rest, ready?.request, requireActiveSendingMailbox);
  expect(mail.recipientMailbox(to)).toMatchObject([{ from, to, subject: "[Test] Hello", test: true }]);
  expect(mail.outbox()).toEqual([]);
  await expect(card({})).rejects.toThrow(/saved/);
  await expect(card({ drafts, as_person: "someone@example.test" })).rejects.toThrow(/saved campaign/);
  await expect(card({ drafts: [{ ...drafts[0], body: "Hello {{firstName}}" }] })).rejects.toThrow(/saved campaign/);
  await expect(card({ drafts, role_id: "other" })).rejects.toThrow(/conversation/);
  await expect(card({ drafts, role_id: "role" }, null)).rejects.toThrow(/conversation/);
  senders.seed({ ...owner, email: "second@example.test", displayName: "Second" });
  await expect(card()).rejects.toThrow(/mailbox/);
  await senders.delegate.updateMany({ where: { email: "second@example.test" }, data: { defaultAt: new Date() } });
  expect((await card())?.display?.instantlyTest?.from).toBe("second@example.test");
  roles.seed("instantly-role-campaign:source:role", { campaignId: "bound", eaccount: from }, owner);
  expect((await card())?.display?.instantlyTest?.from).toBe(from);
  await expect(card({ drafts, role_id: "role" }, null)).rejects.toThrow(/conversation/);
  expect(execute).not.toHaveBeenCalled();
});

it.each(["shared", "private"])("rechecks the approved sender and role before every %s test POST", async (connection) => {
  const f = createInstantlyMailboxFixture();
  vi.stubEnv("INSTANTLY_API_KEY", connection === "shared" ? f.state.key : "");
  try {
    const owner = { userId: f.context.userId, spaceId: f.context.spaceId, mcpServerId: f.server.id };
    const route = { ...threadHistoryRoute, toolName: "native_instantly_send_test_email" };
    const context = { ...f.context, operationId: "run", runId: "run", traceId: "trace" };
    for (const change of ["revoked", "replaced", "other-role", "archive", "after-first", "default", "bound"]) {
      const from = "team@example.test";
      const to = "reader@example.test";
      const mail = new InstantlyEmulator([{ email: from }]);
      const senders = fakeSendingMailboxes();
      const roles = fakeRoleCampaigns();
      if (change === "bound")
        roles.seed(`instantly-role-campaign:${f.server.id}:role`, { campaignId: "campaign", eaccount: from }, owner);
      if (change !== "bound" || connection === "shared")
        senders.seed({ ...owner, id: "approved", email: from, displayName: "Team" });
      let active = "role";
      let archived = false;
      Object.assign(f.prisma, {
        recruitingSendingMailbox: senders.delegate,
        recruitingRoleCampaign: roles.delegate,
        sendingMailboxAssignment: { findFirst: async () => null },
        $queryRaw: async () => [],
        run: {
          findFirst: vi.fn(async ({ where }) => {
            const role = where.thread.activeRecruitingRole;
            return role.id === active && !(archived && role.archivedAt === null) ? { id: context.runId } : null;
          }),
        },
      });
      const prepared = await prepareSendCard({
        prisma: f.prisma as never, connector: f.connector, context, threadId: "thread", roleId: "role",
        executionId: "review", route, args: { to: [to], drafts: ["One", "Two"].map(subject => ({ subject, body: "Hi" })) },
      });
      f.rest.mockImplementation(async (input, init) => {
        const response = await mail.fetch(new URL(logicalHref(input, init)), init);
        if (change === "other-role") active = "another-role";
        if (change === "archive") archived = true;
        if (change === "revoked" || (change === "after-first" && mail.recipientMailbox(to).length)) senders.rows.length = 0;
        if (change === "replaced") senders.rows[0]!.id = "unrelated";
        if (change === "default" && senders.rows.length === 1)
          senders.seed({ ...owner, email: "new@example.test", defaultAt: new Date() });
        return response;
      });
      const [result] = await f.collect(prepared!.request, route, context);
      const accepted = change === "bound" || change === "default" ? 2 : change === "after-first" ? 1 : 0;
      expect(mail.recipientMailbox(to).map((row) => row.from), change).toEqual(Array(accepted).fill(from));
      if (accepted < 2) {
        const steps = [{ step: 1 }, { step: 2 }];
        expect(result).toMatchObject({
          type: "result",
          data: {
            error: expect.any(String),
            structuredContent: { result: { sent: steps.slice(0, accepted), unknown: [], notSent: steps.slice(accepted) } },
          },
        });
      }
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await f.connector.close();
  }
});

it("checks the exact confirmed sender before the first test step", async () => {
  const from = "sender@example.test";
  const input = testEmailRequest({ to: ["reader@example.test"] }, from, [
    { step: 1, subject: "[Test] Hello", html: "<p>Hello</p>" },
  ]);
  const active = { email: from, status: 1, setup_pending: false };
  const rest = vi.fn();
  for (const state of [{ ...active, setup_pending: true }, new InstantlyRestError(404), { ...active, status: 2 }]) {
    if (state instanceof Error) rest.mockRejectedValueOnce(state);
    else rest.mockResolvedValueOnce(state);
    await expect(sendTestEmails(rest, input, requireActiveSendingMailbox)).rejects.toMatchObject({ code: "sender_not_ready", email: from });
  }
  rest.mockResolvedValueOnce({ ...active, email: "other@example.test" });
  await expect(sendTestEmails(rest, input, requireActiveSendingMailbox)).rejects.toBeInstanceOf(IsolationError);
  expect(rest.mock.calls.map(([method]) => method)).toEqual(["GET", "GET", "GET", "GET"]);
  rest.mockResolvedValueOnce(active);
  await expect(sendTestEmails(rest, input, requireActiveSendingMailbox)).resolves.toMatchObject({ sent: [{ step: 1 }], from });
  expect(rest).toHaveBeenCalledTimes(6);
  expect(rest).toHaveBeenLastCalledWith("POST", "/emails/test", expect.objectContaining({ eaccount: from }));
});

it.each([400, 402, 503])("preserves the acknowledged prefix when a later test step fails (%i)", async (status) => {
  const from = "sender@example.test";
  const to = ["reader@example.test"];
  const emails = [1, 2, 3].map(step => ({ step, subject: `[Test] ${step}`, html: "<p>Body</p>" }));
  const rest = vi.fn().mockResolvedValueOnce({ email: from, status: 1, setup_pending: false })
    .mockResolvedValueOnce({ status: "success" }).mockRejectedValueOnce(new InstantlyRestError(status));
  const [first, second, last] = emails.map(({ step, subject }) => ({ step, subject, body: "Body" }));
  await expect(sendTestEmails(rest, testEmailRequest({ to }, from, emails), requireActiveSendingMailbox)).rejects.toMatchObject({
    receipt: { from, to, sent: [first], unknown: status === 503 ? [second] : [],
      notSent: status === 503 ? [last] : [second, last] },
  });
  expect(rest.mock.calls.map(([method]) => method)).toEqual(["GET", "POST", "POST"]);
});

it("rejects editor markers in templates, literal mail and the final test card", () => {
  const to = ["reader@example.test"];
  const draft = { subject: "[Remote]", body: "Hi [First name]," };
  expect(Step.safeParse(draft).success).toBe(false);
  expect(GmailSendInput.safeParse({ ...draft, to }).success).toBe(false);
  const from = "sender@example.test";
  const emails = [{ step: 1, subject: "[Test] [Company]", html: "<p>Hi there</p>" }];
  expect(() => testEmailRequest({ to }, from, emails)).toThrow(/field/);
  expect(() => confirmedTestRequest({ to, test: { from, emails } })).toThrow();
});

it("keeps test paragraphs and rejects unknown variables before filling a draft", () => {
  const person = { email: "reader@example.test", first_name: "Ada" };
  const draft = { subject: "[Remote]", body: "Hi {{firstName}},\n\nA role\nThanks" };
  const compose = (body: string) => composeTestEmails({
    campaign: undefined, binding: null, person, drafts: [{ ...draft, body }],
  });
  expect(() => compose("Hi {{personalization}}")).toThrow(/field/);
  const request = testEmailRequest({ to: [person.email] }, "sender@example.test", compose(draft.body));
  expect(testEmailDisplay(request).emails[0]).toMatchObject({
    subject: "[Test] [Remote]", body: "Hi Ada,\n\nA role\nThanks",
  });
});

it("checks the final follow-up for each person, even with a clean first email", () => {
  const display = {
    ...EMPTY_ACTIVATION_DISPLAY,
    firstEmail: { subject: "[Remote]", body: "Hello" },
    recipients: [{
      name: null, email: "reader@example.test",
      followUps: [{ after: "3 days", subject: "", body: "Hello [Last name]" }],
    }],
  };
  expect(campaignFieldRefusal(display)).toMatch(/field/);
  display.recipients[0]!.followUps[0]!.body = "Hello {{firstName}}";
  expect(campaignFieldRefusal(display)).toMatch(/field/);
  display.recipients[0]!.followUps[0]!.body = "Hello again [1]";
  expect(campaignFieldRefusal(display)).toBeUndefined();
});
