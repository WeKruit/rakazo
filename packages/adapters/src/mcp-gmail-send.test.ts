import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolGate } from "./agent-session/tool-gate.js";
import { gmailRawMessage, McpConnector } from "./mcp-connector.js";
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
        to: "a@example.test",
        subject: "职位 · Hello",
        body: "Hi Ada,\n\nThanks.",
      }),
    );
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
        if (url.includes("/threads/"))
          return Response.json({
            messages: [{ payload: { headers: [{ name: "Message-ID", value: "<m1@mail.test>" }] } }],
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
    // A self-signup account: a credit limit and no product sending mailbox.
    const account = { usageCreditLimit: 10_000 as number | null };
    const mailboxes: { result: unknown }[] = [];
    /** Earlier sends from this mailbox, as their effects record them. */
    const ownSends: { result: unknown; updatedAt: Date }[] = [];
    const prisma = {
      mcpServer: { count: vi.fn(async () => 1) },
      botMcpServer: { findFirst: vi.fn(async () => assignment) },
      user: { findUnique: vi.fn(async () => account) },
      externalEffect: {
        findMany: vi.fn(async ({ where }: { where: { kind?: unknown } }) =>
          typeof where.kind === "object" ? ownSends : mailboxes,
        ),
        // The recruiter asked that stopped@example.test never be contacted again.
        findUnique: vi.fn(async ({ where }: { where: { idempotencyKey: string } }) =>
          where.idempotencyKey === "outreach-contact-stop:w1:stopped@example.test"
            ? { spaceId: "w1", kind: "outreach_contact_stop", status: "completed" }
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
      replyThreadId: "18c2f0a1b2",
    });
    expect(sent).toEqual({
      type: "result",
      data: {
        structuredContent: {
          sent: true,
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
    expect(send.body).toMatchObject({ threadId: "18c2f0a1b2" });
    const mail = decode((send.body as { raw: string }).raw);
    expect(mail.head).toContain("In-Reply-To: <m1@mail.test>");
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

    // Accounts we set up send through their product mailbox, never the recruiter's own email.
    const sends = requests.length;
    for (const onboarded of [
      () => {
        account.usageCreditLimit = null;
      },
      () => {
        account.usageCreditLimit = 10_000;
        mailboxes.push({
          result: {
            email: "jo@send.example.test",
            displayName: "Jo",
            domain: "send.example.test",
            attached: true,
          },
        });
      },
    ]) {
      onboarded();
      expect(await run({ to: ["a@example.test"], subject: "Hi", body: "Hello" })).toEqual([
        { type: "error", message: expect.stringMatching(/outreach mailbox/) },
      ]);
    }
    expect(requests).toHaveLength(sends);
  });
});
