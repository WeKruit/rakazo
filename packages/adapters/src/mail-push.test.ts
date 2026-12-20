import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstantlyEmulator } from "@rakazo/providers/instantly";
import { gmailListed } from "./testing/gmail-user-connection.js";
import {
  INSTANTLY_PUSH_PATH,
  instantlyPushToken,
  isInstantlyPush,
  receiveGmailPush,
  receiveInstantlyPush,
  syncInstantlyReplyWebhooks,
  watchGmailMailboxes,
} from "./mail-push.js";

const API_URL = "https://deploy.example.test";

// Gmail is the swappable mail implementation behind USER_CONNECTIONS; listed again here to keep it covered.
vi.mock("@rakazo/core", () =>
  import("./testing/gmail-user-connection.js").then((m) => m.coreWithGmail()),
);

afterEach(() => vi.unstubAllGlobals());

describe("Instantly reply push", () => {
  it("keeps one webhook per own campaign, and only that campaign's replies are delivered", async () => {
    const mail = new InstantlyEmulator([{ email: "me@mail.test" }], () => new Date(), true);
    const fetch = (url: URL, init: RequestInit) => mail.fetch(url, init);
    const json = (path: string, body: unknown, method = "POST") =>
      mail
        .fetch(new URL(`https://api.instantly.ai/api/v2${path}`), {
          method,
          body: JSON.stringify(body),
        })
        .then((response) => response.json() as Promise<Record<string, unknown>>);
    const campaign = async (lead: string) => {
      const made = await json("/campaigns", {
        name: lead,
        email_list: ["me@mail.test"],
        sequences: [{ steps: [{ variants: [{ subject: "Data role", body: "Hi" }] }] }],
      });
      await json("/leads/add", { campaign_id: made.id, leads: [{ email: lead }] });
      await json(`/campaigns/${made.id}/activate`, {});
      return String(made.id);
    };
    const ours = await campaign("ada@x.test");
    const theirs = await campaign("bo@x.test");
    // Another deployment's webhook in the shared workspace stays.
    await json("/webhooks", {
      target_hook_url: "https://other.test/hook",
      event_type: "reply_received",
    });
    const sync = (campaignIds: string[]) =>
      syncInstantlyReplyWebhooks({ fetch, apiKey: "key-1", apiUrl: API_URL, campaignIds });
    expect(await sync([ours])).toEqual({ added: 1, removed: 0, resumed: 0 });
    expect(await sync([ours])).toEqual({ added: 0, removed: 0, resumed: 0 });

    const delivered: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.startsWith(API_URL)) delivered.push({ url, init });
      return new Response(null, { status: 200 });
    });
    for (const sent of mail.outbox())
      mail.receive({ replyTo: String(sent.id), text: "Interested" });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.url).toBe(`${API_URL}${INSTANTLY_PUSH_PATH}`);
    const headers = delivered[0]!.init.headers as Record<string, string>;
    expect(isInstantlyPush(headers.authorization, "key-1")).toBe(true);
    expect(isInstantlyPush(headers.authorization, "another-key")).toBe(false);
    expect(JSON.parse(String(delivered[0]!.init.body))).toMatchObject({
      event_type: "reply_received",
      campaign_id: ours,
      lead_email: "ada@x.test",
    });
    expect(theirs).not.toBe(ours);

    // A campaign no longer read loses its webhook; the other deployment's is untouched.
    expect(await sync([])).toEqual({ added: 0, removed: 1, resumed: 0 });
    const left = await json("/webhooks", undefined, "GET");
    expect(left.items).toMatchObject([{ target_hook_url: "https://other.test/hook" }]);
  });

  it("registers a newly bound campaign without touching other roles, then reconciles all campaigns", async () => {
    const mail = new InstantlyEmulator([]);
    const fetch = (url: URL, init: RequestInit) => mail.fetch(url, init);
    const sync = (campaignIds: string[], retainUnlisted = false) =>
      syncInstantlyReplyWebhooks({
        fetch,
        apiKey: "key",
        apiUrl: API_URL,
        campaignIds,
        retainUnlisted,
      });
    expect(await sync(["previous"])).toEqual({ added: 1, removed: 0, resumed: 0 });
    expect(await sync(["new"], true)).toEqual({ added: 1, removed: 0, resumed: 0 });
    expect(await sync(["new"], true)).toEqual({ added: 0, removed: 0, resumed: 0 });
    expect(await sync(["previous", "new"])).toEqual({ added: 0, removed: 0, resumed: 0 });
    expect(await sync(["new"])).toEqual({ added: 0, removed: 1, resumed: 0 });
  });

  it("resumes its webhook the service disabled after failed deliveries, so replies keep arriving", async () => {
    const mail = new InstantlyEmulator([]);
    const fetch = (url: URL, init: RequestInit) => mail.fetch(url, init);
    const sync = () =>
      syncInstantlyReplyWebhooks({ fetch, apiKey: "key", apiUrl: API_URL, campaignIds: ["c1"] });
    expect(await sync()).toEqual({ added: 1, removed: 0, resumed: 0 });
    mail.disableWebhooks();
    expect(await sync()).toEqual({ added: 0, removed: 0, resumed: 1 });
    expect(await sync()).toEqual({ added: 0, removed: 0, resumed: 0 });
  });

  it("says when the service refuses webhooks instead of reporting them set up", async () => {
    const fetch = async () => new Response("{}", { status: 402 });
    expect(
      await syncInstantlyReplyWebhooks({ fetch, apiKey: "k", apiUrl: API_URL, campaignIds: ["c"] }),
    ).toEqual({ refused: 402 });
  });

  it("refuses a delivery without this deployment's bearer", () => {
    expect(isInstantlyPush(undefined, "key-1")).toBe(false);
    expect(isInstantlyPush(`Bearer ${instantlyPushToken("key-2")}`, "key-1")).toBe(false);
  });

  it("queues the campaign conversations and only their verified account mailbox", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingRoleCampaign: {
        findMany: vi.fn(async () => [{ id: "rc-1", roleId: "role-1", userId: "u", spaceId: "s" }]),
      },
      thread: { findMany: vi.fn().mockResolvedValueOnce([{ userId: "u", spaceId: "s" }]).mockResolvedValueOnce([
        { id: "account-thread", userId: "u", spaceId: "s", groupId: recruitingGlobalGroupId({ userId: "u", spaceId: "s" }) },
      ]) },
      // A one-off campaign from before every email belonged to a role.
      externalEffect: {
        findMany: vi.fn(async () => [{ run: { threadId: "one-off-thread" } }]),
      },
      recruitingRole: {
        findMany: vi.fn(async () => [{ sourceThreadId: "role-thread" }]),
      },
    } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async (_job: { payload: unknown }) => undefined) };
    expect(
      await receiveInstantlyPush(
        { prisma, jobs },
        { event_type: "reply_received", campaign_id: "c-1" },
      ),
    ).toBe(3);
    expect(jobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([
      { threadId: "one-off-thread" },
      { threadId: "role-thread" },
      { userId: "u", spaceId: "s", roleCampaignId: "rc-1" },
      { threadId: "account-thread" },
    ]);
    // A sent email refreshes the Sent emails rows (the page showed "Waiting to send" for up to
    // 15 minutes after delivery) and reads the conversations' mail, which stores the sent email
    // for the Emails list (PM 12-15: the list stayed empty after delivery); an open changes nothing.
    jobs.enqueue.mockClear();
    expect(
      await receiveInstantlyPush(
        { prisma, jobs },
        { event_type: "email_sent", campaign_id: "c-1" },
      ),
    ).toBe(1);
    expect(jobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([
      { threadId: "one-off-thread" },
      { threadId: "role-thread" },
      { userId: "u", spaceId: "s", roleCampaignId: "rc-1" },
    ]);
    // A notice that names the sent email reads only that email, not the campaign list (the list
    // read is limited to 20 a minute for the whole mail workspace).
    jobs.enqueue.mockClear();
    await receiveInstantlyPush(
      { prisma, jobs },
      { event_type: "email_sent", campaign_id: "c-1", email_id: "e-1" },
    );
    expect(jobs.enqueue.mock.calls.map(([job]) => job)).toEqual([
      expect.objectContaining({
        name: "recruiting_inbox.sent",
        payload: { threadId: "one-off-thread", campaignId: "c-1", emailId: "e-1" },
      }),
      expect.objectContaining({
        name: "recruiting_inbox.sent",
        payload: { threadId: "role-thread", campaignId: "c-1", emailId: "e-1" },
      }),
      expect.objectContaining({ payload: { userId: "u", spaceId: "s", roleCampaignId: "rc-1" } }),
    ]);
    // A notice that carries the email itself passes that copy on, so storing it needs no mail
    // read (stage 49041118: every read of the sent email timed out and the Emails page stayed empty).
    jobs.enqueue.mockClear();
    await receiveInstantlyPush(
      { prisma, jobs },
      {
        event_type: "email_sent",
        campaign_id: "c-1",
        email_id: "e-1",
        workspace: "w-1",
        timestamp: "2026-12-19T18:11:08.000Z",
        email_account: "sender@example.test",
        lead_email: "lead@example.test",
        email_subject: "Intro",
        email_html: "<p>Hello</p>",
      },
    );
    expect(jobs.enqueue.mock.calls[1]?.[0].payload).toEqual({
      threadId: "role-thread",
      campaignId: "c-1",
      emailId: "e-1",
      email: {
        workspace: "w-1",
        eaccount: "sender@example.test",
        to: "lead@example.test",
        subject: "Intro",
        html: "<p>Hello</p>",
        sentAt: "2026-12-19T18:11:08.000Z",
      },
    });
    jobs.enqueue.mockClear();
    expect(
      await receiveInstantlyPush(
        { prisma, jobs },
        { event_type: "email_opened", campaign_id: "c-1" },
      ),
    ).toBe(0);
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("reads the receiving mailbox's account when a reply comes tagged with a campaign that is not its own", async () => {
    // Stage 12-18 a82368c0: a reply to this account's letter came back tagged with a deleted test
    // account's campaign; no conversation here reads that campaign, and the reply sat unread.
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingRoleCampaign: { findMany: vi.fn(async () => []) },
      externalEffect: { findMany: vi.fn(async () => []) },
      recruitingRole: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: { findMany: vi.fn(async () => [{ userId: "u", spaceId: "s" }]) },
      sendingMailboxAssignment: { findUnique: vi.fn(async () => null) },
      thread: { findMany: vi.fn(async () => [
        { id: "account-thread", userId: "u", spaceId: "s", groupId: recruitingGlobalGroupId({ userId: "u", spaceId: "s" }) },
      ]) },
    } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async (_job: { payload: unknown }) => undefined) };
    expect(
      await receiveInstantlyPush(
        { prisma, jobs },
        { event_type: "reply_received", campaign_id: "someone-elses", email_account: "box@x.test" },
      ),
    ).toBe(1);
    expect(jobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([{ threadId: "account-thread" }]);
  });

  it("replaces an older reply-only webhook with one for all of the campaign's events", async () => {
    const mail = new InstantlyEmulator([]);
    const fetch = (url: URL, init: RequestInit) => mail.fetch(url, init);
    const target = `${API_URL}${INSTANTLY_PUSH_PATH}`;
    await mail.fetch(new URL("https://api.instantly.ai/api/v2/webhooks"), {
      method: "POST",
      body: JSON.stringify({ target_hook_url: target, event_type: "reply_received", campaign: "c1" }),
    });
    expect(
      await syncInstantlyReplyWebhooks({ fetch, apiKey: "k", apiUrl: API_URL, campaignIds: ["c1"] }),
    ).toEqual({ added: 1, removed: 1, resumed: 0 });
    const listed = (await (
      await mail.fetch(new URL("https://api.instantly.ai/api/v2/webhooks"), { method: "GET" })
    ).json()) as { items: { event_type: string; campaign: string }[] };
    expect(listed.items).toMatchObject([{ event_type: "all_events", campaign: "c1" }]);
  });
});

describe("Gmail reply push", () => {
  const servers = [
    { id: "s1", spaceId: "sp", userId: "u1", endpoint: "e", secretId: null, revision: 1 },
    { id: "s2", spaceId: "sp", userId: "u2", endpoint: "e", secretId: null, revision: 1 },
  ];

  it("watches no mailbox while Gmail is not a connection users make", async () => {
    gmailListed.value = false;
    try {
      const findMany = vi.fn(async () => servers);
      const prisma = { mcpServer: { findMany } } as unknown as PrismaClient;
      const fetch = vi.fn();
      const mailboxes = await watchGmailMailboxes({
        prisma,
        fetch,
        topic: "projects/p/topics/replies",
        token: async () => "t1",
      });
      expect(mailboxes.size).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      gmailListed.value = true;
    }
  });

  it("watches each connected mailbox and keeps whose address it is", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      mcpServer: { findMany: vi.fn(async () => servers) },
    } as unknown as PrismaClient;
    const watched: unknown[] = [];
    const fetch = async (url: URL, init: RequestInit) => {
      const user = (init.headers as Record<string, string>).authorization === "Bearer t1" ? 1 : 2;
      if (url.pathname.endsWith("/profile"))
        return Response.json({ emailAddress: `Recruiter${user}@Agency.test` });
      watched.push(JSON.parse(String(init.body)));
      return user === 1 ? Response.json({ historyId: "100" }) : new Response("{}", { status: 403 });
    };
    const mailboxes = await watchGmailMailboxes({
      prisma,
      fetch,
      topic: "projects/p/topics/replies",
      token: async (server) => (server.id === "s1" ? "t1" : "t2"),
    });
    expect(watched).toEqual([
      { topicName: "projects/p/topics/replies", labelIds: ["INBOX"] },
      { topicName: "projects/p/topics/replies", labelIds: ["INBOX"] },
    ]);
    // The second mailbox refused the watch: its notices would never come, so it is not kept.
    // The watch's historyId is where the next notice's changes are read from.
    expect([...mailboxes]).toEqual([
      ["recruiter1@agency.test", [{ id: "s1", spaceId: "sp", userId: "u1", historyId: "100" }]],
    ]);
  });

  it("offers the check-ins of the recruiter whose mailbox Gmail named, and nobody else's", async () => {
    const threads = vi.fn(async (_query: { where: Record<string, unknown> }) => [
      { id: "thread-1", activeRecruitingRole: null },
    ]);
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      externalEffect: { findMany: vi.fn(async () => []) },
      recruitingRoleCampaign: { findMany: vi.fn(async () => []) },
      mcpServer: { findMany: vi.fn(async () => []) },
      thread: { findMany: threads },
    } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async (_job: { payload: unknown }) => undefined) };
    const mailboxes = new Map([["me@agency.test", [{ id: "s1", spaceId: "sp", userId: "u1" }]]]);
    const notice = (emailAddress: string) => ({
      message: {
        data: Buffer.from(JSON.stringify({ emailAddress, historyId: "9" })).toString("base64url"),
      },
    });
    expect(await receiveGmailPush({ prisma, jobs }, mailboxes, notice("someone@else.test"))).toBe(
      0,
    );
    expect(threads).not.toHaveBeenCalled();
    expect(await receiveGmailPush({ prisma, jobs }, mailboxes, notice("Me@agency.test"))).toBe(1);
    expect(threads.mock.calls.at(-1)![0].where.AND).toEqual([
      { OR: [{ spaceId: "sp", userId: "u1" }] },
    ]);
    expect(jobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([{ threadId: "thread-1" }]);
  });

  it("reads only the Gmail threads that changed since the last notice and checks the conversations that emailed in them", async () => {
    const sentIn = (threadId: string, conversation: string) => ({
      request: [
        "__rakazoCatalogTool",
        "direct",
        {
          route: {
            connectorId: "mcp",
            resourceId: "s1",
            resourceRevision: 1,
            toolName: "send_message",
          },
          args: {},
        },
      ],
      result: {
        structuredContent: { sent: true, to: "p@x.test", messageId: `m-${threadId}`, threadId },
      },
      run: { threadId: conversation },
    });
    const sweep = vi.fn(async (_query: unknown) => []);
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      externalEffect: {
        findMany: vi.fn(async () => [sentIn("t-1", "conv-1"), sentIn("t-2", "conv-2")]),
      },
      mcpServer: { findMany: vi.fn(async () => [{ id: "s1" }]) },
      recruitingRoleCampaign: { findMany: vi.fn(async () => []) },
      thread: { findMany: sweep },
    } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async (_job: { payload: unknown }) => undefined) };
    const owner = { id: "s1", spaceId: "sp", userId: "u1", historyId: "100" };
    const mailboxes = new Map([["me@agency.test", [owner]]]);
    const asked: string[] = [];
    const fetch = async (url: URL) => {
      asked.push(`${url.pathname}?${url.searchParams}`);
      return Response.json({
        history: [{ messagesAdded: [{ message: { id: "r1", threadId: "t-2" } }] }],
        historyId: "120",
      });
    };
    const notice = {
      message: {
        data: Buffer.from(
          JSON.stringify({ emailAddress: "me@agency.test", historyId: "120" }),
        ).toString("base64url"),
      },
    };
    const deps = { prisma, jobs, fetch, token: async () => "t1" };
    expect(await receiveGmailPush(deps, mailboxes, notice)).toBe(1);
    expect(asked).toEqual([
      "/gmail/v1/users/me/history?startHistoryId=100&historyTypes=messageAdded",
    ]);
    expect(jobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([{ threadId: "conv-2" }]);
    expect(sweep).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          groupId: { startsWith: "recruiting-global-" },
          OR: [{ spaceId: "sp", userId: "u1" }],
        }),
      }),
    );
    // The next notice reads from where this one ended.
    expect(owner.historyId).toBe("120");
  });

  it("checks all of the recruiter's conversations when the changes cannot be read", async () => {
    const threads = vi.fn(async (_query: unknown) => [
      { id: "thread-1", activeRecruitingRole: null },
    ]);
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      externalEffect: { findMany: vi.fn(async () => []) },
      recruitingRoleCampaign: { findMany: vi.fn(async () => []) },
      mcpServer: { findMany: vi.fn(async () => []) },
      thread: { findMany: threads },
    } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async (_job: { payload: unknown }) => undefined) };
    const owner = { id: "s1", spaceId: "sp", userId: "u1", historyId: "1" };
    const mailboxes = new Map([["me@agency.test", [owner]]]);
    // Gmail answers 404 when the start is older than the history it keeps.
    const fetch = async () => new Response("{}", { status: 404 });
    const notice = {
      message: {
        data: Buffer.from(
          JSON.stringify({ emailAddress: "me@agency.test", historyId: "120" }),
        ).toString("base64url"),
      },
    };
    expect(
      await receiveGmailPush({ prisma, jobs, fetch, token: async () => "t1" }, mailboxes, notice),
    ).toBe(1);
    expect(threads).toHaveBeenCalled();
    expect(owner.historyId).toBe("120");
  });
});
