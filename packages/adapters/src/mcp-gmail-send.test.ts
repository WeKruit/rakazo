import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolGate } from "./agent-session/tool-gate.js";
import { buildApprovalAskBlock } from "./approval-ask.js";
import { GMAIL_THREAD_SIGNALS, gmailRawMessage } from "./gmail-message.js";
import { gmailReplyApprovalArgs } from "./gmail-reply-approval.js";
import { McpConnector } from "./mcp-connector.js";
import { OWN_MAILBOX_DAILY_SENDS } from "./own-mailbox-sends.js";

const GMAIL = {
  id: "gmail-1",
  slug: "gmail",
  name: "Gmail",
  transport: "streamable_http",
  endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
  secretId: "secret-1",
  args: [],
  revision: 3,
};
const context = {
  spaceId: "w1",
  userId: "u1",
  botId: "outreach",
  signal: new AbortController().signal,
};
const route = {
  connectorId: "mcp",
  resourceId: GMAIL.id,
  resourceRevision: GMAIL.revision,
  toolName: "send_message",
};
const network = {
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

function decode(raw: string) {
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const [head, body] = text.split("\r\n\r\n");
  return {
    head: head!,
    body: Buffer.from(body!.replace(/\r\n/g, ""), "base64").toString("utf8"),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("Gmail send from the recruiter's own mailbox", () => {
  it("writes a plain-text email to one person, with a non-ASCII subject intact", () => {
    const mail = decode(
      gmailRawMessage({
        from: "recruiter@example.test",
        to: "a@example.test",
        subject: "职位 · Hello",
        body: "Hi Ada,\n\nThanks.",
      }),
    );
    expect(mail.head).toContain("From: recruiter@example.test");
    expect(mail.head).toContain("To: a@example.test");
    expect(mail.head).toContain(
      `Subject: =?UTF-8?B?${Buffer.from("职位 · Hello").toString("base64")}?=`,
    );
    expect(mail.body).toBe("Hi Ada,\n\nThanks.");
    expect(mail.head).not.toContain("In-Reply-To");
  });

  it("offers send_message on a Gmail grant that allows it and sends it over Gmail's REST API", async () => {
    const requests: { url: string; body?: unknown; auth: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        requests.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          auth: new Headers(init?.headers).get("authorization"),
        });
        if (url.endsWith("/profile"))
          return Response.json({ emailAddress: "recruiter@example.test" });
        if (url.includes("/threads/"))
          return Response.json({
            messages: [
              {
                payload: {
                  headers: [
                    { name: "Subject", value: "Hi" },
                    { name: "Message-ID", value: "<m1@mail.test>" },
                  ],
                },
              },
            ],
          });
        return Response.json({ id: "sent-1", threadId: "t1" });
      }),
    );
    const assignment = {
      botId: "outreach",
      serverId: GMAIL.id,
      spaceId: "w1",
      userId: "u1",
      allowAllTools: false,
      allowedTools: ["get_message", "send_message"],
      server: GMAIL,
    };
    // An account with no product sending mailbox.
    const mailboxes: Record<string, unknown>[] = [];
    /** Earlier sends from this mailbox, as their effects record them. */
    const ownSends: { result: unknown; updatedAt: Date }[] = [];
    const prisma = {
      mcpServer: { count: vi.fn(async () => 1), findFirst: vi.fn(async () => ({ slug: "gmail" })) },
      botMcpServer: { findFirst: vi.fn(async () => assignment) },
      sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: { findMany: vi.fn(async () => mailboxes) },
      externalEffect: {
        findMany: vi.fn(async ({ where }: { where: { kind?: unknown } }) =>
          typeof where.kind === "object" ? ownSends : [],
        ),
        // The recruiter asked that stopped@example.test never be contacted again.
        findUnique: vi.fn(async ({ where }: { where: { idempotencyKey: string } }) =>
          where.idempotencyKey === 'outreach-contact-stop:["w1","u1","stopped@example.test"]'
            ? { spaceId: "w1", kind: "outreach_contact_stop", status: "completed" }
            : where.idempotencyKey === "send"
              ? {
                  spaceId: "w1",
                  status: "executing",
                  result: { gmailMailbox: "recruiter@example.test" },
                }
              : null,
        ),
      },
      $queryRaw: vi.fn(async () => []),
      thread: { findFirst: vi.fn(async () => ({ activeRecruitingRoleId: null })) },
      run: { findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: null } })) },
    };
    let sentToday = 0;
    Object.assign(prisma.externalEffect, { count: vi.fn(async () => sentToday) });
    const connector = new McpConnector(prisma as never, {} as never, { network }, {
      providerFor: vi.fn(async () => ({ tokens: async () => ({ access_token: "tok-1" }) })),
    } as never);
    const run = async (args: Record<string, unknown>) => {
      const events = [];
      for await (const event of connector.execute(
        { tool: "mcp__gmail__send_message", route, args, executionId: "send" },
        context as never,
      ))
        events.push(event);
      return events;
    };

    expect(
      await run({ to: ["a@example.test", "b@example.test"], subject: "Hi", body: "Hello" }),
    ).toEqual([{ type: "error", message: expect.stringMatching(/^Email not sent\. Invalid/) }]);
    expect(requests).toHaveLength(0);

    const [sent] = await run({
      to: ["a@example.test"],
      subject: "Re: Hi",
      body: "Following up.",
    });
    expect(sent).toEqual({
      type: "result",
      data: {
        structuredContent: {
          sent: true,
          from: "recruiter@example.test",
          to: "a@example.test",
          subject: "Re: Hi",
          sentAt: expect.any(String),
          messageId: "sent-1",
          threadId: "t1",
        },
      },
    });
    const send = requests.find((request) => request.url.endsWith("/messages/send"))!;
    expect(send.auth).toBe("Bearer tok-1");
    expect(send.body).not.toHaveProperty("threadId");
    const mail = decode((send.body as { raw: string }).raw);
    expect(mail.head).toContain("From: recruiter@example.test");
    expect(mail.head).not.toContain("In-Reply-To:");
    expect(mail.body).toBe("Following up.");
    expect(JSON.stringify(sent)).not.toContain("tok-1");

    // Audit 11-26: own-mailbox sends skipped the checks a campaign send makes. Someone stopped is
    // never emailed, and a second new email to someone already emailed waits for the recruiter.
    // The session's before_tool checks refuse them, so the send never reaches this connector.
    const checked = requests.length;
    const gate = createToolGate({
      prisma: prisma as never,
      spaceId: "w1",
      userId: "u1",
      threadId: "t1",
      graphical: false,
      route: () => route,
      disabledBuiltinTools: new Set(),
      loadOwnerToolRules: async () => [],
      connectedProviders: [],
      readOnly: () => false,
    });
    const check = (args: Record<string, unknown>) =>
      gate({
        runId: "run-1",
        toolCallId: "c1",
        toolName: "mcp__gmail__send_message",
        args: args as never,
      });
    await expect(
      check({ to: ["stopped@example.test"], subject: "Hi", body: "Hello" }),
    ).resolves.toEqual({
      reason: expect.stringMatching(/never be contacted again/),
    });
    ownSends.push({
      result: (sent as { data: unknown }).data,
      updatedAt: new Date("2026-11-25T10:00:00Z"),
    });
    await expect(
      check({ to: ["A@example.test"], subject: "Hi again", body: "Hello" }),
    ).resolves.toEqual({
      reason: expect.stringMatching(/already emailed a@example\.test/),
    });
    await expect(
      check({ to: ["new@example.test"], subject: "Hi", body: "Hello" }),
    ).resolves.toBeUndefined();
    // The daily limit that keeps the recruiter's own mailbox from being flagged.
    sentToday = OWN_MAILBOX_DAILY_SENDS;
    await expect(
      check({ to: ["new@example.test"], subject: "Hi", body: "Hello" }),
    ).resolves.toEqual({
      reason: expect.stringMatching(/already sent 50 emails/),
    });
    sentToday = 0;
    expect(requests).toHaveLength(checked);

    // An account with an outreach mailbox set up sends through it, never the recruiter's own email.
    const sends = requests.length;
    mailboxes.push({
      email: "jo@send.example.test",
      displayName: "Jo",
      domain: "send.example.test",
      attached: true,
      emailProvider: null,
    });
    expect(await run({ to: ["a@example.test"], subject: "Hi", body: "Hello" })).toEqual([
      { type: "error", message: expect.stringMatching(/outreach mailbox/) },
    ]);
    expect(requests).toHaveLength(sends);
  });
});

describe("Gmail send outcome and reply threading", () => {
  /** A connector whose Gmail answers through `answer`, with earlier sends in `effects`. */
  function fixture(answer: (url: string) => Promise<Response> | Response, profile?: () => string) {
    const requests: { url: string; body?: { raw: string; threadId?: string } }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return url.endsWith("/profile")
          ? Response.json({ emailAddress: profile?.() ?? "recruiter@example.test" })
          : answer(url);
      }),
    );
    const assignment = {
      botId: "outreach",
      serverId: GMAIL.id,
      spaceId: "w1",
      userId: "u1",
      allowAllTools: false,
      allowedTools: ["send_message"],
      server: GMAIL,
    };
    const effects: {
      id?: string;
      status: string;
      request: unknown;
      result: unknown;
      createdAt?: Date;
      updatedAt: Date;
    }[] = [];
    const byKey = new Map<
      string,
      { id: string; spaceId: string; status: string; result: unknown }
    >();
    byKey.set("send", {
      id: "current",
      spaceId: "w1",
      status: "executing",
      result: { gmailMailbox: "recruiter@example.test" },
    });
    const prisma = {
      mcpServer: { count: vi.fn(async () => 1), findFirst: vi.fn(async () => ({ slug: "gmail" })) },
      botMcpServer: { findFirst: vi.fn(async () => assignment) },
      sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
      externalEffect: {
        findMany: vi.fn(async ({ where }: { where: { kind?: unknown; status?: unknown } }) =>
          typeof where.kind === "object"
            ? effects.filter((effect) =>
                typeof where.status === "object"
                  ? (where.status as { in: string[] }).in.includes(effect.status)
                  : effect.status === where.status,
              )
            : [],
        ),
        // The send's own effect, by its key, and the card's saved reply headers on it.
        findUnique: vi.fn(
          async ({ where }: { where: { idempotencyKey: string } }) =>
            byKey.get(where.idempotencyKey) ?? null,
        ),
        updateMany: vi.fn(
          async ({ where, data }: { where: { id: string; status: string }; data: object }) => {
            const effect = [...byKey.values(), ...effects].find(
              (e) => "id" in e && e.id === where.id && e.status === where.status,
            );
            if (effect) Object.assign(effect, data);
            return { count: effect ? 1 : 0 };
          },
        ),
        count: vi.fn(async () => 0),
      },
      $queryRaw: vi.fn(async () => []),
      thread: { findFirst: vi.fn(async () => ({ activeRecruitingRoleId: null })) },
      run: { findFirst: vi.fn(async () => null) },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network }, {
      providerFor: vi.fn(async () => ({ tokens: async () => ({ access_token: "tok-1" }) })),
    } as never);
    const run = async (args: Record<string, unknown>) => {
      const events = [];
      for await (const event of connector.execute(
        { tool: "mcp__gmail__send_message", route, args, executionId: "send" },
        context as never,
      ))
        events.push(event);
      return events;
    };
    const gate = createToolGate({
      prisma: prisma as never,
      spaceId: "w1",
      userId: "u1",
      threadId: "t1",
      graphical: false,
      route: () => route,
      disabledBuiltinTools: new Set(),
      loadOwnerToolRules: async () => [],
      connectedProviders: [],
      readOnly: () => false,
    });
    const check = (args: Record<string, unknown>) =>
      gate({
        runId: "run-1",
        toolCallId: "c1",
        toolName: "mcp__gmail__send_message",
        args: args as never,
      });
    return { requests, effects, byKey, run, check, prisma, connector };
  }
  const email = { to: ["a@example.test"], subject: "Hi", body: "Hello" };

  // Audit 11-29 D1: a send that timed out after Gmail took the request was reported as
  // "Email not sent." and could go out twice. An uncertain request is never treated as not sent.
  it("reports a send that timed out after the request left as outcome unknown", async () => {
    const timedOut = fixture((url) => {
      if (url.endsWith("/messages/send"))
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return Response.json({});
    });
    expect(await timedOut.run(email)).toEqual([
      { type: "error", message: expect.not.stringMatching(/not sent/), outcome: "uncertain" },
    ]);
    // Gmail failing with 5xx after taking the request is not a refusal either.
    const failed = fixture((url) =>
      url.endsWith("/messages/send")
        ? new Response("backend error", { status: 503 })
        : Response.json({}),
    );
    expect(await failed.run(email)).toEqual([
      { type: "error", message: expect.not.stringMatching(/not sent/), outcome: "uncertain" },
    ]);
    // Gmail's own answer below 500 refused the request, so nothing went out.
    const refused = fixture((url) =>
      url.endsWith("/messages/send")
        ? Response.json({ error: { message: "Invalid To header" } }, { status: 400 })
        : Response.json({}),
    );
    expect(await refused.run(email)).toEqual([
      { type: "error", message: expect.stringMatching(/^Email not sent\./) },
    ]);
  });

  it("holds another email to someone whose earlier email has an unknown outcome", async () => {
    const f = fixture(() => Response.json({}));
    f.effects.push({
      status: "uncertain",
      request: { ...email, to: ["A@example.test"] },
      result: { uncertain: true },
      updatedAt: new Date("2026-11-29T09:30:00Z"),
    });
    await expect(f.check({ ...email, subject: "Hi again" })).resolves.toEqual({
      reason: expect.stringMatching(/a@example\.test.*2026-11-29 09:30 UTC.*unknown/),
    });
    await expect(
      f.check({ to: ["a@example.test"], body: "Following up.", replyThreadId: "18c2f0a1b2" }),
    ).resolves.toEqual({ reason: expect.stringMatching(/unknown/) });
    // Read back from the mailbox as not sent: resend sends it.
    await expect(f.check({ ...email, resend: true })).resolves.toBeUndefined();
    await expect(f.check({ ...email, to: ["b@example.test"] })).resolves.toBeUndefined();
  });

  // Plan R4 (E26): after an unknown outcome, "send it again" (resend) could email the person
  // twice. Stripe: an unknown result is settled from the provider's own state, never by retrying
  // blind; here the mailbox's Sent folder says whether the earlier email went out.
  it("settles an earlier unknown send from the Sent folder before sending again", async () => {
    const earlier = () => ({
      id: "e-old",
      status: "uncertain",
      request: email,
      result: { uncertain: true },
      createdAt: new Date("2026-11-29T09:30:00Z"),
      updatedAt: new Date("2026-11-29T09:30:00Z"),
    });
    const found = fixture((url) =>
      url.includes("/messages?q=")
        ? Response.json({ messages: [{ id: "m-1", threadId: "t-1" }] })
        : Response.json({ id: "m-2", threadId: "t-2" }),
    );
    found.effects.push(earlier());
    expect(await found.run({ ...email, resend: true })).toEqual([
      {
        type: "error",
        message:
          "Nothing was sent: the earlier email to a@example.test (2026-11-29 09:30 UTC) went out; it is in the mailbox's Sent folder.",
      },
    ]);
    expect(found.requests.some((r) => r.url.endsWith("/messages/send"))).toBe(false);
    const search = new URL(found.requests.find((r) => r.url.includes("/messages?q="))!.url);
    expect(search.searchParams.get("q")).toBe(
      `in:sent to:a@example.test after:${Date.parse("2026-11-29T09:29:00Z") / 1000}`,
    );
    expect(found.effects[0]).toMatchObject({
      status: "completed",
      result: { structuredContent: { sent: true, to: "a@example.test", messageId: "m-1" } },
    });
    // Not in the Sent folder: the earlier one did not go out, so this one does.
    const missing = fixture((url) =>
      url.includes("/messages?q=")
        ? Response.json({})
        : Response.json({ id: "m-2", threadId: "t-2" }),
    );
    missing.effects.push(earlier());
    expect(await missing.run({ ...email, resend: true })).toMatchObject([
      { type: "result", data: { structuredContent: { sent: true, messageId: "m-2" } } },
    ]);
    expect(missing.effects[0]).toMatchObject({ status: "failed" });
  });

  // Audit 11-29 D3/D4: a reply carried the model's subject and only the last Message-ID, so it
  // could start a new conversation. Gmail threads guide: the Subject must match, and References
  // is the parent's References plus its Message-ID (RFC 2822 3.6.4).
  it("replies with the thread's subject, In-Reply-To and the full References chain", async () => {
    const header = (name: string, value: string) => ({ name, value });
    const f = fixture((url) =>
      url.includes("/threads/")
        ? Response.json({
            id: "18c2f0a1b2",
            messages: [
              {
                id: "m1",
                labelIds: ["SENT"],
                payload: {
                  headers: [header("Subject", "Data role"), header("Message-ID", "<m1@x.test>")],
                },
              },
              {
                id: "m2",
                labelIds: ["INBOX"],
                payload: {
                  headers: [
                    header("Subject", "Re: Data role"),
                    header("Message-Id", "<m2@x.test>"),
                    header("In-Reply-To", "<m1@x.test>"),
                    header("References", "<m0@x.test> <m1@x.test>"),
                  ],
                },
              },
              {
                id: "d1",
                labelIds: ["DRAFT"],
                payload: { headers: [header("Message-ID", "<draft@x.test>")] },
              },
            ],
          })
        : Response.json({ id: "sent-2", threadId: "18c2f0a1b2" }),
    );
    const args = {
      to: ["a@example.test"],
      body: " Thanks!\n",
      replyThreadId: "18c2f0a1b2",
      subject: "Something the model wrote",
    };
    const effect = { id: "thread-card", spaceId: "w1", status: "intended", result: null };
    f.byKey.set("send", effect);
    await gmailReplyApprovalArgs({
      prisma: f.prisma as never,
      connector: f.connector,
      context: context as never,
      route,
      args,
      effect,
    });
    effect.status = "executing";
    const [sent] = await f.run(args);
    const mail = decode(f.requests.find((r) => r.url.endsWith("/messages/send"))!.body!.raw);
    expect(mail.head).toContain("Subject: Re: Data role");
    expect(mail.head).toContain("In-Reply-To: <m2@x.test>");
    expect(mail.head.replace(/\r\n /g, " ")).toContain(
      "References: <m0@x.test> <m1@x.test> <m2@x.test>",
    );
    expect(mail.head).not.toContain("Something the model wrote");
    expect(mail.body).toBe(" Thanks!\n");
    expect(sent).toMatchObject({
      type: "result",
      data: { structuredContent: { subject: "Re: Data role" } },
    });
  });

  // P17: the recruiter confirms the exact content, so a reply's card shows the subject that goes
  // out. A new provider message must be read and approved before replying.
  it("refuses an approved reply when Gmail received a new message and sends only the revised card", async () => {
    const header = (name: string, value: string) => ({ name, value });
    let messages = [
      {
        id: "m1",
        labelIds: ["SENT"],
        payload: { headers: [header("Subject", "Data role"), header("Message-ID", "<m1@x.test>")] },
      },
    ];
    const f = fixture((url) =>
      url.includes("/threads/")
        ? Response.json({ id: url.includes("abcdef") ? "abcdef" : "18c2f0a1b2", messages })
        : Response.json({ id: "sent-3", threadId: "18c2f0a1b2" }),
    );
    const effect = { id: "effect-1", spaceId: "w1", status: "intended", result: null as unknown };
    f.byKey.set("send", effect);
    const args = { to: ["a@example.test"], body: "Thanks!", replyThreadId: "18c2f0a1b2" };
    const shown = await gmailReplyApprovalArgs({
      prisma: f.prisma as never,
      connector: f.connector,
      context: context as never,
      route,
      args,
      effect,
    });
    expect(shown).toEqual({ ...args, subject: "Re: Data role" });
    const card = buildApprovalAskBlock("effect-1", "mcp__gmail__send_message", shown, [], {
      emailSend: true,
    });
    expect(card.detail).toContain("Re: Data role");
    expect(f.requests.some((r) => r.url.endsWith("/messages/send"))).toBe(false);

    // A new message lands in the thread before the recruiter confirms.
    messages = [
      ...messages,
      {
        id: "m9",
        labelIds: ["INBOX"],
        payload: { headers: [header("Subject", "Other"), header("Message-ID", "<m9@x.test>")] },
      },
    ];
    effect.status = "executing";
    const reads = f.requests.length;
    expect(await f.run(args)).toMatchObject([
      { type: "error", message: expect.stringMatching(/thread changed/i) },
    ]);
    expect(f.requests.slice(reads).some((r) => r.url.includes("/threads/"))).toBe(true);
    expect(f.requests.some((r) => r.url.endsWith("/messages/send"))).toBe(false);
    const next = { id: "effect-2", spaceId: "w1", status: "intended", result: null };
    f.byKey.set("send", next);
    const revised = { ...args, body: "Wednesday works." };
    const nextShown = await gmailReplyApprovalArgs({
      prisma: f.prisma as never,
      connector: f.connector,
      context: context as never,
      route,
      args: revised,
      effect: next,
    });
    expect(nextShown.subject).toBe("Re: Other");
    next.status = "executing";
    await f.run(nextShown);
    const mail = decode(f.requests.find((r) => r.url.endsWith("/messages/send"))!.body!.raw);
    expect(mail.head).toContain("In-Reply-To: <m9@x.test>");
    expect(mail.body).toBe("Wednesday works.");
  });
  it("distinguishes provider messages with the same RFC ID and ignores unsent drafts and read labels", async () => {
    const first = {
      id: "google1",
      labelIds: ["INBOX", "UNREAD"],
      payload: {
        headers: [
          { name: "Message-ID", value: "<shared@example.test>" },
          { name: "Subject", value: "Interview" },
        ],
      },
    };
    let messages = [first];
    const f = fixture((url) =>
      url.includes("/threads/")
        ? Response.json({ id: url.includes("abcdef") ? "abcdef" : "18c2f0a1b2", messages })
        : Response.json({ id: "sent", threadId: "abcdef" }),
    );
    const effect = { id: "card", spaceId: "w1", status: "intended", result: null };
    const args = { to: ["a@example.test"], body: "Understood", replyThreadId: "abcdef" };
    f.byKey.set("send", effect);
    await gmailReplyApprovalArgs({
      prisma: f.prisma as never,
      connector: f.connector,
      context: context as never,
      route,
      args,
      effect,
    });
    effect.status = "executing";
    // A retransmission can carry the same RFC identifier but is a distinct Gmail message.
    messages = [first, { ...first, id: "google2" }];
    await expect(f.run(args)).resolves.toMatchObject([
      { type: "error", message: expect.stringMatching(/thread changed/i) },
    ]);
    expect(f.requests.some((r) => r.url.endsWith("/messages/send"))).toBe(false);
    messages = [
      { ...first, labelIds: ["INBOX"] },
      { ...first, id: "draft", labelIds: ["DRAFT"] },
    ];
    await expect(f.run(args)).resolves.toMatchObject([
      { type: "result", data: { structuredContent: { sent: true } } },
    ]);
  });

  it("refuses a new first email when its approved Gmail sender has changed or was never verified", async () => {
    const f = fixture(
      () => Response.json({ id: "sent" }),
      () => "different@example.test",
    );
    await expect(f.run(email)).resolves.toMatchObject([
      { type: "error", message: expect.stringMatching(/reviewed sender/i) },
    ]);
    f.byKey.delete("send");
    await expect(f.run(email)).resolves.toMatchObject([
      { type: "error", message: expect.stringMatching(/reviewed sender/i) },
    ]);
    expect(f.requests.some((r) => r.url.endsWith("/messages/send"))).toBe(false);
  });

  it("refuses an original reply card after Gmail switches mailbox, even when the same thread is present", async () => {
    let mailbox = "first@example.test";
    const thread = "abcdef";
    const f = fixture(
      (url) =>
        url.includes("/threads/")
          ? Response.json({
              id: thread,
              messages: [
                {
                  id: "same",
                  payload: {
                    headers: [
                      { name: "Subject", value: "Platform role" },
                      { name: "Message-ID", value: "<original@example.test>" },
                    ],
                  },
                },
              ],
            })
          : Response.json({ id: "sent", threadId: thread }),
      () => mailbox,
    );
    const effect = { id: "card", spaceId: "w1", status: "intended", result: null };
    const args = { to: ["riley@example.test"], body: "Thanks", replyThreadId: thread };
    f.byKey.set("send", effect);
    await gmailReplyApprovalArgs({
      prisma: f.prisma as never,
      connector: f.connector,
      context: context as never,
      route,
      args,
      effect,
    });
    expect(effect.result).toMatchObject({ gmailReplyHeaders: { headers: { mailbox } } });
    effect.status = "executing";
    mailbox = "other@example.test";
    await expect(f.run(args)).resolves.toMatchObject([
      { type: "error", message: expect.stringMatching(/mailbox|sender/i) },
    ]);
    expect(f.requests.filter((r) => r.url.endsWith("/messages/send"))).toHaveLength(0);
  });

  it("requires the reviewed thread and a real parent RFC ID before posting a reply", async () => {
    const f = fixture(() =>
      Response.json({
        id: "abcdef",
        messages: [
          { id: "google1", payload: { headers: [{ name: "Subject", value: "Interview" }] } },
        ],
      }),
    );
    const args = { to: ["a@example.test"], body: "Thanks", replyThreadId: "abcdef" };
    const old = {
      id: "old",
      spaceId: "w1",
      status: "executing",
      result: {
        gmailReplyHeaders: {
          replyThreadId: "abcdef",
          headers: {
            subject: "Re: Interview",
            inReplyTo: "<old@example.test>",
            references: ["<old@example.test>"],
          },
        },
      },
    };
    f.byKey.set("send", old);
    await expect(f.run(args)).resolves.toMatchObject([
      { type: "error", message: expect.stringMatching(/new approval/) },
    ]);
    const effect = { id: "new", spaceId: "w1", status: "intended", result: null };
    f.byKey.set("send", effect);
    await expect(
      gmailReplyApprovalArgs({
        prisma: f.prisma as never,
        connector: f.connector,
        context: context as never,
        route,
        args,
        effect,
      }),
    ).rejects.toThrow(/no RFC Message-ID/);
    expect(effect.result).toBeNull();
    expect(f.requests.some((r) => r.url.endsWith("/messages/send"))).toBe(false);
  });
});

describe("Gmail thread signals for the reply check-in", () => {
  it("reads a thread's automatic-mail headers with a read grant, without send rights", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(String(input instanceof Request ? input.url : input));
        return Response.json({
          id: "t1",
          messages: [
            { id: "m1", payload: { headers: [{ name: "Auto-Submitted", value: "auto-replied" }] } },
            { id: "m2", payload: { headers: [] } },
          ],
        });
      }),
    );
    const prisma = {
      mcpServer: { count: vi.fn(async () => 1) },
      botMcpServer: {
        findFirst: vi.fn(async () => ({
          allowAllTools: false,
          allowedTools: ["get_thread"],
          server: GMAIL,
        })),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network }, {
      providerFor: vi.fn(async () => ({ tokens: async () => ({ access_token: "tok-1" }) })),
    } as never);
    const events = [];
    for await (const event of connector.execute(
      {
        tool: GMAIL_THREAD_SIGNALS,
        route: { ...route, toolName: GMAIL_THREAD_SIGNALS },
        args: { threadId: "t1" },
        executionId: "signals",
      },
      context as never,
    ))
      events.push(event);
    expect(events).toEqual([
      {
        type: "result",
        data: {
          threadId: "t1",
          messages: [
            { id: "m1", headers: { "auto-submitted": "auto-replied" } },
            { id: "m2", headers: {} },
          ],
        },
      },
    ]);
    const url = new URL(urls[0]!);
    expect(url.pathname).toBe("/gmail/v1/users/me/threads/t1");
    expect(url.searchParams.get("format")).toBe("metadata");
    expect(url.searchParams.getAll("metadataHeaders")).toContain("Auto-Submitted");
  });
});
