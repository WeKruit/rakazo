import { boundDirectApprovalRequest } from "@rakazo/core";
import { daysBeforeSteps, providerDelays } from "./instantly-step-delays.js";
import { type Prisma } from "@rakazo/db"
import { mailReplyState } from "@rakazo/domain/mail";
import { describe, expect, it, vi } from "vitest";
import { OWN_EMAIL_STEP, ownEmailSequences } from "./campaign-own-emails.js";
import { InstantlyEmulator } from "@rakazo/providers/instantly";
import {
  describeCampaignActivation,
  describeReplyToEmail,
  instantlyRest,
  isNativeInstantlyWrite,
  nativeInstantlyWrites,
  nextSendWindow,
  ownedInstantly,
  ownedInstantlyRest,
  requireReplySendingMailboxReady,
  runInstantlyWrite,
  Steps,
} from "./instantly-native-writes.js";
import { classifyInstantlyReplyReceipt, readInstantlyEmailPage } from "./instantly-reply.js";
import {
  composeTestEmails,
  sampleTestPerson,
  savedRoleEmails,
  testEmailRequest,
  testPerson,
} from "./instantly-test-email.js";
import { mailReplyFromAnchor } from "./mail-reply.js";

const ORIGINAL = {
  id: "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69",
  subject: "Re: Founding Engineer",
  from_address_email: "ada@example.test",
  to_address_email_list: "team@example.test",
  eaccount: "team@example.test",
  timestamp_email: "2026-10-22T00:59:00Z",
  thread_id: "thread-1",
};
const context = { spaceId: "s", userId: "u", botId: "b" } as never;
const ACTIVE_MAILBOX = { email: ORIGINAL.eaccount, status: 1, setup_pending: false };

it("matches reply preview and dispatch when a connected mailbox is still pending", async () => {
  const rest = vi.fn(async (_method: string, path: string) => path.startsWith("/accounts/")
    ? { email: ORIGINAL.eaccount, status: 1, setup_pending: true } : ORIGINAL);
  const invoke = (tool: string, args: object) =>
    runInstantlyWrite({} as never, rest, context, "server", tool, args);
  await expect(invoke("native_instantly_get_email", { id: ORIGINAL.id, check_sender: true }))
    .resolves.toMatchObject({ replySenderCheck: { ready: false, error: "sender_not_ready" } });
  await expect(invoke("native_instantly_reply_to_email", {
    reply_to_uuid: ORIGINAL.id, body: { text: "Thanks." },
  })).rejects.toMatchObject({ code: "sender_not_ready", email: ORIGINAL.eaccount });
  expect(rest.mock.calls.every(([method]) => method === "GET")).toBe(true);
});

it.each(["preserved", "flattened", "conflicting-fallback"])(
  "sends approved paragraph HTML and verifies the real rendered receipt: %s",
  async (mode) => {
    const text =
      'Hi Noah,\r\n\r\nThanks for "A&B" <机会>.\r\n\r\nBest,\r\nRecruiting Team\r\n\r\nP.S. I\'m ready.';
    const html =
      '<p>Hi Noah,<br /><br />Thanks for "A&amp;B" &lt;机会&gt;.<br /><br />Best,<br />Recruiting Team<br /><br />P.S. I\'m ready.</p>';
    const route = {
      connectorId: "mcp",
      resourceId: "server",
      toolName: "native_instantly_reply_to_email",
    };
    const args = {
      reply_to_uuid: ORIGINAL.id,
      subject: "Re: Founding Engineer",
      body: { text, html: "<p>Not approved</p>" },
    };
    let raw: Record<string, unknown> = {};
    const rest = vi.fn(async (method: string, path: string, payload?: unknown) => {
      if (path === `/emails/${ORIGINAL.id}`) return ORIGINAL;
      if (path === "/accounts/team%40example.test") return ACTIVE_MAILBOX;
      if (method !== "POST" || path !== "/emails/reply")
        throw new Error("Unexpected synthetic call");
      expect(payload).toMatchObject({ body: { text: text.replace(/\r\n/g, "\n"), html } });
      const returned = mode === "preserved" ? html : html.replaceAll("<br />", " ");
      raw = {
        ...ORIGINAL,
        id: "new-reply",
        ue_type: 3,
        to_address_email_list: ORIGINAL.from_address_email,
        subject: args.subject,
        body: {
          html: `<html><head><title>Ignore this title</title></head><body>${returned}</body></html>`,
          ...(mode === "conflicting-fallback" ? { text } : {}),
        },
      };
      return raw;
    });
    const result = await runInstantlyWrite(
      {} as never,
      rest as never,
      context,
      "server",
      route.toolName,
      args,
    );
    expect(result).toEqual(raw); // Raw provider fields are retained, not filled from approval text.
    expect(rest.mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
    const reply = mailReplyFromAnchor(route, args, ORIGINAL);
    const projected = mailReplyState(reply, {
      status: "completed",
      request: boundDirectApprovalRequest(route, args, "__rakazoCatalogTool") as Prisma.JsonArray,
      result: {
        structuredContent: { source: "local_native_instantly_rest", result: raw },
      } as Prisma.JsonObject,
      updatedAt: new Date("2026-11-02T04:32:00Z"),
    });
    expect(projected.status).toBe("sent");
    expect(projected.error).toBeUndefined();
    expect(projected.body.includes("\n")).toBe(mode === "preserved");
  },
);

describe("native reply_to_email", () => {
  it("is a registered sending write", () => {
    const tool = nativeInstantlyWrites.find((entry) => entry.name === "reply_to_email");
    expect(tool?.toolName).toBe("native_instantly_reply_to_email");
    expect(tool?.readOnly).toBe(false);
    expect(tool?.description).toContain("confirmation card");
    expect(isNativeInstantlyWrite("native_instantly_reply_to_email")).toBe(true);
    expect(isNativeInstantlyWrite("native_instantly_get_email")).toBe(true);
  });

  // Maintainer 12-10: a follow-up to someone already emailed who has not answered continues
  // their thread, like a reply to someone who has.
  const OWN = { ...ORIGINAL, ue_type: 1, from_address_email: ORIGINAL.eaccount, to_address_email_list: "Ada@example.test" };
  const followUp = (recordedTo: string) =>
    vi.fn(async (method: string, path: string) => {
      if (method === "GET" && path === `/emails/${ORIGINAL.id}`) return OWN;
      if (method === "GET" && path === "/accounts/team%40example.test") return ACTIVE_MAILBOX;
      if (method === "POST" && path === "/emails/forward") return { id: "sent-2", to_address_email_list: recordedTo };
      throw new Error(`unexpected ${method} ${path}`);
    });
  const sendFollowUp = (rest: ReturnType<typeof followUp>) =>
    runInstantlyWrite({} as never, rest as never, context, "server", "native_instantly_reply_to_email", {
      reply_to_uuid: ORIGINAL.id,
      body: { text: "Add me on WeChat" },
    });

  it("follows up on the mailbox's own email to its one recipient, named explicitly", async () => {
    // A reply would go to the replied email's sender (the mailbox itself, per the provider docs).
    const rest = followUp("ada@example.test");
    await expect(sendFollowUp(rest)).resolves.toMatchObject({ id: "sent-2" });
    expect(rest).toHaveBeenLastCalledWith("POST", "/emails/forward", expect.objectContaining({
      reply_to_uuid: ORIGINAL.id,
      to_address_email_list: "ada@example.test",
      include_original_body: false,
      subject: expect.stringMatching(/^Re: /),
    }));
  });

  it("reports a follow-up the provider addressed to someone else as not received", async () => {
    await expect(sendFollowUp(followUp("team@example.test"))).rejects.toThrow(
      /addressed this follow-up to team@example.test, not ada@example.test/,
    );
  });

  it("refuses an email with no single correspondent before the provider sends anything", async () => {
    const rest = vi.fn(async () => ({ ...OWN, to_address_email_list: "a@example.test, b@example.test" }));
    await expect(sendFollowUp(rest as never)).rejects.toThrow(/latest email in this person's thread/);
    expect(rest).toHaveBeenCalledExactlyOnceWith("GET", `/emails/${ORIGINAL.id}`);
  });

  it("reads the original, checks the mailbox and posts the documented reply body", async () => {
    const rest = vi.fn(async (method: string, path: string) => {
      if (method === "GET" && path === `/emails/${ORIGINAL.id}`) return ORIGINAL;
      if (method === "GET" && path === "/accounts/team%40example.test")
        return ACTIVE_MAILBOX;
      if (method === "POST" && path === "/emails/reply") return { id: "sent-1" };
      throw new Error(`unexpected ${method} ${path}`);
    });
    const result = await runInstantlyWrite(
      {} as never,
      rest as never,
      context,
      "server",
      "native_instantly_reply_to_email",
      {
        reply_to_uuid: ORIGINAL.id,
        body: { text: "收到，谢谢" },
        cc_address_email_list: "copy@example.test",
      },
    );
    expect(result).toEqual({ id: "sent-1" });
    expect(rest).toHaveBeenLastCalledWith("POST", "/emails/reply", {
      reply_to_uuid: ORIGINAL.id,
      eaccount: "team@example.test",
      subject: "Re: Founding Engineer",
      body: { text: "收到，谢谢", html: "<p>收到，谢谢</p>" },
      cc_address_email_list: "copy@example.test",
    });
  });

  it("refuses a mailbox that does not hold the original email", async () => {
    const rest = vi.fn(async (method: string, path: string) => {
      if (path === `/emails/${ORIGINAL.id}`) return ORIGINAL;
      if (path.startsWith("/accounts/")) return { email: "other@example.test" };
      throw new Error(`unexpected ${method} ${path}`);
    });
    await expect(
      runInstantlyWrite(
        {} as never,
        rest as never,
        context,
        "server",
        "native_instantly_reply_to_email",
        {
          reply_to_uuid: ORIGINAL.id,
          eaccount: "other@example.test",
          body: { text: "hi" },
        },
      ),
    ).rejects.toThrow("is not in the other@example.test mailbox");
    expect(rest).not.toHaveBeenCalledWith("POST", "/emails/reply", expect.anything());
  });

  it.each([
    { subject: "{{jobTitle}}", body: { text: "Thanks, Ada" } },
    { body: { text: "Hi {{firstName}}" } },
    { body: { text: "Thanks", html: "<p>{{missing}}</p>" } },
  ])("explains an unresolved reply field before checking the sender", async (fields) => {
    const read = vi.fn();
    await expect(
      describeReplyToEmail(read, { reply_to_uuid: ORIGINAL.id, ...fields }),
    ).rejects.toThrow("Fill it with the known recipient details");
    expect(read).not.toHaveBeenCalled();
  });

  it("describes the reply card without naming the vendor", async () => {
    const display = await describeReplyToEmail(async () => ORIGINAL, {
      reply_to_uuid: ORIGINAL.id,
      body: { text: "收到，谢谢" },
    });
    expect(display).toMatchObject({
      to: "ada@example.test",
      from: "team@example.test",
      subject: "Re: Founding Engineer",
      inReplyTo: "Re: Founding Engineer, 2026-10-22T00:59:00Z",
      body: "收到，谢谢",
    });
    expect(JSON.stringify(display)).not.toContain("Instantly");
    // Audit 11-26: a Cc was sent but not on the card the recruiter approved.
    const copied = await describeReplyToEmail(async () => ORIGINAL, {
      reply_to_uuid: ORIGINAL.id,
      body: { text: "Thanks" },
      cc_address_email_list: "Hiring Lead <lead@client.test>, coordinator@client.test",
    });
    expect(copied.cc).toEqual(["lead@client.test", "coordinator@client.test"]);
  });
});

describe("activation card for one person's own first email", () => {
  const campaign = {
    id: "c-1",
    name: "Founding Engineer",
    status: 0,
    email_list: ["me@x.test"],
    sequences: [
      { steps: [{ variants: [{ subject: "{{rk_subject}}", body: "<p>{{rk_body}}</p>" }] }] },
    ],
  };
  const role = { subject: "Founding role", body: "Hi {{firstName}},\n\nOpen to a chat?" };
  const leads = [
    {
      id: "l1",
      email: "ada@x.test",
      first_name: "Ada",
      payload: { rk_subject: "Ada, your compiler work", rk_body: "Hi Ada,<br /><br />Just you." },
    },
    {
      id: "l2",
      email: "bob@x.test",
      first_name: "Bob",
      payload: { rk_subject: "Founding role", rk_body: "Hi Bob,<br /><br />Open to a chat?" },
    },
  ];
  const read = async (tool: string) =>
    tool === "native_instantly_get_campaign" ? campaign : { items: leads };
  const binding = { leads: {}, roleEmail: role, drafts: {} };

  it("shows that person's own email, which is what their variables hold", async () => {
    const display = await describeCampaignActivation(read, "c-1", null, binding, ["Ada"]);
    expect(display.recipients).toEqual([
      {
        name: "Ada",
        email: "ada@x.test",
        firstEmail: { subject: "Ada, your compiler work", body: "Hi Ada,<br /><br />Just you." },
      },
    ]);
    // Nobody on this card gets the role's email, so it is not shown.
    expect(display).not.toHaveProperty("firstEmail");
    expect(display.refusal).toBeUndefined();
  });

  it("shows the only enabled first email and refuses an unassigned A/B variant for Send now", async () => {
    const variants = [
      { subject: "Old", body: "Disabled email", v_disabled: true },
      { subject: "Live", body: "Current email", v_disabled: false },
    ];
    const preview = () =>
      describeCampaignActivation(
        async (tool) =>
          tool === "native_instantly_get_campaign"
            ? { status: 1, email_gap: 10, sequences: [{ steps: [{ variants }] }] }
            : { items: leads },
        "c-1",
        null,
        null,
        undefined,
        true,
      );
    expect((await preview()).firstEmail).toEqual({ subject: "Live", body: "Current email" });
    variants[0]!.v_disabled = false;
    expect((await preview()).refusal).toContain("single first email");
  });

  it("never substitutes the entire waiting queue for a named send-now", async () => {
    const active = async (tool: string) => tool === "native_instantly_get_campaign"
      ? { ...campaign, status: 1, email_gap: 10 }
      : { items: leads };
    const display = await describeCampaignActivation(active, "c-1", null, binding, ["Ada"], true);
    expect(display.recipients.some((r) => r.email === "bob@x.test")).toBe(false);
    expect(display.refusal).toBeDefined();
  });

  it("shows people a send card adds on confirmation before they are in the campaign", async () => {
    // Stage f2551dea: the send card added its people before it was confirmed, so a cancelled
    // card left them in the role's sending. Now they are on the card from a dry run only.
    const cy = { email: "cy@x.test", first_name: "Cy" };
    const display = await describeCampaignActivation(read, "c-1", null, binding, ["Ada", "Cy"], false, [cy]);
    expect(display.refusal).toBeUndefined();
    expect(display.recipients.map((recipient) => recipient.email)).toEqual(["ada@x.test", "cy@x.test"]);
    expect(display.recipients[1]?.firstEmail).toEqual({
      subject: "Founding role",
      body: expect.stringContaining("Hi Cy,"),
    });
    // Without that dry run, Cy is not one of the role's people and nothing is sent.
    const before = await describeCampaignActivation(read, "c-1", null, binding, ["Ada", "Cy"]);
    expect(before.refusal).toContain("Cy");
  });

  it("refuses to email anyone whose name the email needs and nobody knows", async () => {
    // User 12-19: a lead saved with no first name would have been greeted "Hi ,".
    const nameless = {
      id: "l3",
      email: "cy@x.test",
      payload: { rk_subject: "Founding role", rk_body: "Hi ,<br /><br />Open to a chat?" },
    };
    const withNameless = async (tool: string) =>
      tool === "native_instantly_get_campaign" ? campaign : { items: [...leads, nameless] };
    const display = await describeCampaignActivation(withNameless, "c-1", null, binding);
    expect(display.refusal).toContain("cy@x.test");
    expect(display.refusal).toContain("{{firstName}}");
    // A plain follow-up with the variable is checked too, for every recipient.
    const later = {
      ...campaign,
      sequences: [
        {
          steps: [
            ...campaign.sequences[0]!.steps,
            { delay: 3, variants: [{ subject: "", body: "Hi {{firstName}}, circling back." }] },
          ],
        },
      ],
    };
    const own = await describeCampaignActivation(
      async (tool) =>
        tool === "native_instantly_get_campaign" ? later : { items: [leads[0], nameless] },
      "c-1",
      null,
      { ...binding, drafts: { "cy@x.test": { subject: "Hi", body: "Hello there" } } },
    );
    expect(own.refusal).toContain("cy@x.test");
  });

  it("shows the email saved for that person even before the mail service returns it", async () => {
    // Gate deb21fb1, stop-after-approve: the card read the mail service right after a save, so
    // the copy check at approval saw different text and refused three approved cards.
    const saved = { subject: "Ada, a new note", body: "Hi Ada,\n\nNewer copy." };
    const display = await describeCampaignActivation(
      read,
      "c-1",
      null,
      { ...binding, drafts: { "ada@x.test": saved } },
      ["Ada"],
    );
    expect(display.recipients[0]?.firstEmail).toEqual({
      subject: "Ada, a new note",
      body: "Hi Ada,<br /><br />Newer copy.",
    });
  });

  it("shows the real email when the campaign comes from get_campaign, never its step label", async () => {
    // get_campaign labels the variable-only step for agents (#1247); the card read the label.
    const fromTool = async (tool: string) =>
      tool === "native_instantly_get_campaign"
        ? { ...campaign, sequences: ownEmailSequences(campaign.sequences) }
        : { items: leads };
    const display = await describeCampaignActivation(fromTool, "c-1", null, binding);
    expect(JSON.stringify(display)).not.toContain(OWN_EMAIL_STEP);
    expect(display.recipients[0]?.firstEmail?.subject).toBe("Ada, your compiler work");
    expect(display.recipients[1]?.firstEmail?.subject).toBe("Founding role");
  });

  it("names the sending mailbox from get_campaign when no role says it", async () => {
    const { email_list: _, ...rest } = campaign;
    const fromTool = async (tool: string) =>
      tool === "native_instantly_get_campaign"
        ? { ...rest, sendingMailbox: ["me@x.test"] }
        : { items: leads };
    const display = await describeCampaignActivation(fromTool, "c-1", null, null, ["ada@x.test"]);
    expect(display.mailbox).toBe("me@x.test");
  });

  it("shows the role's email filled in for each person who keeps it, never its variables", async () => {
    // Audit 11-26: the card showed the raw {{firstName}} instead of what each person receives.
    const display = await describeCampaignActivation(read, "c-1", null, binding);
    expect(display.recipients.map((r) => r.firstEmail)).toEqual([
      { subject: "Ada, your compiler work", body: "Hi Ada,<br /><br />Just you." },
      { subject: "Founding role", body: "<p>Hi Bob,</p><p>Open to a chat?</p>" },
    ]);
    expect(display).not.toHaveProperty("firstEmail");
    expect(JSON.stringify(display)).not.toContain("{{");
  });

  it("shows every follow-up the campaign will send, filled in for each person", async () => {
    // Audit 11-26: steps 2 and 3 went out without ever being on the card the recruiter approved.
    const plain = {
      id: "c-2",
      name: "Founding Engineer",
      status: 0,
      email_list: ["me@x.test"],
      sequences: [
        {
          steps: [
            // The mail service keeps each wait on the step before it (instantly-step-delays.ts).
            { delay: 3, delay_unit: "days", variants: [{ subject: "Founding role", body: "<p>Hi there</p>" }] },
            {
              delay: 1,
              delay_unit: "days",
              variants: [{ subject: "", body: "<p>Bumping this</p>" }],
            },
            {
              delay: 0,
              delay_unit: "days",
              variants: [{ subject: "Last note", body: "<p>{{firstName}}, closing the loop</p>" }],
            },
          ],
        },
      ],
    };
    const display = await describeCampaignActivation(
      async (tool) => (tool === "native_instantly_get_campaign" ? plain : { items: leads }),
      "c-2",
    );
    expect(display.firstEmail).toEqual({ subject: "Founding role", body: "<p>Hi there</p>" });
    expect(display).not.toHaveProperty("followUps");
    expect(display.recipients.map((r) => r.followUps)).toEqual(
      ["Ada", "Bob"].map((name) => [
        { after: "3 days after the email before", subject: "", body: "<p>Bumping this</p>" },
        {
          after: "1 day after the email before",
          subject: "Last note",
          body: `<p>${name}, closing the loop</p>`,
        },
      ]),
    );
    const same = await describeCampaignActivation(
      async (tool) =>
        tool === "native_instantly_get_campaign"
          ? { ...plain, sequences: [{ steps: plain.sequences[0]!.steps.slice(0, 2) }] }
          : { items: leads },
      "c-2",
    );
    expect(same.followUps).toEqual([
      { after: "3 days after the email before", subject: "", body: "<p>Bumping this</p>" },
    ]);
    expect(same.recipients.every((r) => !r.followUps && !r.firstEmail)).toBe(true);
  });

  it("shows a waiting person the email the send will add for them", async () => {
    const display = await describeCampaignActivation(
      async (tool) =>
        tool === "native_instantly_get_campaign" ? { ...campaign, status: 1 } : { items: leads },
      "c-1",
      null,
      {
        ...binding,
        staged: { zoe: { email: "zoe@x.test", first_name: "Zoe" } },
        drafts: { "zoe@x.test": { subject: "Zoe, hello", body: "Hi Zoe" } },
      },
      ["zoe@x.test"],
    );
    expect(display.recipients).toEqual([
      {
        name: "Zoe",
        email: "zoe@x.test",
        firstEmail: { subject: "Zoe, hello", body: "Hi Zoe" },
      },
    ]);
  });

  it("refuses a card for someone whose variables hold no email", async () => {
    const display = await describeCampaignActivation(
      async (tool) =>
        tool === "native_instantly_get_campaign"
          ? campaign
          : { items: [...leads, { id: "l3", email: "cy@x.test", first_name: "Cy" }] },
      "c-1",
      null,
      binding,
      ["cy@x.test"],
    );
    expect(display.refusal).toMatch(/No first email is saved for Cy/);
    expect(display.recipients).toEqual([]);
  });
});

describe("native campaign analytics", () => {
  it("reads exact campaign totals through the existing read-only connection boundary", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const rest = vi.fn(async () => ({
      emails_sent_count: 3,
      open_count_unique: 2,
      reply_count_unique: 1,
    }));
    const tool = nativeInstantlyWrites.find(
      (tool) => tool.toolName === "native_instantly_get_campaign_analytics",
    );
    expect(tool?.readOnly).toBe(true);
    const result = await runInstantlyWrite(
      {} as never,
      rest,
      context,
      "server",
      "native_instantly_get_campaign_analytics",
      { campaign_id: id },
    );
    expect(rest).toHaveBeenCalledWith("GET", `/campaigns/analytics/overview?id=${id}`);
    expect(result).toEqual({
      emails_sent_count: 3,
      open_count_unique: 2,
      reply_count_unique: 1,
      observedAt: expect.any(String),
    });
  });
});

it("says queued people wait for the mailbox's daily limit once it is used up today", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-01T03:40:00.000Z"));
  const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a70";
  try {
    const rest = vi.fn(async (_method: string, path: string) => {
      if (path === `/campaigns/${id}`)
        return {
          id,
          status: 1,
          email_gap: 1,
          email_list: ["sender@example.test"],
          campaign_schedule: {
            schedules: [
              {
                name: "Any time",
                timing: { from: "00:00", to: "23:59" },
                days: { 0: true, 1: true, 2: true, 3: true, 4: true, 5: true, 6: true },
                timezone: "America/Chicago",
              },
            ],
          },
        };
      if (path === "/accounts/sender%40example.test")
        return { email: "sender@example.test", daily_limit: 30 };
      if (
        path ===
        "/accounts/analytics/daily?start_date=2030-01-01&end_date=2030-01-01&emails=sender%40example.test"
      )
        return { items: [{ date: "2030-01-01", email_account: "sender@example.test", sent: 30 }] };
      return {
        items: [
          { email: "a@example.test", status: 1, timestamp_created: "2030-01-01T02:32:00.000Z" },
          { email: "b@example.test", status: 1, timestamp_created: "2030-01-01T02:32:00.000Z" },
        ],
      };
    });
    const result = (await runInstantlyWrite(
      {} as never,
      rest,
      context,
      "server",
      "native_instantly_get_campaign",
      { campaign_id: id },
    )) as Record<string, unknown>;
    expect(result.sendingToday).toEqual({
      limit: 30,
      sent: 30,
      left: 0,
      resetsAt: "2030-01-02T00:00:00.000Z",
    });
    expect(String(result.state)).toContain("daily limit");
    expect(String(result.state)).not.toContain("at the latest");
  } finally {
    vi.useRealTimers();
  }
});

it.each(["success", "503"])(
  "reconciles every approved recipient when the next campaign page returns %s",
  async (outcome) => {
    const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
    const roster = ["riley@example.test", "jules@example.test", "sam@example.test"];
    const sentAt = "2030-01-01T00:00:00.000Z";
    const prisma = {
      $queryRaw: vi.fn(async (parts: TemplateStringsArray) =>
        parts[0]?.includes("SELECT result")
          ? [{ result: { campaignId: id, recipients: roster } }]
          : [],
      ),
    };
    const rest = vi.fn(async (_method: string, path: string, args?: Record<string, unknown>) => {
      if (path === `/campaigns/${id}`) return { id, status: 2 };
      if (path !== "/leads/list") throw new Error("Unexpected provider path");
      if (!args?.starting_after)
        return {
          items: [
            { email: roster[0], timestamp_last_contact: sentAt },
            { email: roster[2], timestamp_last_contact: null },
          ],
          next_starting_after: "next",
        };
      if (outcome === "503") throw new Error("Provider page unavailable (503)");
      return {
        items: [{ email: roster[1], timestamp_last_contact: sentAt }],
        next_starting_after: null,
      };
    });
    const result = await runInstantlyWrite(
      prisma as never,
      rest as never,
      context,
      "server",
      "native_instantly_get_campaign",
      { campaign_id: id },
      { campaigns: new Set([id]), mailboxes: new Set() },
    );
    expect(rest).toHaveBeenCalledWith("POST", "/leads/list", {
      campaign: id,
      limit: 100,
      starting_after: "next",
    });
    expect(result).toMatchObject({
      emailed: outcome === "503" ? [roster[0]] : roster.slice(0, 2),
      notEmailedYet: [roster[2]],
      unconfirmed: outcome === "503" ? [roster[1]] : [],
      deliveryReadComplete: outcome === "success",
    });
  },
);

it("withholds a send card when its next provider lead page is unavailable", async () => {
  const read = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "native_instantly_get_campaign")
      return { id: "c", status: 0, email_list: ["team@example.test"] };
    if (args.starting_after) throw new Error("Service unavailable");
    return { items: [{ email: "seen@example.test" }], next_starting_after: "next" };
  };
  const display = await describeCampaignActivation(read, "c");
  expect(display.recipients).toEqual([]);
  expect(display.refusal).toMatch(/could not be read/i);
});

it("timestamps a campaign GET before slower lead reads finish", async () => {
  vi.useFakeTimers();
  const started = "2030-01-01T00:00:00.000Z";
  vi.setSystemTime(new Date(started));
  const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
  try {
    const rest = vi.fn(async (_method: string, path: string) => {
      if (path === `/campaigns/${id}`) return { id, name: "Before pause", status: 1 };
      vi.setSystemTime(new Date("2030-01-01T00:00:10.000Z"));
      return { items: [] };
    });
    expect(
      await runInstantlyWrite(
        {} as never,
        rest,
        context,
        "server",
        "native_instantly_get_campaign",
        { campaign_id: id },
      ),
    ).toMatchObject({ id, status: 1, observedAt: started });
  } finally {
    vi.useRealTimers();
  }
});

describe("shared mail account isolation", () => {
  const MINE = "11111111-1111-4111-8111-111111111111";
  const THEIRS = "22222222-2222-4222-8222-222222222222";
  const NEW = "33333333-3333-4333-8333-333333333333";
  const account = () =>
    vi.fn(async (method: string, path: string) =>
      method === "POST" && path === "/campaigns" ? { id: NEW } : { ok: true, path },
    );

  it("shows only this account's own mailboxes in the daily sending counts", async () => {
    const rest = vi.fn(async () => ({
      items: [
        { email_account: "mine@example.test", sent: 3 },
        { email_account: "theirs@example.test", sent: 9 },
      ],
    }));
    const own = ownedInstantlyRest(rest as never, {
      campaigns: new Set(),
      mailboxes: new Set(["mine@example.test"]),
    });
    await expect(
      own("GET", "/accounts/analytics/daily?start_date=2030-01-01&end_date=2030-01-01"),
    ).resolves.toEqual({ items: [{ email_account: "mine@example.test", sent: 3 }] });
  });

  it("uses a mailbox the account took during this call, and still refuses another account's", async () => {
    const rest = account();
    const held = ["mine@example.test"];
    const own = ownedInstantlyRest(rest as never, {
      campaigns: new Set([MINE]),
      mailboxes: new Set(held),
      mailboxesNow: async () => held,
    });
    held.push("pool@example.test");
    await expect(
      own("PATCH", `/campaigns/${MINE}`, { email_list: ["mine@example.test", "pool@example.test"] }),
    ).resolves.toMatchObject({ ok: true });
    await expect(own("GET", "/accounts/pool%40example.test")).resolves.toBeDefined();
    await expect(
      own("PATCH", `/campaigns/${MINE}`, { email_list: ["theirs@example.test"] }),
    ).rejects.toThrow("mailbox");
  });

  it("reads and changes only this account's own campaigns", async () => {
    const rest = account();
    const own = ownedInstantlyRest(rest as never, {
      campaigns: new Set([MINE]),
      mailboxes: new Set(),
    });
    await expect(own("GET", `/campaigns/${MINE}`)).resolves.toMatchObject({ ok: true });
    await expect(own("POST", `/campaigns/${MINE}/activate`)).resolves.toMatchObject({ ok: true });
    await expect(own("POST", "/leads/list", { campaign: MINE })).resolves.toMatchObject({
      ok: true,
    });
    for (const [method, path, body] of [
      ["GET", `/campaigns/${THEIRS}`],
      ["POST", `/campaigns/${THEIRS}/pause`],
      ["PATCH", `/campaigns/${THEIRS}`, {}],
      ["GET", `/campaigns/analytics/overview?id=${THEIRS}`],
      ["POST", "/leads/list", { contacts: ["ada@example.test"] }],
      ["POST", "/leads/list", { campaign: THEIRS }],
      ["POST", "/leads/add", { campaign_id: THEIRS, leads: [] }],
      ["POST", "/leads/update-interest-status", { lead_email: "ada@example.test" }],
      ["GET", "/workspaces/current"],
    ] as const)
      await expect(own(method, path, body)).rejects.toThrow("does not belong to this account");
    expect(rest).toHaveBeenCalledTimes(3);
  });

  it("owns a campaign a parallel call bound after this call started", async () => {
    const rest = account();
    const bound = new Set<string>();
    const own = ownedInstantlyRest(rest as never, {
      campaigns: new Set(),
      mailboxes: new Set(),
      campaignsNow: async () => bound,
    });
    await expect(own("GET", `/campaigns/${MINE}`)).rejects.toThrow(
      "does not belong to this account",
    );
    bound.add(MINE);
    await expect(own("GET", `/campaigns/${MINE}`)).resolves.toMatchObject({ ok: true });
    await expect(own("GET", `/campaigns/${THEIRS}`)).rejects.toThrow(
      "does not belong to this account",
    );
  });

  it("adds people to its own campaign without checking the rest of the shared account", async () => {
    const rest = account();
    const own = ownedInstantlyRest(rest as never, {
      campaigns: new Set([MINE]),
      mailboxes: new Set(),
    });
    await own("POST", "/leads/add", { campaign_id: MINE, leads: [], skip_if_in_workspace: true });
    expect(rest).toHaveBeenCalledWith("POST", "/leads/add", {
      campaign_id: MINE,
      leads: [],
      skip_if_in_workspace: false,
    });
  });

  it("never finds another account's campaign by name and owns the one it creates", async () => {
    const rest = account();
    const own = ownedInstantlyRest(rest as never, { campaigns: new Set(), mailboxes: new Set() });
    await expect(own("GET", "/campaigns?search=Founding%20Engineer&limit=100")).resolves.toEqual({
      items: [],
    });
    await own("POST", "/campaigns", { name: "Founding Engineer" });
    await expect(own("GET", `/campaigns/${NEW}`)).resolves.toMatchObject({ ok: true });
    expect(rest).toHaveBeenCalledTimes(2);
  });

  it("refuses a raw campaign create in a role and other accounts' campaigns", async () => {
    const rest = account();
    const inRole = {
      run: {
        findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: "role-1" } })),
      },
    };
    await expect(
      runInstantlyWrite(
        inRole as never,
        rest as never,
        { ...(context as object), runId: "run-1" } as never,
        "server",
        "native_instantly_create_campaign",
        {},
        { campaigns: new Set(), mailboxes: new Set(["me@ours.test"]) },
      ),
    ).rejects.toThrow("ensure_role_campaign");
    await expect(
      runInstantlyWrite(
        {} as never,
        rest as never,
        context,
        "server",
        "native_instantly_get_campaign",
        { campaign_id: THEIRS },
        { campaigns: new Set([MINE]), mailboxes: new Set() },
      ),
    ).rejects.toThrow("does not belong to this account");
    expect(rest).not.toHaveBeenCalled();
  });

  it("lists and uses only this account's own sending mailboxes", async () => {
    const rest = vi.fn(async (method: string, path: string) =>
      path.startsWith("/accounts?")
        ? { items: [{ email: "Me@Ours.test" }, { email: "them@other.test" }] }
        : method === "POST" && path === "/campaigns"
          ? { id: NEW }
          : { ok: true },
    );
    const own = ownedInstantlyRest(rest as never, {
      campaigns: new Set([MINE]),
      mailboxes: new Set(["me@ours.test"]),
    });
    await expect(own("GET", "/accounts?limit=100")).resolves.toEqual({
      items: [{ email: "Me@Ours.test" }],
    });
    await expect(own("GET", "/accounts/me%40ours.test")).resolves.toEqual({ ok: true });
    await expect(own("POST", "/campaigns", { email_list: ["me@ours.test"] })).resolves.toEqual({
      id: NEW,
    });
    for (const [method, path, body] of [
      ["GET", "/accounts/them%40other.test"],
      ["POST", "/campaigns", { email_list: ["them@other.test"] }],
      ["PATCH", `/campaigns/${MINE}`, { email_list: ["me@ours.test", "them@other.test"] }],
      ["POST", "/emails/reply", { eaccount: "them@other.test", reply_to_uuid: MINE }],
    ] as const)
      await expect(own(method, path, body)).rejects.toThrow("mailbox does not belong");
  });

  it("finds the campaigns and senders this connection owns", async () => {
    const legacy = "33333333-3333-4333-8333-333333333333";
    // A role-less one-off campaign from before role campaigns had their own table.
    const findMany = vi.fn(async () => [
      { result: { campaignId: legacy, eaccount: "x@ours.test" } },
      { result: null },
    ]);
    const bound = vi.fn(async () => [{ campaignId: MINE }, { campaignId: MINE }]);
    const senders = vi.fn(async () => [{ email: "second@ours.test" }]);
    await expect(
      ownedInstantly(
        {
          $queryRaw: findMany,
          recruitingRoleCampaign: { findMany: bound },
          recruitingSendingMailbox: { findMany: senders },
        } as never,
        "s",
        "server",
        "owner",
      ),
    ).resolves.toEqual({ campaigns: [MINE, legacy].sort(), mailboxes: ["second@ours.test"] });
    expect(findMany).toHaveBeenCalledOnce();
    expect(findMany.mock.calls[0]?.slice(1)).toEqual([
      "s",
      "instantly-direct-campaign:server:",
      "server",
      "s",
      "owner",
    ]);
    expect(bound).toHaveBeenCalledWith({
      where: { spaceId: "s", userId: "owner", mcpServerId: "server" },
      select: { campaignId: true },
    });
    expect(senders).toHaveBeenCalledWith({
      where: { spaceId: "s", userId: "owner", mcpServerId: "server" },
      select: { email: true },
    });
  });
});

describe("reply sender checks before card creation", () => {
  it("checks the exact existing campaign sender without provisioning or POSTing", async () => {
    const original = { ...ORIGINAL, campaign_id: "campaign-proof" };
    const findUnique = vi.fn(async ({ where }: any) =>
      where.campaignId === "campaign-proof" ? { eaccount: ORIGINAL.eaccount } : null,
    );
    const prisma = {
      run: { findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: "role-proof" } })) },
      sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: { findFirst: vi.fn(async () => null) },
      externalEffect: { findUnique: vi.fn(async () => null) },
      recruitingRoleCampaign: { findUnique },
    };
    const rest = vi.fn(async () => ({ email: ORIGINAL.eaccount, status: 1, setup_pending: false }));
    await expect(
      requireReplySendingMailboxReady(
        prisma as never,
        rest,
        { spaceId: "s", userId: "u", botId: "b", runId: "run-proof" } as never,
        "source-proof",
        original,
        ORIGINAL.eaccount,
      ),
    ).resolves.toMatchObject({ usable: true });
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          key: "instantly-role-campaign:source-proof:role-proof",
          spaceId: "s",
          userId: "u",
          roleId: "role-proof",
          mcpServerId: "source-proof",
          campaignId: "campaign-proof",
        },
      }),
    );
    expect(rest.mock.calls).toEqual([["GET", "/accounts/team%40example.test"]]);
    rest.mockResolvedValueOnce({ email: ORIGINAL.eaccount, status: 0, setup_pending: true });
    await expect(
      requireReplySendingMailboxReady(
        prisma as never, rest,
        { spaceId: "s", userId: "u", botId: "b", runId: "run-proof" } as never,
        "source-proof", original, ORIGINAL.eaccount,
      ),
    ).rejects.toMatchObject({ code: "sender_not_ready", email: ORIGINAL.eaccount });
  });
  it("replies from an older one-off campaign's mailbox, made before every email had a role", async () => {
    // Audit 11-26: replying in the main chat to a one-off campaign's email failed
    // sender_unavailable, since only role campaign records were taken as proof.
    const original = { ...ORIGINAL, campaign_id: "one-off" };
    const findUnique = vi.fn(async ({ where }: any) =>
      where.idempotencyKey === "instantly-direct-campaign:source-proof:one-off" &&
      where.AND?.[1]?.result?.equals === "one-off"
        ? { result: { eaccount: ORIGINAL.eaccount, campaignId: "one-off" } }
        : null,
    );
    const prisma = {
      run: { findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: null } })) },
      sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: { findFirst: vi.fn(async () => null) },
      externalEffect: { findUnique },
      recruitingRoleCampaign: { findUnique: vi.fn(async () => null) },
    };
    const rest = vi.fn(async () => ({ email: ORIGINAL.eaccount, status: 1, setup_pending: false }));
    await expect(
      requireReplySendingMailboxReady(
        prisma as never,
        rest,
        { spaceId: "s", userId: "u", botId: "b", runId: "run-proof" } as never,
        "source-proof",
        original,
        ORIGINAL.eaccount,
      ),
    ).resolves.toMatchObject({ usable: true });
    // Another campaign's email in the same mailbox is still refused.
    await expect(
      requireReplySendingMailboxReady(
        prisma as never,
        rest,
        { spaceId: "s", userId: "u", botId: "b", runId: "run-proof" } as never,
        "source-proof",
        { ...original, campaign_id: "foreign" },
        ORIGINAL.eaccount,
      ),
    ).rejects.toThrow("sender_unavailable");
  });
  it("returns a blocked sender check from the read-only email tool", async () => {
    const prisma = { externalEffect: { findMany: vi.fn(async () => []) } };
    const rest = vi.fn(async () => ORIGINAL);
    const result = await runInstantlyWrite(
      prisma as never,
      rest as never,
      context,
      "source",
      "native_instantly_get_email",
      { id: ORIGINAL.id, check_sender: true },
      { campaigns: new Set(), mailboxes: new Set() },
    );
    expect(result).toMatchObject({
      replySenderCheck: { ready: false, error: "sender_unavailable" },
    });
    expect(rest.mock.calls).toHaveLength(1);
  });
});

it.each([false, true])(
  "rechecks the prior campaign's exact sender immediately before POST (anchor changed: %s)",
  async (changed) => {
    let reads = 0;
    const original = { ...ORIGINAL, campaign_id: "campaign-proof" };
    const prisma = {
      run: { findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: "role-proof" } })) },
      sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      // An account plan limits do not apply to, so no pool mailbox is claimed.
      $queryRaw: vi.fn(async () => [{ exempt: true }]),
      externalEffect: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      recruitingRoleCampaign: {
        findUnique: vi.fn(async (input: any) =>
          input.where.campaignId === "campaign-proof" ? { eaccount: ORIGINAL.eaccount } : null,
        ),
        findFirst: vi.fn(async () => null),
      },
    };
    const rest = vi.fn(async (method: string, path: string) => {
      if (path === `/emails/${ORIGINAL.id}`)
        return {
          ...original,
          campaign_id: changed && ++reads > 1 ? "foreign-campaign" : original.campaign_id,
        };
      if (method === "GET" && path.startsWith("/accounts/"))
        return { email: ORIGINAL.eaccount, status: 1, setup_pending: false };
      if (method === "POST" && path === "/emails/reply") return { id: "sent-proof" };
      throw new Error("Unexpected provider request");
    });
    const owned = { campaigns: new Set([original.campaign_id]), mailboxes: new Set<string>() };
    const result = runInstantlyWrite(
      prisma as never,
      rest,
      { spaceId: "s", userId: "u", runId: "run-proof" } as never,
      "source-proof",
      "native_instantly_reply_to_email",
      { reply_to_uuid: ORIGINAL.id, body: { text: "Exact approved reply" } },
      owned,
    );
    if (changed) await expect(result).rejects.toThrow("sender_unavailable");
    else await expect(result).resolves.toEqual({ id: "sent-proof" });
    expect(rest.mock.calls.filter((call) => call[0] === "POST")).toHaveLength(changed ? 0 : 1);
    expect(owned.mailboxes.size).toBe(0);
  },
);

it.each(["native_instantly_get_email", "native_instantly_ensure_role_campaign"])(
  "takes a pool mailbox for a new plan account only on a real mail request (%s)",
  async (toolName) => {
    // Orca-Pursue L25: a preview may not open a hidden mailbox order. A read on an account with no
    // sender claims nothing from the pool; a real request still does, on its first call.
    const sql: string[] = [];
    const prisma: Record<string, any> = {
      sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
      recruitingRoleCampaign: { findFirst: vi.fn(async () => null) },
      externalEffect: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      accountMailboxOrder: { findUnique: vi.fn(async () => null) },
      $executeRaw: vi.fn(async () => 0),
      $queryRaw: vi.fn(async (parts: TemplateStringsArray) => {
        const text = parts.join("?");
        sql.push(text);
        if (text.includes("rakazo_account_operator")) return [{ exempt: false }];
        if (text.includes("rakazo_account_plan"))
          return [{ planId: "free", planName: "Free", mailboxLimit: 1, mailboxes: 0, purchasedMailboxes: 0,
            contactedPeople: 0, shortlistedPeople: 0, emailLookups: 0 }];
        return [];
      }),
    };
    prisma.$transaction = vi.fn(async (run: (tx: unknown) => unknown) => run(prisma));
    const rest = vi.fn(async () => ORIGINAL);
    await runInstantlyWrite(
      prisma as never,
      rest as never,
      { spaceId: "s", userId: "u", botId: "b", runId: "run-preview" } as never,
      "source",
      toolName,
      toolName === "native_instantly_get_email" ? { id: ORIGINAL.id } : {},
      { campaigns: new Set(), mailboxes: new Set() },
    ).catch(() => undefined);
    const claimed = sql.some((text) => text.includes("rakazo_claim_pool_mailbox"));
    expect(claimed).toBe(toolName !== "native_instantly_get_email");
  },
);

it("requires positive read-only sender proof and does not echo an unsupported sender error", async () => {
  const read = vi.fn(async () => ({
    ...ORIGINAL,
    replySenderCheck: { ready: false, error: "private-provider-id" },
  }));
  const result = await describeReplyToEmail(read, {
    reply_to_uuid: ORIGINAL.id,
    body: { text: "Exact reply" },
  });
  expect(read).toHaveBeenCalledWith("native_instantly_get_email", {
    id: ORIGINAL.id,
    check_sender: true,
  });
  expect(result.refusal).toBe("sender_unavailable");
  const missing = await describeReplyToEmail(async () => ORIGINAL, {
    reply_to_uuid: ORIGINAL.id,
    body: { text: "Exact reply" },
  });
  expect(missing.refusal).toBe("sender_unavailable");
});

describe("nextSendWindow", () => {
  const weekdays = (timezone: string, from = "09:00", to = "17:00", name = "Weekdays") => ({
    campaign_schedule: {
      schedules: [
        {
          name,
          timing: { from, to },
          days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
          timezone,
        },
      ],
    },
  });

  it("is now inside the hours and the next weekday start outside them", () => {
    const chicago = weekdays("America/Chicago");
    expect(nextSendWindow(chicago, new Date("2026-11-13T16:00:00Z"))).toEqual({ now: true });
    // Thursday 22:32 in Chicago, when the first two roles' sends were confirmed.
    expect(nextSendWindow(chicago, new Date("2026-11-13T04:32:00Z"))).toEqual({
      now: false,
      at: "2026-11-13T15:00:00.000Z",
      local: "Fri Nov 13 09:00 America/Chicago",
    });
    // Friday after hours waits for Monday.
    expect(nextSendWindow(chicago, new Date("2026-11-14T00:00:00Z"))).toMatchObject({
      at: "2026-11-16T15:00:00.000Z",
      local: "Mon Nov 16 09:00 America/Chicago",
    });
  });

  it("keeps the wall-clock start across a daylight-saving change", () => {
    // Saturday before US clocks fall back (2026-11-01): Monday 09:00 is UTC-6, not UTC-5.
    expect(
      nextSendWindow(weekdays("America/Chicago"), new Date("2026-10-31T18:00:00Z")),
    ).toMatchObject({ at: "2026-11-02T15:00:00.000Z" });
  });

  it.each([
    ["2026-12-02T03:59:00Z", true],
    ["2026-12-02T04:00:00Z", "2026-12-02T17:00:00.000Z"],
    ["2026-07-08T02:59:00Z", true],
    ["2026-07-08T03:00:00Z", "2026-07-08T16:00:00.000Z"],
    ["2026-03-07T04:01:00Z", "2026-03-09T16:00:00.000Z"],
    ["2026-10-31T03:01:00Z", "2026-11-02T17:00:00.000Z"],
  ] as const)("keeps a 20:00 Pacific cutoff at %s across PST and PDT", (clock, expected) => {
    const pacific = weekdays("America/Boise", "10:00", "21:00", "Custom (Pacific)");
    const next = nextSendWindow(pacific, new Date(clock));
    expect(next).toMatchObject(expected === true ? { now: true } : { now: false, at: expected });
  });

  it("finds the first opening across all of the provider's saved windows", () => {
    const first = weekdays("America/Chicago").campaign_schedule.schedules[0]!;
    const split = {
      campaign_schedule: {
        schedules: [
          { ...first, timing: { from: "08:00", to: "09:00" } },
          { ...first, timing: { from: "14:00", to: "16:00" } },
        ],
      },
    };
    expect(nextSendWindow(split, new Date("2026-11-13T18:00:00Z"))).toMatchObject({
      now: false,
      at: "2026-11-13T20:00:00.000Z",
    });
    expect(nextSendWindow(split, new Date("2026-11-13T21:00:00Z"))).toEqual({ now: true });
  });

  it("names Pacific hours in Pacific time and is null without a readable schedule", () => {
    const pacific = weekdays("America/Boise", "10:00", "18:00", "Weekdays (Pacific)");
    expect(nextSendWindow(pacific, new Date("2026-11-13T06:30:00Z"))).toMatchObject({
      local: "Fri Nov 13 09:00 Pacific time",
    });
    expect(nextSendWindow({}, new Date())).toBeNull();
    expect(nextSendWindow(weekdays("Not/AZone"), new Date())).toBeNull();
  });
});

describe("the send card's time", () => {
  const schedule = {
    schedules: [
      {
        name: "Weekdays",
        timing: { from: "09:00", to: "17:00" },
        days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
        timezone: "America/Chicago",
      },
    ],
  };
  const read = async (tool: string) =>
    tool === "native_instantly_get_campaign"
      ? { name: "Role", status: 0, email_list: ["team@x.test"], campaign_schedule: schedule }
      : { items: [{ id: "l1", email: "ada@x.test", first_name: "Ada" }] };

  it("shows the saved window for ordinary approval and now for explicit send-now", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-13T06:30:00Z"));
    try {
      const none = await describeCampaignActivation(read, "c-1", null, { leads: {} });
      expect(none.schedule).toBe(
        "Fri Nov 13 09:00 America/Chicago (Weekdays 09:00-17:00 America/Chicago)",
      );
      const chosen = await describeCampaignActivation(read, "c-1", null, {
        leads: {},
        sendHours: "weekdays_9_to_5",
      });
      expect(chosen.schedule).toBe(
        "Fri Nov 13 09:00 America/Chicago (Weekdays 09:00-17:00 America/Chicago)",
      );
      const now = await describeCampaignActivation(
        async (tool) =>
          tool === "native_instantly_get_campaign"
            ? { name: "Role", status: 1, email_list: ["team@x.test"], campaign_schedule: schedule }
            : {
                items: [
                  { id: "l1", email: "ada@x.test", first_name: "Ada" },
                  {
                    id: "l2",
                    email: "bo@x.test",
                    first_name: "Bo",
                    timestamp_last_contact: "2026-11-12T15:00:00Z",
                  },
                ],
              },
        "c-1",
        null,
        { leads: {}, sendHours: "weekdays_9_to_5" },
        undefined,
        true,
      );
      // The send-now card lists only who is still waiting, and when they would have gone out.
      expect(now.recipients.map((r) => r.email)).toEqual(["ada@x.test"]);
      expect(now.schedule).toBe("Now, instead of Fri Nov 13 09:00 America/Chicago");
      // A role not sending yet: send-now is its first send to the named people, at once.
      const first = await describeCampaignActivation(read, "c-1", null, { leads: {} }, undefined, true);
      expect(first.refusal).toBeUndefined();
      expect(first.recipients.map((r) => r.email)).toEqual(["ada@x.test"]);
      expect(first.schedule).toBe("Now, instead of Fri Nov 13 09:00 America/Chicago");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("email service rate limit", () => {
  const limited = (retryAfter?: string) =>
    new Response(JSON.stringify({ message: "Too many requests" }), {
      status: 429,
      headers: retryAfter ? { "retry-after": retryAfter } : {},
    });

  it("waits as Retry-After says and reads again", async () => {
    vi.useFakeTimers();
    try {
      const calls: number[] = [];
      const rest = instantlyRest(
        async () => {
          calls.push(Date.now());
          return calls.length === 1 ? limited("2") : Response.json({ items: [] });
        },
        "any-key",
        new AbortController().signal,
      );
      const read = rest("GET", "/emails?search=thread:t1");
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(read).resolves.toEqual({ items: [] });
      expect(calls).toHaveLength(2);
      expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails as rate-limited after its bounded retries", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const rest = instantlyRest(
        async () => {
          calls += 1;
          return limited("1");
        },
        "any-key",
        new AbortController().signal,
      );
      const read = rest("GET", "/emails?search=thread:t1");
      const outcome = expect(read).rejects.toMatchObject({
        status: 429,
        message: expect.stringContaining("rate-limited"),
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await outcome;
      expect(calls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait past its budget when Retry-After is longer", async () => {
    let calls = 0;
    const rest = instantlyRest(
      async () => {
        calls += 1;
        return limited("600");
      },
      "any-key",
      new AbortController().signal,
    );
    await expect(rest("GET", "/emails")).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(1);
  });

  it("never repeats a write", async () => {
    let calls = 0;
    const rest = instantlyRest(
      async () => {
        calls += 1;
        return limited("1");
      },
      "any-key",
      new AbortController().signal,
    );
    await expect(rest("POST", "/emails/reply", {})).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(1);
  });
});

describe("emulated outreach mail service", () => {
  it("timestamps each queued email inside the saved window even when the clock jumps overnight", async () => {
    let now = new Date("2026-12-02T04:01:00Z");
    const mail = new InstantlyEmulator([{ email: "me@mail.test" }], () => now);
    const rest = instantlyRest(
      (url, init) => mail.fetch(url, init),
      "test",
      new AbortController().signal,
    );
    const campaign = await rest("POST", "/campaigns", {
      name: "Friday",
      email_gap: 1,
      email_list: ["me@mail.test"],
      campaign_schedule: {
        schedules: [
          {
            name: "Friday",
            timezone: "America/Boise",
            timing: { from: "10:00", to: "21:00" },
            days: { "5": true },
          },
        ],
      },
      sequences: [{ steps: [{ variants: [{ subject: "Hi", body: "Hello" }] }] }],
    });
    await rest("POST", "/leads/add", {
      campaign_id: campaign.id,
      leads: [{ email: "first@x.test" }, { email: "second@x.test" }],
    });
    await rest("POST", `/campaigns/${campaign.id}/activate`);
    const times = async () =>
      (
        (await rest("GET", `/emails?campaign_id=${campaign.id}`)).items as {
          timestamp_email: string;
        }[]
      )
        .map((mail) => mail.timestamp_email)
        .sort();
    now = new Date("2026-12-04T16:59:00Z");
    expect(await times()).toEqual([]);
    now = new Date("2026-12-04T17:00:00Z");
    expect(await times()).toEqual(["2026-12-04T17:00:00.000Z"]);
    now = new Date("2026-12-04T17:05:00Z");
    expect(await times()).toEqual(["2026-12-04T17:00:00.000Z", "2026-12-04T17:01:00.000Z"]);
  });

  it("queues a confirmed send, emails one person per gap, and holds the rest once paused", async () => {
    let now = new Date("2026-11-20T15:00:00Z");
    const mail = new InstantlyEmulator([{ email: "me@mail.test" }], () => now);
    const rest = instantlyRest(
      (url, init) => mail.fetch(url, init),
      "any-key",
      new AbortController().signal,
    );
    const campaign = await rest("POST", "/campaigns", {
      name: "Role",
      email_gap: 1,
      email_list: ["me@mail.test"],
      sequences: [{ steps: [{ variants: [{ subject: "Hi {{first_name}}", body: "Hello" }] }] }],
    });
    const added = await rest("POST", "/leads/add", {
      campaign_id: campaign.id,
      leads: [
        { email: "Ada@x.test", first_name: "Ada" },
        { email: "ben@x.test", first_name: "Ben" },
      ],
    });
    expect(added.created_leads).toHaveLength(2);
    await rest("POST", `/campaigns/${campaign.id}/activate`);
    const contacted = async () =>
      (
        (await rest("POST", "/leads/list", { campaign: campaign.id })).items as Record<
          string,
          unknown
        >[]
      )
        .filter((lead) => lead.timestamp_last_contact)
        .map((lead) => lead.email);
    expect(await contacted()).toEqual([]);
    now = new Date("2026-11-20T15:02:30Z");
    expect(await contacted()).toEqual(["ada@x.test"]);
    await rest("POST", `/campaigns/${campaign.id}/pause`);
    now = new Date("2026-11-20T16:30:00Z");
    expect(await contacted()).toEqual(["ada@x.test"]);
    const sent = await rest("GET", `/emails?campaign_id=${campaign.id}`);
    expect(sent.items).toMatchObject([{ subject: "Hi Ada", lead: "ada@x.test" }]);
    await expect(rest("GET", "/accounts/other@mail.test")).rejects.toMatchObject({ status: 404 });
  });

  it("files a candidate's answer in the sent email's thread, in a page the product can read", async () => {
    let now = new Date("2026-11-20T15:00:00Z");
    const mail = new InstantlyEmulator([{ email: "me@mail.test" }], () => now);
    const rest = instantlyRest(
      (url, init) => mail.fetch(url, init),
      "any-key",
      new AbortController().signal,
    );
    const campaign = await rest("POST", "/campaigns", {
      name: "Role",
      email_list: ["me@mail.test"],
      sequences: [{ steps: [{ variants: [{ subject: "Data role", body: "Hi {{firstName}}" }] }] }],
    });
    await rest("POST", "/leads/add", {
      campaign_id: campaign.id,
      leads: [{ email: "ada@x.test", first_name: "Ada" }],
    });
    await rest("POST", `/campaigns/${campaign.id}/activate`);
    now = new Date("2026-11-20T15:03:00Z");
    const [sent] = mail.outbox();
    expect(sent?.body).toEqual({ text: "Hi Ada" });
    now = new Date("2026-11-20T15:10:00Z");
    const reply = mail.receive({ replyTo: String(sent!.id), text: "Interested, what is the pay?" });
    const page = readInstantlyEmailPage(
      await rest("GET", `/emails?campaign_id=${campaign.id}&search=thread:${sent!.thread_id}`),
    );
    expect(page?.items.map((email) => [email.ue_type, email.subject])).toEqual([
      [2, "Re: Data role"],
      [1, "Data role"],
    ]);
    expect(page?.next_starting_after).toBeUndefined();
    expect(reply).toMatchObject({
      from_address_email: "ada@x.test",
      to_address_email_list: "me@mail.test",
    });
    const leads = await rest("POST", "/leads/list", { campaign: campaign.id });
    expect(leads.items).toMatchObject([{ email_reply_count: 1 }]);
    const request = {
      reply_to_uuid: String(reply.id),
      eaccount: "me@mail.test",
      to: "ada@x.test",
      subject: "Re: Data role",
      body_text: "About $200k.",
      skip_validation: false as const,
    };
    const answered = await rest("POST", "/emails/reply", {
      ...request,
      body: { text: request.body_text },
    });
    expect(classifyInstantlyReplyReceipt(request, reply, answered).status).toBe("sent_recorded");
  });
});

describe("the role's emails", () => {
  it("lets a follow-up leave its subject empty to reply in the first email's thread", () => {
    const followUp = { subject: "", body: "Following up", delay_days: 3 };
    expect(Steps.parse([{ subject: "A role", body: "Hi" }, followUp])[1]?.subject).toBe("");
    expect(Steps.safeParse([{ subject: " ", body: "Hi" }, followUp]).success).toBe(false);
  });
});

describe("test emails from the role's saved emails", () => {
  it("identifies the actual route before the agent requests a test card", () => {
    const tool = nativeInstantlyWrites.find((entry) => entry.name === "send_test_email");
    expect(tool?.description).toContain("outreach_mailbox");
    expect(tool?.description).toContain("personal inbox");
  });

  const campaign = {
    sequences: [
      {
        steps: [
          { delay: 3, variants: [{ subject: "Hi {{firstName}}", body: "<p>Hi {{firstName}}, a role</p>" }] },
          { delay: 0, variants: [{ subject: "", body: "<p>Following up, {{firstName}}</p>" }] },
        ],
      },
    ],
  };

  it("sends each asked email as written, or as one person gets it, in the first email's thread", () => {
    expect(composeTestEmails({ campaign, binding: null, steps: [1, 2] })).toEqual([
      { step: 1, subject: "[Test] Hi {{firstName}}", html: "<p>Hi {{firstName}}, a role</p>" },
      { step: 2, subject: "[Test] Re: Hi {{firstName}}", html: "<p>Following up, {{firstName}}</p>" },
    ]);
    const person = testPerson("maya@x.test", [{ email: "maya@x.test", first_name: "Maya" }], undefined);
    expect(composeTestEmails({ campaign, binding: null, person, steps: [2] })).toEqual([
      { step: 2, subject: "[Test] Re: Hi Maya", html: "<p>Following up, Maya</p>" },
    ]);
    expect(() => composeTestEmails({ campaign, binding: null, steps: [3] })).toThrow(
      "there is no email 3",
    );
    expect(() => testPerson("zoe@x.test", [], undefined)).toThrow("not in this role's sending list");
  });

  it("fills a test sent as nobody in particular for the first named person, else the recruiter", () => {
    const recruiter = { email: "me+test@x.test", name: "Noah Reed Liu" };
    const leads = [{ email: "nameless@x.test" }, { email: "maya@x.test", first_name: "Maya" }];
    expect(sampleTestPerson(leads, undefined, recruiter)).toMatchObject({ first_name: "Maya" });
    const staged = { "drew@x.test": { email: "drew@x.test", first_name: "Drew" } };
    expect(sampleTestPerson([], staged, recruiter)).toMatchObject({ first_name: "Drew" });
    const own = sampleTestPerson([], undefined, recruiter);
    expect(own).toEqual({ email: "me+test@x.test", first_name: "Noah", last_name: "Reed Liu" });
    expect(composeTestEmails({ campaign, binding: null, person: own, steps: [1] })[0]?.html).toBe(
      "<p>Hi Noah, a role</p>",
    );
    expect(sampleTestPerson([], undefined, { email: "me@x.test", name: null })).toEqual({
      email: "me@x.test",
    });
  });

  it("keeps each follow-up's wait on the step before it, as the mail service reads it", () => {
    // Stage 12-20: steps saved as delays [0, 3, 4] sent the second email 1.5 minutes after the
    // first; the provider's step delay is the wait before the NEXT email.
    expect(providerDelays([0, 3, 4])).toEqual([3, 4, 0]);
    expect(daysBeforeSteps([{ delay: 3 }, { delay: 4 }, { delay: 0 }])).toEqual([0, 3, 4]);
  });

  it("reads the saved emails back as text, in order, with each follow-up's wait", () => {
    expect(savedRoleEmails(campaign, null)).toEqual([
      { subject: "Hi {{firstName}}", body: "Hi {{firstName}}, a role" },
      { subject: "", body: "Following up, {{firstName}}", daysAfter: 3 },
    ]);
  });

  it("tests emails not saved on the role as written, all of them by default", () => {
    const drafts = [
      { subject: "A role", body: "Hi there\n\nMore" },
      { subject: "", body: "Following up" },
    ];
    expect(composeTestEmails({ campaign: undefined, binding: null, drafts })).toEqual([
      { step: 1, subject: "[Test] A role", html: "<p>Hi there</p><p>More</p>" },
      { step: 2, subject: "[Test] Re: A role", html: "<p>Following up</p>" },
    ]);
  });

  it("takes a first email that reads each person's own text from the role's saved record", () => {
    const templated = {
      sequences: [{ steps: [{ variants: [{ subject: OWN_EMAIL_STEP, body: OWN_EMAIL_STEP }] }] }],
    };
    const binding = {
      roleEmail: { subject: "A role, {{firstName}}", body: "Hi {{firstName}}\n\nMore" },
      drafts: { "abe@x.test": { subject: "Abe's own", body: "Just for Abe" } },
    };
    expect(composeTestEmails({ campaign: templated, binding })[0]).toEqual({
      step: 1,
      subject: "[Test] A role, {{firstName}}",
      html: "<p>Hi {{firstName}}</p><p>More</p>",
    });
    const abe = testPerson("abe@x.test", [{ email: "abe@x.test", first_name: "Abe" }], undefined);
    expect(composeTestEmails({ campaign: templated, binding, person: abe })[0]?.subject).toBe(
      "[Test] Abe's own",
    );
  });

  it("lets the shared stage put an outside person on a draft send, and refuses only its activation", async () => {
    vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "true");
    try {
      const mail = new InstantlyEmulator([{ email: "me@mail.test" }], () => new Date("2026-11-20T15:00:00Z"));
      const rest = instantlyRest((url, init) => mail.fetch(url, init), "k", new AbortController().signal);
      const campaign = await rest("POST", "/campaigns", {
        name: "Role",
        email_list: ["me@mail.test"],
        sequences: [{ steps: [{ variants: [{ subject: "Hi", body: "Hello" }] }] }],
      });
      const added = await rest("POST", "/leads/add", {
        campaign_id: campaign.id,
        leads: [{ email: "ada@gmail.com" }],
      });
      expect(added.created_leads).toHaveLength(1);
      await expect(rest("POST", `/campaigns/${campaign.id}/activate`)).rejects.toThrow("@wekruit.com");
      expect(mail.outbox()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a test to an outside address on the shared stage", () => {
    vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "true");
    try {
      expect(() =>
        testEmailRequest({ to: ["someone@gmail.com"] }, "team@example.test", [
          { step: 1, subject: "[Test] Hi", html: "<p>Hi</p>" },
        ]),
      ).toThrow("@wekruit.com");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
