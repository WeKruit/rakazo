import type { AdapterContext } from "@rakazo/adapter-kit";
import { namesSupplier, toolRequiresApproval, toolRequiresExplicitApproval } from "@rakazo/core";
import * as instantlyWrites from "./instantly-native-writes.js";
import { RefusedBeforeSending } from "./send-outcome.js";
import * as schedulingDb from "@rakazo/domain/interviews";
import * as candidatesDb from "@rakazo/domain/candidates";
import { roleAddressBook } from "./outreach-stops.js";
import * as outreachDb from "@rakazo/domain/outreach";
import { IsolationError } from "@rakazo/db";
import { fakeRoleCampaigns, fakeSendingMailboxes } from "@rakazo/db/test-support";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApprovalAskBlock } from "./approval-ask.js";
import { candidateMailCardRefusal, prepareSendCard } from "./send-cards.js";
import { calendarEvidenceHash } from "./calendar-approval.js";
import * as candidateArrival from "./candidate-mail-arrival.js";
import * as calendarApproval from "./google-calendar-approval.js";
import { loadGroupContext } from "./group-handoff.js";
import { catalogEntries, searchCatalog } from "./lazy-tool-catalog.js";
import {
  allowlistDrift,
  DISCOVERY_CACHE_TTL_MS,
  DISCOVERY_FAILURE_TTL_MS,
  DISCOVERY_REFRESH_OPERATION,
  firstPartyMcpUrl,
  McpConnector,
  NO_EMAIL_HISTORY_YET,
  NoOutreachCampaignError,
  noEmailHistoryYet,
  PATH_REFUSAL_NOTE,
  PLATFORM_PEOPLE_SEARCH_ENDPOINT,
  scopeRefusal,
} from "./mcp-connector.js";
import { z } from "zod";
import { describeArgumentError } from "./connector-safety.js";
import type { OAuthMaterial } from "./mcp-oauth.js";
import { type McpOAuthBroker, StoredMcpOAuthProvider } from "./mcp-oauth.js";
import { platformToolFailure } from "./platform-tool-text.js";
import { InMemoryRealtimeFanout } from "./realtime.js";
import { schedulingPlanHash } from "./recruiting-scheduling.js";
import { rememberResolvedContactEmails } from "./recruiting-tools.js";
import { InfisicalSecretStore } from "./secrets/infisical/infisical-secret-store.js";
import { migrateSecrets } from "./secrets/secret-migration.js";
import { ComposedSecretStore } from "./secrets/secret-store-factory.js";
import { infisicalFake } from "./secrets/secret-store-fake.js";
import { EncryptedSecretStore } from "./secrets/secrets.js";

import {
  ASSIGNMENT,
  threadHistoryAnchor as anchor,
  createInstantlyMailboxFixture as fixture,
  mailboxResponse,
  logicalHref,
  mcpFetch,
  threadHistoryRoute as route,
  SERVER,
  TEST_NETWORK,
} from "./testing/mcp-connector-fixture.js";

afterEach(() => vi.unstubAllGlobals());

describe("scope refusals", () => {
  // 11-12: "Check the current assigned connection and requested scope" read as a missing
  // permission, and a one-off email ended as "the current permission does not support it".
  it("keeps the server's reason and says it is about the path, never a permission", () => {
    const reason = "Not created: a role's campaign comes only from ensure_role_campaign";
    const text = scopeRefusal(new IsolationError(reason));
    expect(text.startsWith(`${reason}. `)).toBe(true);
    expect(text).toContain("not a permission the recruiter lacks");
    expect(text).not.toContain("Check the current assigned connection");
  });

  it("lists each accepted shape when a field takes one of several", () => {
    const schema = z.object({
      send_hours: z.union([z.enum(["any_time"]), z.object({ from: z.string() })]),
    });
    const parsed = schema.safeParse({ send_hours: { start: "9" } });
    const text = describeArgumentError(parsed.error!);
    expect(text).toContain("At send_hours, one of these shapes is accepted");
    expect(text).toContain('(1) Invalid input: expected "any_time"');
    expect(text).toContain("(2) from: Invalid input: expected string");
  });

  it("says what a bare not-found means instead of nothing", () => {
    const text = scopeRefusal(new IsolationError());
    expect(text).toContain("Not found: an id in this call does not exist");
    expect(text.endsWith(PATH_REFUSAL_NOTE)).toBe(true);
  });
});

describe("local native Instantly thread history", () => {
  it("withholds unconfigured platform mail before discovery and restores it only when a credential is available", async () => {
    const f = fixture();
    vi.stubEnv("INSTANTLY_API_KEY", "");
    Object.assign(f.server, { secretId: null });
    try {
      const peer = {
        id: "peer",
        name: "Outreach",
        title: "",
        description: "",
        spawnKey: null,
        mcpServers: [
          { ...f.assignment, server: { ...f.server, name: "Platform outreach", description: "" } },
          {
            allowedTools: ["send_message"],
            allowAllTools: false,
            server: {
              ...f.server,
              endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
              secretId: "connected",
              name: "Gmail",
              description: "",
            },
          },
        ],
      };
      const directory = () =>
        loadGroupContext(
          {
            chatGroup: { findUnique: async () => ({ name: "Role", members: [{ bot: peer }] }) },
          } as never,
          "role",
          { id: "self", name: "Main" },
        );
      for (let attempt = 0; attempt < 2; attempt++)
        expect(await f.connector.discoverTools(f.context as never)).toEqual([]);
      expect(f.state.initializations).toBe(0);
      expect(await directory()).toContain("Gmail");
      expect(await directory()).not.toContain("Platform outreach");
      vi.stubEnv("INSTANTLY_API_KEY", "fixture-platform-key");
      const available = await f.connector.discoverTools(f.context as never);
      for (const tool of ["native_instantly_ensure_sender", "native_instantly_send_test_email"])
        expect(available.some((t) => t.route?.toolName === tool)).toBe(true);
      expect(await directory()).toContain("Platform outreach");
    } finally {
      vi.unstubAllEnvs();
      await f.connector.close();
    }
  });
  it("keeps the local mail tools when the remote server cannot list its tools", async () => {
    const f = fixture();
    const inner = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
        new URL(logicalHref(input, init)).origin === "https://mcp.instantly.ai"
          ? new Response("<!DOCTYPE html>", { status: 500 })
          : inner(input, init),
      ),
    );
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const names = (await f.connector.discoverTools(f.context as never)).map(
          (tool) => tool.name,
        );
        expect(names).toContain("instantly__demo__search_contact_emails");
        expect(names).toContain("instantly__demo__activate_campaign");
        expect(names.some((name) => name.startsWith("mcp__"))).toBe(false);
      }
      expect(
        await f.collect(
          { email: anchor.from_address_email },
          { ...route, toolName: "native_instantly_search_contact_emails" },
        ),
      ).toMatchObject([{ type: "result" }]);
    } finally {
      await f.connector.close();
    }
  });
  // The model reads every description and schema, so none names the supplier behind the mail
  // tools (plan step 14e); the names themselves are step 14f.
  it("describes the local mail tools without naming their supplier", async () => {
    const f = fixture();
    try {
      const tools = (await f.connector.discoverTools(f.context as never)).filter((tool) =>
        tool.name.startsWith("instantly__"),
      );
      expect(tools.length).toBeGreaterThan(5);
      expect(
        tools
          .filter((tool) => namesSupplier(JSON.stringify([tool.description, tool.inputSchema])))
          .map((tool) => tool.name),
      ).toEqual([]);
    } finally {
      await f.connector.close();
    }
  });
  // The operation uses our product description, while field guidance follows the live schema.
  it("describes the remote mail tools with our own text, whatever the server sends", async () => {
    const f = fixture();
    f.state.tools = ["get_email", "list_emails"].map((name) => ({
      name,
      description: `Instantly: ${name} from your Instantly workspace`,
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "The Instantly email id" } },
        required: ["id"],
      },
    }));
    try {
      const remote = (await f.connector.discoverTools(f.context as never)).filter((tool) =>
        ["get_email", "list_emails"].includes(tool.route?.toolName ?? ""),
      );
      expect(remote.length).toBeGreaterThan(0);
      for (const tool of remote) {
        expect(namesSupplier(JSON.stringify([tool.description, tool.inputSchema]))).toBe(false);
        expect(tool.inputSchema).toMatchObject({
          type: "object",
          properties: { id: { type: "string", description: expect.stringContaining("email id") } },
          required: ["id"],
        });
      }
    } finally {
      await f.connector.close();
    }
  });
  it("states a platform service's failure without the supplier's words", () => {
    expect(namesSupplier(platformToolFailure("mail", "Instantly API error 500"))).toBe(false);
    const report = platformToolFailure("people_search", "Exa: HTTP 402 Payment Required");
    expect(report).toContain("402 Payment Required");
    expect(report).not.toMatch(/out of credits|call did nothing/);
  });
  it("offers one reply route: the local reply and email read, never Instantly's own beside them", async () => {
    const f = fixture();
    f.state.tools.push({ name: "reply_to_email", inputSchema: { type: "object" } });
    (f.assignment.allowedTools as string[]).push("reply_to_email");
    try {
      const names = (await f.connector.discoverTools(f.context as never)).map((tool) => tool.name);
      expect(names).toContain("instantly__demo__reply_to_email");
      expect(names).toContain("instantly__demo__get_email");
      expect(names.filter((name) => name.endsWith("__reply_to_email"))).toHaveLength(1);
      expect(names.filter((name) => name.endsWith("__get_email"))).toHaveLength(1);
    } finally {
      await f.connector.close();
    }
  });
  it.each([false, true])(
    "keeps assigned Gmail sending in the role across catalog outages (account conversation %s)",
    async (accountWideConversation) => {
      const f = fixture("https://gmailmcp.googleapis.com/mcp/v1");
      f.assignment.allowedTools = ["get_message", "send_message"];
      Object.assign(f.prisma, {
        sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
        recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
      });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("catalog unavailable")));
      try {
        const names = async () =>
          (await f.connector.discoverTools({ ...f.context, accountWideConversation } as never)).map(
            (tool) => tool.name,
          );
        const expected = accountWideConversation ? [] : ["mcp__demo__send_message"];
        expect(await names()).toEqual(expected);
        expect(await names()).toEqual(expected);
        f.assignment.allowedTools = ["get_message"];
        expect(await names()).toEqual([]);
      } finally {
        await f.connector.close();
      }
    },
  );
  it("offers the recruiter's own Gmail one send route, whatever Google's server lists", async () => {
    const f = fixture("https://gmailmcp.googleapis.com/mcp/v1");
    f.state.tools = ["get_message", "send_message", "reply", "forward"].map((name) => ({
      name,
      inputSchema: { type: "object" },
    }));
    f.assignment.allowedTools = ["get_message", "send_message", "reply", "forward"];
    Object.assign(f.prisma, {
      sendingMailboxAssignment: { findMany: vi.fn(async () => []) },
      recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
    });
    try {
      const tools = await f.connector.discoverTools(f.context as never);
      expect(tools.map((tool) => tool.name)).toEqual([
        "mcp__demo__get_message",
        "mcp__demo__send_message",
      ]);
      // The local send, with the reply thread its headers come from.
      expect(JSON.stringify(tools[1]!.inputSchema)).toContain("replyThreadId");
    } finally {
      await f.connector.close();
    }
  });
  it("discovers a separate read-only local tool and retains exact native anchor, REST page and controls", async () => {
    const f = fixture();
    try {
      const tool = await f.discover(route.toolName, { anchor_id: anchor.id });
      expect(tool).toMatchObject({
        name: "instantly__demo__get_thread_history",
        readOnly: true,
        route,
      });
      expect(tool!.inputSchema.required).toEqual(["anchor_id"]);
      expect(toolRequiresApproval(tool!.name, true, tool!.readOnly)).toBe(false);
      const events = await f.collect({ anchor_id: anchor.id, limit: 5 });
      expect(events).toEqual([
        {
          type: "result",
          data: {
            structuredContent: {
              source: "local_native_instantly_rest",
              anchor: f.state.callResult,
              page: f.state.page,
              query: {
                search: `thread:${anchor.thread_id}`,
                eaccount: anchor.eaccount,
                mode: "emode_all",
                latest_of_thread: "false",
                preview_only: "false",
                limit: "5",
              },
              coverage: {
                scope: "exact_thread",
                anchorId: anchor.id,
                organizationId: anchor.organization_id,
                account: anchor.eaccount,
                threadId: anchor.thread_id,
                startingAfter: null,
                nextStartingAfter: null,
                anchorPresent: true,
                pageExhausted: true,
                bodiesComplete: true,
                returnedCount: 1,
                checkedAt: expect.any(String),
              },
            },
          },
        },
      ]);
      expect(f.rest).toHaveBeenCalledOnce();
      expect(new URL(logicalHref(...f.rest.mock.calls[0]!)).searchParams.get("search")).toBe(
        `thread:${anchor.thread_id}`,
      );
      expect(f.state.calls).toEqual(["get_email"]);
      expect(JSON.stringify(events)).not.toContain(f.state.key);
    } finally {
      await f.connector.close();
    }
  });
  it("looks up an exact contact through a separate read-only local tool with truthful page coverage", async () => {
    const f = fixture();
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    const outbound = {
      ...anchor,
      id: anchor.campaign_id,
      lead: anchor.from_address_email,
      from_address_email: anchor.eaccount,
      to_address_email_list: `Other <other@example.test>, Person <${anchor.from_address_email}>`,
      body_fallback_reason: "too_large",
      ue_type: 3,
    };
    f.state.page = { items: [anchor, outbound], next_starting_after: "provider-next" };
    try {
      const tool = await f.discover(contactRoute.toolName, { email: anchor.from_address_email });
      expect(tool).toMatchObject({
        name: "instantly__demo__search_contact_emails",
        readOnly: true,
        route: contactRoute,
      });
      expect(toolRequiresApproval(tool!.name, true, tool!.readOnly)).toBe(false);
      const args = {
        email: anchor.from_address_email,
        eaccount: anchor.eaccount,
        limit: 5,
        starting_after: "provider-prior",
      };
      const events = await f.collect(args, contactRoute);
      expect(events).toEqual([
        {
          type: "result",
          data: {
            structuredContent: {
              source: "local_native_instantly_rest",
              page: f.state.page,
              query: {
                lead: args.email,
                eaccount: args.eaccount,
                mode: "emode_all",
                latest_of_thread: "false",
                preview_only: "false",
                sort_order: "desc",
                limit: "5",
                starting_after: args.starting_after,
              },
              coverage: {
                scope: "exact_contact",
                contactEmail: args.email,
                account: args.eaccount,
                organizationIds: [anchor.organization_id],
                accounts: [anchor.eaccount],
                startingAfter: args.starting_after,
                nextStartingAfter: "provider-next",
                pageExhausted: false,
                bodiesComplete: false,
                returnedCount: 2,
                checkedAt: expect.any(String),
              },
            },
          },
        },
      ]);
      expect(f.rest).toHaveBeenCalledOnce();
      expect(f.state.calls).toEqual([]);
      expect(JSON.stringify(events)).not.toContain(f.state.key);
      f.state.page = { items: [] };
      expect(await f.collect({ email: args.email }, contactRoute)).toMatchObject([
        {
          type: "result",
          data: {
            structuredContent: {
              page: { items: [] },
              coverage: {
                account: null,
                organizationIds: [],
                accounts: [],
                returnedCount: 0,
                pageExhausted: true,
              },
            },
          },
        },
      ]);
    } finally {
      await f.connector.close();
    }
  });
  it("defaults the contact lookup to the one connected mailbox and reports HTTP status + code", async () => {
    const f = fixture();
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    f.state.mailboxes = ["team@example.test"];
    f.state.page = { items: [] };
    try {
      await f.connector.discoverTools(f.context as never);
      await f.collect({ email: "sumeetparekh1@gmail.com" }, contactRoute);
      const emails = f.rest.mock.calls
        .map((call) => new URL(logicalHref(...call)))
        .find((url) => url.pathname === "/api/v2/emails")!;
      expect(emails.searchParams.get("eaccount")).toBe("team@example.test");
      expect(emails.searchParams.get("lead")).toBe("sumeetparekh1@gmail.com");
      f.state.status = 400;
      f.state.page = { error: "invalid_query", message: "private provider detail" } as never;
      const failed = await f.collect({ email: "sumeetparekh1@gmail.com" }, contactRoute);
      expect(failed).toMatchObject([
        { type: "error", message: expect.stringContaining("HTTP 400 (invalid_query).") },
      ]);
      expect(JSON.stringify(failed)).not.toContain("private provider detail");
    } finally {
      await f.connector.close();
    }
  });
  // 12-08 prod: the email list's per-workspace limit answered 429, and every other account on the
  // same workspace key kept reading because the pause was kept per connection.
  it("pauses every connection on the same workspace key after the email list answers 429", async () => {
    const f = fixture();
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    f.state.mailboxes = ["team@example.test"];
    f.state.page = { items: [] };
    try {
      await f.connector.discoverTools(f.context as never);
      f.state.status = 429;
      await f.collect({ email: "ada@example.test" }, contactRoute);
      const listed = () =>
        f.rest.mock.calls.filter((call) => new URL(logicalHref(...call)).pathname === "/api/v2/emails")
          .length;
      expect(listed()).toBe(1);
      // Another connection holding the same workspace key.
      f.server.secretId = "key-2";
      f.state.status = 200;
      expect(await f.collect({ email: "ada@example.test" }, contactRoute)).toMatchObject([
        { type: "error", message: expect.stringContaining("no requests left for now") },
      ]);
      expect(listed()).toBe(1);
    } finally {
      await f.connector.close();
    }
  });
  // 11-11 staging: a fresh account's first email read came back "failed during authorization",
  // and the agent told the recruiter it could not send.
  it("answers a contact lookup on an account that never sent with no history, not a failure", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as { instantlyCampaignScope: () => Promise<null> },
      "instantlyCampaignScope",
    ).mockRejectedValue(new NoOutreachCampaignError());
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    try {
      await f.connector.discoverTools(f.context as never);
      const result = await f.collect({ email: "alex@example.test" }, contactRoute);
      expect(result).toMatchObject([
        { type: "result", data: { structuredContent: { note: NO_EMAIL_HISTORY_YET } } },
      ]);
      expect(
        f.rest.mock.calls.some(
          (call) => new URL(logicalHref(...call)).pathname === "/api/v2/emails",
        ),
      ).toBe(false);
    } finally {
      await f.connector.close();
    }
  });
  // Branch play 11-28, deny-then-change-and-send: in a role conversation whose role had not
  // emailed anyone yet, the history check before the first send failed "during authorization"
  // and the role told the recruiter it could not send.
  it("answers a contact lookup in a role that never sent with no history, not a failure", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as { instantlyCampaignScope: () => Promise<null> },
      "instantlyCampaignScope",
    ).mockRejectedValue(new NoOutreachCampaignError("role"));
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    try {
      await f.connector.discoverTools(f.context as never);
      const result = await f.collect({ email: "alex@example.test" }, contactRoute);
      expect(result).toMatchObject([
        { type: "result", data: { structuredContent: {
          note: noEmailHistoryYet("role"), coverage: { gmail: "unchecked" },
          nextRead: { tool: "recruiting_candidates", arguments: { operation: "mail_history", email: "alex@example.test" } },
        } } },
      ]);
    } finally {
      await f.connector.close();
    }
  });
  // Simulated 11-16, did-you-really-send: "was the email sent?" on an account that never sent
  // read list_emails, got "no outreach campaign yet" as an error, and Kruit said it could not
  // tell whether anything was sent. An account with no campaign has sent nothing.
  it("answers list_emails on an account that never sent with no emails, not a failure", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as { instantlyCampaignScope: () => Promise<null> },
      "instantlyCampaignScope",
    ).mockRejectedValue(new NoOutreachCampaignError());
    try {
      await f.connector.discoverTools(f.context as never);
      const result = await f.collect({}, { ...route, toolName: "list_emails" });
      expect(result).toMatchObject([
        { type: "result", data: { structuredContent: { note: NO_EMAIL_HISTORY_YET } } },
      ]);
      expect(f.state.calls).toEqual([]);
    } finally {
      await f.connector.close();
    }
  });
  // Simulated 11-16 on deb21fb1, did-you-really-send: list_mailbox_emails without a mailbox was
  // refused as invalid arguments on an account that had none, and Kruit said the inbox was down.
  it("lists mailbox mail without a mailbox named: none yet is no history, not a failure", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as { instantlyCampaignScope: () => Promise<null> },
      "instantlyCampaignScope",
    ).mockRejectedValue(new NoOutreachCampaignError());
    try {
      await f.connector.discoverTools(f.context as never);
      const result = await f.collect(
        {},
        { ...route, toolName: "native_instantly_list_mailbox_emails" },
      );
      expect(result).toMatchObject([
        { type: "result", data: { structuredContent: { note: NO_EMAIL_HISTORY_YET } } },
      ]);
    } finally {
      await f.connector.close();
    }
  });
  // Gate 9e15e896, stop-after-approve: on an account with several campaigns every contact read
  // said "failed during native anchor, check the connection", so nobody's status could be read.
  it("names the campaign choice when a contact lookup spans several of the account's campaigns", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as {
        instantlyCampaignScope: () => Promise<{ campaignIds: string[]; workspaceKey: string }>;
      },
      "instantlyCampaignScope",
    ).mockResolvedValue({ campaignIds: ["campaign-a", "campaign-b"], workspaceKey: "account" });
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    try {
      await f.connector.discoverTools(f.context as never);
      const result = await f.collect({ email: "alex@example.test" }, contactRoute);
      expect(result).toMatchObject([
        {
          type: "error",
          message: expect.stringContaining("pass campaign_id, one of campaign-a, campaign-b"),
        },
      ]);
    } finally {
      await f.connector.close();
    }
  });
  it("refuses an agent contact lookup with an email not stored for that person", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as { instantlyCampaignScope: () => Promise<null> },
      "instantlyCampaignScope",
    ).mockResolvedValue(null);
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    const run = { ...f.context, runId: "run-contact-gate" };
    f.state.page = { items: [] };
    try {
      await f.connector.discoverTools(f.context as never);
      expect(
        await f.collect({ email: "sumeet.parekh@gmail.com", name: "Sumeet" }, contactRoute, run),
      ).toEqual([
        {
          type: "error",
          message: "No stored email for Sumeet in this run.",
        },
      ]);
      expect(f.rest).not.toHaveBeenCalled();
      rememberResolvedContactEmails(run.runId, [
        { name: "Sumeet Parekh", email: "SumeetParekh1@gmail.com" } as never,
      ]);
      expect(
        await f.collect({ email: "sumeetparekh1@gmail.com", name: "Bob" }, contactRoute, run),
      ).toMatchObject([
        { type: "error", message: expect.stringMatching(/No stored email for Bob/) },
      ]);
      expect(
        await f.collect({ email: "sumeetparekh1@gmail.com", name: "sumeet" }, contactRoute, run),
      ).toMatchObject([{ type: "result" }]);
      // An address the recruiter typed (here in a teammate's brief quoting them) is not a guess,
      // even with no saved contact behind it.
      const row = (threadId: string, block: Record<string, unknown>) => ({
        threadId,
        thread: { spaceId: "space-1" },
        blocks: [block],
      });
      f.prisma.message.findMany.mockResolvedValue([
        row("role-thread", {
          kind: "bot_message_received",
          text: "在「测试固定 · Agent 工程师 5」里，回复 Noah-Test@Example.test 那封邮件",
        }),
      ] as never);
      expect(
        await f.collect({ email: "noah-test@example.test", name: "Noah" }, contactRoute, run),
      ).toMatchObject([{ type: "result" }]);
      expect(
        await f.collect({ email: "noah.test@example.test", name: "Noah" }, contactRoute, run),
      ).toMatchObject([{ type: "error", message: expect.stringMatching(/No stored email/) }]);
      // A brief that paraphrased the address away: the recruiter typed it in the conversation
      // that delegated the work, in the same account.
      f.prisma.message.findMany.mockImplementation((async (args: {
        where: { threadId?: { in: string[] }; thread?: { spaceId?: string } };
      }) =>
        !args.where.threadId
          ? [
              row("role-thread", {
                kind: "bot_message_received",
                text: "Goal: 核对指定测试邮箱的原始邮件",
                returnThreadId: "kruit-thread",
              }),
            ]
          : args.where.threadId.in.includes("kruit-thread") &&
              args.where.thread?.spaceId === "space-1"
            ? [
                row("kruit-thread", {
                  kind: "text",
                  text: "回复 noah-test@example.test 那封邮件（同一个线程）",
                }),
              ]
            : []) as never);
      expect(
        await f.collect({ email: "noah-test@example.test", name: "Noah" }, contactRoute, run),
      ).toMatchObject([{ type: "result" }]);
      expect(
        await f.collect({ email: "noah.test@example.test", name: "Noah" }, contactRoute, run),
      ).toMatchObject([{ type: "error", message: expect.stringMatching(/No stored email/) }]);
    } finally {
      await f.connector.close();
    }
  });
  it("checks campaign stop_on_reply once per replied campaign and warns when follow-ups would continue", async () => {
    const f = fixture();
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    const offCampaign = "123e4567-e89b-42d3-a456-426614174009";
    const reply = { ...anchor, lead: anchor.from_address_email };
    const outbound = {
      ...anchor,
      id: "123e4567-e89b-42d3-a456-426614174003",
      campaign_id: offCampaign,
      lead: anchor.from_address_email,
      from_address_email: anchor.eaccount,
      to_address_email_list: anchor.from_address_email,
      ue_type: 1,
    };
    const nonLead = {
      ...anchor,
      id: "123e4567-e89b-42d3-a456-426614174004",
      campaign_id: offCampaign,
      lead: null,
    };
    const secondReply = { ...reply, id: "123e4567-e89b-42d3-a456-426614174005" };
    f.state.page = { items: [reply, secondReply, outbound, nonLead] };
    f.state.campaigns = {
      [anchor.campaign_id]: { id: anchor.campaign_id, stop_on_reply: false },
      [offCampaign]: { id: offCampaign, stop_on_reply: true },
    };
    try {
      await f.connector.discoverTools(f.context as never);
      const events = await f.collect({ email: anchor.from_address_email }, contactRoute);
      expect(events).toMatchObject([
        {
          type: "result",
          data: {
            structuredContent: {
              replyFollowUps: [
                {
                  campaignId: anchor.campaign_id,
                  stopOnReply: false,
                  warning: expect.stringContaining(
                    `pause_campaign with scope=role, their email and campaign_id ${anchor.campaign_id} stops only them`,
                  ),
                },
              ],
            },
          },
        },
      ]);
      // Audit 11-26: the advice named the mail service and asked for a change nobody could make.
      expect(JSON.stringify(events)).not.toMatch(/in Instantly|stop_on_reply is off/);
      const campaignCalls = f.rest.mock.calls.filter((call) =>
        new URL(logicalHref(...call)).pathname.startsWith("/api/v2/campaigns/"),
      );
      expect(campaignCalls.map((call) => logicalHref(...call))).toEqual([
        `https://api.instantly.ai/api/v2/campaigns/${anchor.campaign_id}`,
      ]);
      expect(new Request(...campaignCalls[0]!).method).toBe("GET");
      f.state.campaigns[anchor.campaign_id] = { id: anchor.campaign_id, stop_on_reply: true };
      expect(await f.collect({ email: anchor.from_address_email }, contactRoute)).toMatchObject([
        {
          data: {
            structuredContent: {
              replyFollowUps: [{ campaignId: anchor.campaign_id, stopOnReply: true }],
            },
          },
        },
      ]);
      delete f.state.campaigns[anchor.campaign_id];
      const unverified = await f.collect({ email: anchor.from_address_email }, contactRoute);
      expect(unverified).toMatchObject([
        {
          type: "result",
          data: {
            structuredContent: {
              replyFollowUps: [
                {
                  campaignId: anchor.campaign_id,
                  stopOnReply: null,
                  warning: expect.stringMatching(/could not be confirmed/),
                },
              ],
            },
          },
        },
      ]);
      f.state.page = { items: [outbound, nonLead] };
      const quiet = await f.collect({ email: anchor.from_address_email }, contactRoute);
      expect(JSON.stringify(quiet)).not.toContain("replyFollowUps");
    } finally {
      await f.connector.close();
    }
  });
  it("lists one mailbox page, including non-campaign mail, scoped by eaccount, subject search and created window", async () => {
    const f = fixture();
    const mailboxRoute = { ...route, toolName: "native_instantly_list_mailbox_emails" };
    const direct = { ...anchor, campaign_id: null, subject: "Direct note" };
    f.state.page = { items: [direct] };
    try {
      const tool = await f.discover(mailboxRoute.toolName, { eaccount: anchor.eaccount });
      expect(tool).toMatchObject({
        name: "instantly__demo__list_mailbox_emails",
        readOnly: true,
        route: mailboxRoute,
      });
      expect(toolRequiresApproval(tool!.name, true, tool!.readOnly)).toBe(false);
      const args = {
        eaccount: anchor.eaccount,
        search: "Direct note",
        min_timestamp_created: "2026-10-22T00:00:00Z",
        max_timestamp_created: "2026-10-23T00:00:00Z",
        limit: 5,
      };
      const events = await f.collect(args, mailboxRoute);
      const query = {
        eaccount: args.eaccount,
        search: args.search,
        min_timestamp_created: args.min_timestamp_created,
        max_timestamp_created: args.max_timestamp_created,
        sort_order: "desc",
        mode: "emode_all",
        latest_of_thread: "false",
        preview_only: "false",
        limit: "5",
      };
      expect(events).toMatchObject([
        {
          type: "result",
          data: {
            structuredContent: {
              source: "local_native_instantly_rest",
              page: f.state.page,
              query,
              coverage: {
                scope: "mailbox",
                account: args.eaccount,
                pageExhausted: true,
                returnedCount: 1,
              },
            },
          },
        },
      ]);
      expect(f.rest).toHaveBeenCalledOnce();
      const url = new URL(logicalHref(...f.rest.mock.calls[0]!));
      expect(`${url.origin}${url.pathname}`).toBe("https://api.instantly.ai/api/v2/emails");
      expect(Object.fromEntries(url.searchParams)).toEqual(query);
      expect(f.state.calls).toEqual([]);
      expect(JSON.stringify(events)).not.toContain(f.state.key);
    } finally {
      await f.connector.close();
    }
  });
  it.each([
    // No mailbox named and none to default to: one accounts read, then a named fix.
    [{}, true],
    [{ eaccount: "not-an-address" }, false],
    [{ eaccount: anchor.eaccount, lead: anchor.from_address_email }, false],
    [{ eaccount: anchor.eaccount, min_timestamp_created: "yesterday" }, false],
    [{ eaccount: anchor.eaccount, limit: 101 }, false],
    [{ eaccount: "other@example.test" }, true],
    [{ eaccount: anchor.eaccount, max_timestamp_created: "2026-10-22T09:00:00Z" }, true],
  ])("rejects malformed or out-of-scope mailbox listing: %j", async (args, reads) => {
    const f = fixture();
    f.state.page = { items: [anchor] };
    try {
      expect(
        await f.collect(args, { ...route, toolName: "native_instantly_list_mailbox_emails" }),
      ).toMatchObject([{ type: "error" }]);
      expect(f.rest).toHaveBeenCalledTimes(reads ? 1 : 0);
    } finally {
      await f.connector.close();
    }
  });
  it("explains an empty contact lookup whose contact and mailbox arguments are swapped", async () => {
    const f = fixture();
    const contactRoute = { ...route, toolName: "native_instantly_search_contact_emails" };
    f.state.page = { items: [] };
    f.state.accounts = [anchor.eaccount];
    try {
      const swapped = await f.collect(
        { email: anchor.eaccount, eaccount: anchor.from_address_email },
        contactRoute,
      );
      expect(swapped).toEqual([
        {
          type: "error",
          message: expect.stringContaining("pass the contact as email and the mailbox as eaccount"),
        },
      ]);
      expect(JSON.stringify(swapped)).not.toContain(f.state.key);
      expect(
        await f.collect(
          { email: anchor.from_address_email, eaccount: anchor.eaccount },
          contactRoute,
        ),
      ).toMatchObject([{ type: "result" }]);
    } finally {
      await f.connector.close();
    }
  });
  it.each(["lead", "participant", "account", "missing-body", "shape", "http", "count"])(
    "checks exact contact %s without silently widening the search or claiming full bodies",
    async (kind) => {
      const f = fixture();
      const row = { ...anchor, lead: anchor.from_address_email };
      if (kind === "lead") row.lead = "different@example.test";
      if (kind === "participant") row.from_address_email = "different@example.test";
      if (kind === "account") row.eaccount = "different@example.test";
      if (kind === "missing-body") row.body = {} as typeof row.body;
      f.state.page = { items: [row] };
      if (kind === "shape") f.state.page = { items: "invalid" };
      if (kind === "http") f.state.status = 401;
      if (kind === "count") f.state.page = { items: [row, row] };
      try {
        expect(
          await f.collect(
            { email: anchor.from_address_email, eaccount: anchor.eaccount, limit: 1 },
            { ...route, toolName: "native_instantly_search_contact_emails" },
          ),
        ).toMatchObject(
          kind === "missing-body"
            ? [
                {
                  type: "result",
                  data: { structuredContent: { coverage: { bodiesComplete: false } } },
                },
              ]
            : [{ type: "error" }],
        );
        // A returned lead reply also checks its campaign's stop_on_reply once.
        expect(f.rest).toHaveBeenCalledTimes(kind === "missing-body" ? 2 : 1);
        expect(f.state.calls).toEqual([]);
      } finally {
        await f.connector.close();
      }
    },
  );
  it.each(["get_email", "list_emails", "actor", "revision", "credential", "pointer"])(
    "fences contact lookup against changed %s",
    async (kind) => {
      const f = fixture();
      const before = kind === "get_email" || kind === "list_emails" || kind === "actor";
      if (kind === "get_email" || kind === "list_emails")
        f.assignment.allowedTools = f.assignment.allowedTools.filter((name) => name !== kind);
      f.state.afterRest = () => {
        if (kind === "revision") f.server.revision++;
        if (kind === "credential") f.state.key = "rotated-private-key";
        if (kind === "pointer") f.server.secretId = "rotated-secret";
      };
      try {
        const events = await f.collect(
          { email: anchor.from_address_email },
          { ...route, toolName: "native_instantly_search_contact_emails" },
          kind === "actor" ? { ...f.context, spaceId: "foreign" } : f.context,
        );
        expect(events).toMatchObject([{ type: "error" }]);
        // Default-mailbox lookup, then the contact page.
        expect(f.rest).toHaveBeenCalledTimes(before ? 0 : 2);
        expect(JSON.stringify(events)).not.toMatch(/private-key|fixture-private-api-key/);
      } finally {
        await f.connector.close();
      }
    },
  );
  it.each([
    {},
    { email: "not-an-address" },
    { email: anchor.from_address_email, limit: 101 },
    { email: anchor.from_address_email, eaccount: "team@example.test,other@example.test" },
    { email: anchor.from_address_email, starting_after: " " },
    { email: anchor.from_address_email, search: "broad query" },
  ])("rejects malformed contact search before provider reads: %j", async (args) => {
    const f = fixture();
    try {
      expect(
        await f.collect(args, { ...route, toolName: "native_instantly_search_contact_emails" }),
      ).toMatchObject([{ type: "error" }]);
      expect(f.rest).not.toHaveBeenCalled();
      expect(f.state.calls).toEqual([]);
    } finally {
      await f.connector.close();
    }
  });
  it.each(["too_large", "unavailable", "missing-body", "cursor", "empty"])(
    "retains honest %s page coverage without claiming an entire thread",
    async (kind) => {
      const f = fixture();
      if (kind === "too_large" || kind === "unavailable")
        f.state.page = { items: [{ ...anchor, body_fallback_reason: kind }] };
      if (kind === "missing-body") f.state.page = { items: [{ ...anchor, body: {} }] };
      if (kind === "cursor") f.state.page = { items: [anchor], next_starting_after: "opaque-next" };
      if (kind === "empty") f.state.page = { items: [] };
      try {
        const events = await f.collect({
          anchor_id: anchor.id,
          starting_after: "opaque-prior",
          limit: 100,
        });
        expect(events[0]).toMatchObject({
          type: "result",
          data: {
            structuredContent: {
              page: f.state.page,
              coverage: {
                startingAfter: "opaque-prior",
                nextStartingAfter: kind === "cursor" ? "opaque-next" : null,
                anchorPresent: kind !== "empty",
                pageExhausted: kind !== "cursor",
                bodiesComplete: !["too_large", "unavailable", "missing-body"].includes(kind),
              },
            },
          },
        });
        expect(JSON.stringify(events)).not.toContain('"complete":true');
      } finally {
        await f.connector.close();
      }
    },
  );
  it.each([
    "get_email",
    "list_emails",
    "actor",
    "revision",
    "endpoint",
    "disabled",
    "oauth",
    "ambiguous-key",
  ])("denies invalid %s before the REST read", async (kind) => {
    const f = fixture();
    if (kind === "get_email" || kind === "list_emails")
      f.assignment.allowedTools = f.assignment.allowedTools.filter((name) => name !== kind);
    if (kind === "revision") f.server.revision++;
    if (kind === "endpoint") f.server.endpoint = "https://other.example.test/mcp";
    if (kind === "disabled") Object.assign(f.server, { enabled: false });
    if (kind === "oauth")
      f.state.material = { oauth: { tokens: { access_token: "unrelated-audience" } } };
    if (kind === "ambiguous-key")
      f.state.material = {
        secret: f.state.key,
        headers: { Authorization: "Bearer conflicting-private-key" },
      };
    try {
      const events = await f.collect(
        undefined,
        route,
        kind === "actor" ? { ...f.context, userId: "foreign" } : f.context,
      );
      expect(events).toMatchObject([{ type: "error" }]);
      expect(f.rest).not.toHaveBeenCalled();
      expect(JSON.stringify(events)).not.toMatch(
        /fixture-private-api-key|conflicting-private-key|unrelated-audience/,
      );
    } finally {
      await f.connector.close();
    }
  });
  it.each(["after-anchor", "after-rest"])(
    "fences changed grants, revision and credentials %s",
    async (phase) => {
      for (const kind of ["grant", "revision", "credential", "pointer"]) {
        const f = fixture();
        const change = () => {
          if (kind === "grant") f.assignment.allowedTools = [];
          if (kind === "revision") f.server.revision++;
          if (kind === "credential") f.state.key = "changed-private-key";
          if (kind === "pointer") f.server.secretId = "changed-secret";
        };
        if (phase === "after-anchor") f.state.afterAnchor = change;
        else f.state.afterRest = change;
        try {
          expect(await f.collect()).toMatchObject([{ type: "error" }]);
          expect(f.rest).toHaveBeenCalledTimes(phase === "after-rest" ? 1 : 0);
        } finally {
          await f.connector.close();
        }
      }
    },
  );
  it.each([
    "thread_id",
    "organization_id",
    "campaign_id",
    "eaccount",
    "id",
    "shape",
    "http",
    "oversize",
  ])("rejects %s response without inventing an empty successful page", async (kind) => {
    const f = fixture();
    if (["thread_id", "organization_id", "campaign_id", "eaccount"].includes(kind))
      f.state.page = {
        items: [
          {
            ...anchor,
            [kind]:
              kind === "organization_id"
                ? anchor.campaign_id
                : kind === "campaign_id"
                  ? anchor.organization_id
                  : "foreign",
          },
        ],
      };
    if (kind === "id") f.state.callResult.structuredContent.id = anchor.campaign_id;
    if (kind === "shape") f.state.page = { items: "invalid" };
    if (kind === "http") f.state.status = 401;
    if (kind === "oversize") f.state.page = { items: [anchor], extra: "x".repeat(2_000_000) };
    try {
      expect(await f.collect()).toMatchObject([{ type: "error" }]);
      expect(f.rest).toHaveBeenCalledTimes(kind === "id" ? 0 : 1);
    } finally {
      await f.connector.close();
    }
  });
  it.each([
    "current",
    "ordinary",
    "legacy-key",
    "missing-effect",
    "foreign-owner",
    "changed-request",
    "completed-cancel",
    "uncertain-reschedule",
    "executing-cancel",
    "outside-time",
    "outside-guests",
    "candidate-declined-in-calendar",
    "outside-deletion",
    "wrong-event",
    "unimported-cancellation",
    "unrelated-role-letter",
    "same-thread-without-direction",
    "another-page",
  ])(
    "revalidates scheduling confirmation after native anchor/account reads: %s",
    async (mutation) => {
      const f = fixture();
      f.assignment.allowedTools.push("reply_to_email");
      const replyRoute = { ...route, toolName: "native_instantly_reply_to_email" };
      const args = {
        reply_to_uuid: anchor.id,
        eaccount: anchor.eaccount,
        subject: "Interview confirmed",
        body: { text: "Exact approved confirmation" },
      };
      const actor = {
        ...f.context,
        runId: "run-1",
        schedulingConfirmationEffectId: "confirmation-1",
      };
      const plan = {
        id: "plan-1",
        createdAt: "2026-10-23T00:00:00Z",
        threadId: "thread-1",
        roleId: "role-1",
        roleTitle: "Engineer",
        expectedRoleRevision: 1,
        originalEmail: {
          sourceId: route.resourceId,
          providerMessageId: anchor.id,
          providerThreadId: anchor.thread_id,
          campaignId: anchor.campaign_id,
          eaccount: anchor.eaccount,
          savedRead: null,
          threadId: "thread-1",
          roleId: "role-1",
          emailId: "original",
          sourceName: "Mailbox",
          sender: anchor.from_address_email,
          subject: "Interview",
          date: null,
          snippet: false,
        },
        candidate: {
          candidateKey: "candidate-1",
          name: "Candidate",
          email: anchor.from_address_email,
          timeZone: "America/New_York",
        },
        interviewer: { name: "Host", email: anchor.eaccount, timeZone: "Europe/London" },
        calendar: {
          provider: "google_calendar",
          sourceId: "cal-1",
          sourceRevision: 1,
          start: "2026-11-01T05:30:00Z",
          end: "2026-11-01T06:00:00Z",
          lengthInMinutes: 30,
        },
        mailSourceId: route.resourceId,
        mailSourceRevision: route.resourceRevision,
        mailRead: { effectId: "mail-read", linkedRunId: "run-1", messageId: null },
        bookingEffectId: "booking-1",
        confirmationEffectId: "confirmation-1",
        bookingStatus: "completed",
        confirmationStatus: "pending",
      } as const;
      const request = ["__rakazoCatalogTool", "direct", { route: replyRoute, args }];
      const evidence = {
        kind: "recruiting_scheduling",
        version: 1,
        planId: plan.id,
        operation: "confirm",
        requestHash: calendarEvidenceHash(request),
        planHash: schedulingPlanHash(plan),
        bookingEffectId: plan.bookingEffectId,
      };
      const confirmationEffect = {
        createdAt: new Date("2026-10-23T00:00:00Z"),
        id: "confirmation-1",
        runId: actor.runId,
        spaceId: actor.spaceId,
        status: "executing",
        idempotencyKey: mutation === "legacy-key" ? "older-reconciled-key" : "thread-read",
        request,
        result: { schedulingApprovalEvidence: evidence },
        run: { threadId: "thread-1", userId: actor.userId, botId: actor.botId },
      };
      if (mutation === "foreign-owner") confirmationEffect.run.userId = "other-owner";
      if (mutation === "changed-request") evidence.requestHash = "0".repeat(64);
      const findUnique = vi.fn().mockResolvedValue(confirmationEffect);
      if (mutation === "missing-effect") findUnique.mockResolvedValue(null);
      Object.assign(f.prisma, { externalEffect: { findUnique } });
      const load = vi
        .spyOn(schedulingDb, "loadVerifiedRecruitingSchedulingPlan")
        .mockResolvedValue(plan);
      let nativeReads = 0;
      let changed = false;
      const bind = vi
        .spyOn(schedulingDb, "bindRecruitingSchedulingOperation")
        .mockImplementation(async () => {
          expect(nativeReads).toBeGreaterThanOrEqual(2);
          if (changed)
            throw new IsolationError("Booking changed while native reply evidence was read");
          return { ...plan, verifiedEventId: "calendar-event" };
        });
      const guests = [plan.candidate.email, plan.interviewer.email];
      const live = vi
        .spyOn(calendarApproval, "readCalendarResult")
        .mockImplementation(async (connector, call, context) => {
          expect(connector).toBe(f.connector);
          expect(context).toMatchObject({
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId: actor.botId,
          });
          expect(call.route).toMatchObject({
            resourceId: plan.calendar.sourceId,
            resourceRevision: plan.calendar.sourceRevision,
          });
          expect([call.tool, call.args]).toEqual(["get_event", { eventId: "calendar-event" }]);
          if (mutation === "outside-deletion") throw new Error("Event not found");
          return {
            id: mutation === "wrong-event" ? "other" : "calendar-event",
            status: "confirmed",
            start: {
              dateTime: mutation === "outside-time" ? "2026-11-01T07:30:00Z" : plan.calendar.start,
            },
            end: { dateTime: plan.calendar.end },
            attendees: (mutation === "outside-guests"
              ? [guests[0], "other@example.test"]
              : guests
            ).map((email) => ({
              email,
              responseStatus:
                mutation === "candidate-declined-in-calendar" && email === plan.candidate.email
                  ? "declined"
                  : "needsAction",
            })),
          };
        });
      const roles = vi.spyOn(candidateArrival, "matchingCandidateMailRoles").mockResolvedValue([
        {
          id: mutation === "unrelated-role-letter" ? "other-role" : plan.roleId,
          title: "Test role",
          sourceThreadId: "test-thread",
        },
      ]);
      vi.spyOn(
        f.connector as unknown as { instantlyCampaignScope: () => Promise<unknown> },
        "instantlyCampaignScope",
      ).mockResolvedValue({ campaignIds: [anchor.campaign_id], workspaceKey: "role-1" });
      f.rest.mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (request.method === "POST") return Response.json({ id: "sent-confirmation" });
        nativeReads++;
        if (path.includes("/accounts/")) {
          changed = ["completed-cancel", "uncertain-reschedule", "executing-cancel"].includes(
            mutation,
          );
          return Response.json({ email: anchor.eaccount, status: 1, setup_pending: false });
        }
        if (path.endsWith("/emails")) {
          if (
            mutation === "another-page" &&
            !new URL(request.url).searchParams.has("starting_after")
          )
            return Response.json({
              items: [{ ...anchor, ue_type: 3 }],
              next_starting_after: anchor.id,
            });
          const arrived = [
            "unimported-cancellation",
            "unrelated-role-letter",
            "same-thread-without-direction",
          ].includes(mutation);
          return Response.json({
            items: arrived
              ? [
                  {
                    ...anchor,
                    id: "0193a5f0-0000-7000-8000-000000000055",
                    thread_id:
                      mutation === "same-thread-without-direction"
                        ? anchor.thread_id
                        : "new-subject",
                    ue_type: mutation === "same-thread-without-direction" ? null : 2,
                    timestamp_created: "2026-10-23T01:00:00Z",
                  },
                ]
              : [],
          });
        }
        return Response.json(anchor);
      });
      try {
        const events = await f.collect(
          args,
          replyRoute,
          mutation === "ordinary" ? ({ ...f.context, runId: "run-1" } as typeof actor) : actor,
        );
        if (mutation === "ordinary") expect(findUnique).not.toHaveBeenCalled();
        else
          expect(findUnique).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "confirmation-1" } }),
          );
        const rejectedIdentity = [
          "ordinary",
          "missing-effect",
          "foreign-owner",
          "changed-request",
        ].includes(mutation);
        expect(bind).toHaveBeenCalledTimes(rejectedIdentity ? 0 : 1);
        if (!rejectedIdentity)
          expect(bind).toHaveBeenCalledWith(
            f.prisma,
            expect.objectContaining({ userId: actor.userId, spaceId: actor.spaceId }),
            {
              threadId: "thread-1",
              planId: plan.id,
              operation: "confirm",
              effectId: "confirmation-1",
            },
          );
        const posts = f.rest.mock.calls.filter((call) => new Request(...call).method === "POST");
        const shouldSend = [
          "current",
          "ordinary",
          "legacy-key",
          "unrelated-role-letter",
          "another-page",
        ].includes(mutation);
        expect(posts).toHaveLength(shouldSend ? 1 : 0);
        expect(events[0]).toMatchObject({
          type: shouldSend ? "result" : "error",
        });
      } finally {
        roles.mockRestore();
        live.mockRestore();
        load.mockRestore();
        bind.mockRestore();
        await f.connector.close();
      }
    },
  );
  it.each(["native_instantly_get_email", "native_instantly_reply_to_email"])(
    "rejects foreign role campaign before exposing or replying via %s",
    async (toolName) => {
      const f = fixture();
      f.assignment.allowedTools.push("reply_to_email");
      vi.spyOn(
        f.connector as unknown as {
          instantlyCampaignScope: () => Promise<{ campaignIds: string[] }>;
        },
        "instantlyCampaignScope",
      ).mockResolvedValue({ campaignIds: [anchor.organization_id] });
      try {
        const args =
          toolName === "native_instantly_get_email"
            ? { id: anchor.id }
            : {
                reply_to_uuid: anchor.id,
                eaccount: anchor.eaccount,
                body: { text: "Synthetic reply" },
              };
        expect(await f.collect(args, { ...route, toolName })).toMatchObject([{ type: "error" }]);
        expect(f.rest).toHaveBeenCalledTimes(1);
        expect(new Request(...f.rest.mock.calls[0]!).method).toBe("GET");
      } finally {
        await f.connector.close();
      }
    },
  );
  it.each([
    ["the role emailed that person", true],
    ["the role never emailed that person", false],
  ])(
    "reads a reply filed under another of the account's campaigns when %s",
    async (_case, emailed) => {
      const f = fixture();
      const roleCampaign = "123e4567-e89b-42d3-a456-426614174009";
      const reply = { ...structuredClone(anchor), lead: "person@example.test" };
      f.state.callResult = { content: [], structuredContent: reply };
      // The reply's campaign is the account's own, not the role's.
      Object.assign(f.prisma, {
        run: { findFirst: vi.fn(async () => ({ thread: { activeRecruitingRoleId: "my-role" } })) },
        $queryRaw: vi.fn(async () => []),
        recruitingRoleCampaign: {
          findFirst: vi.fn(async () => null),
          findMany: vi.fn(async () => [{ campaignId: anchor.campaign_id }]),
        },
        recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
      });
      f.state.page = {
        items: emailed
          ? [
              {
                ...structuredClone(anchor),
                campaign_id: roleCampaign,
                ue_type: 1,
                lead: reply.lead,
              },
            ]
          : [],
      };
      vi.spyOn(
        f.connector as unknown as {
          instantlyCampaignScope: () => Promise<{ campaignIds: string[] }>;
        },
        "instantlyCampaignScope",
      ).mockResolvedValue({ campaignIds: [roleCampaign] });
      try {
        const events = await f.collect(
          { id: anchor.id },
          { ...route, toolName: "native_instantly_get_email" },
          { ...f.context, runId: "run-1" } as typeof f.context,
        );
        expect(events.at(-1)).toMatchObject({ type: emailed ? "result" : "error" });
        const asked = f.rest.mock.calls
          .map((call) => new URL(new Request(...call).url))
          .find((url) => url.pathname === "/api/v2/emails");
        expect(asked?.searchParams.get("campaign_id")).toBe(roleCampaign);
        expect(asked?.searchParams.get("lead")).toBe(reply.lead);
      } finally {
        await f.connector.close();
      }
    },
  );
  it.each([
    "native_instantly_get_email",
    "native_instantly_list_mailbox_emails",
    "native_instantly_reply_to_email",
  ])("fences a role switch across native awaits for %s", async (toolName) => {
    const f = fixture();
    f.assignment.allowedTools.push("reply_to_email");
    f.state.accounts = [anchor.eaccount];
    const stable = { campaignIds: [anchor.campaign_id], workspaceKey: "role-a" };
    const scope = vi
      .spyOn(
        f.connector as unknown as { instantlyCampaignScope: () => Promise<unknown> },
        "instantlyCampaignScope",
      )
      .mockResolvedValueOnce(stable)
      .mockResolvedValueOnce(stable)
      .mockResolvedValue({ ...stable, workspaceKey: "role-b" });
    try {
      const args =
        toolName === "native_instantly_get_email"
          ? { id: anchor.id }
          : toolName === "native_instantly_list_mailbox_emails"
            ? { eaccount: anchor.eaccount }
            : {
                reply_to_uuid: anchor.id,
                eaccount: anchor.eaccount,
                body: { text: "Synthetic reply" },
              };
      expect(await f.collect(args, { ...route, toolName })).toMatchObject([{ type: "error" }]);
      expect(scope).toHaveBeenCalledTimes(3);
      expect(f.rest.mock.calls.every((call) => new Request(...call).method === "GET")).toBe(true);
      if (toolName === "native_instantly_reply_to_email")
        expect(
          f.rest.mock.calls.some((call) =>
            new URL(logicalHref(...call)).pathname.endsWith("/emails/reply"),
          ),
        ).toBe(false);
    } finally {
      await f.connector.close();
    }
  });
  it("filters existing native mailbox reads by exact current campaign", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as {
        instantlyCampaignScope: () => Promise<{ campaignIds: string[] }>;
      },
      "instantlyCampaignScope",
    ).mockResolvedValue({ campaignIds: [anchor.campaign_id] });
    try {
      expect(
        await f.collect(
          { eaccount: anchor.eaccount },
          { ...route, toolName: "native_instantly_list_mailbox_emails" },
        ),
      ).toMatchObject([{ type: "result" }]);
      const emailCall = f.rest.mock.calls.find(
        (call) => new URL(logicalHref(...call)).pathname === "/api/v2/emails",
      )!;
      const url = new URL(logicalHref(...emailCall));
      expect(url.searchParams.get("campaign_id")).toBe(anchor.campaign_id);
      expect(url.searchParams.get("eaccount")).toBe(anchor.eaccount);
    } finally {
      await f.connector.close();
    }
  });
  it.each([
    "get_thread_history",
    route.toolName,
    "search_contact_emails",
    "native_instantly_search_contact_emails",
  ])("handles offered remote %s explicitly without routing it to REST", async (toolName) => {
    const f = fixture();
    f.state.tools.push({ name: toolName, inputSchema: { type: "object" } });
    f.assignment.allowedTools.push(toolName);
    try {
      const tools = await f.connector.discoverTools(f.context as never);
      const isContact = toolName.includes("contact");
      const localName = isContact ? "search_contact_emails" : "get_thread_history";
      expect(tools.some((tool) => tool.name === `instantly__demo__${localName}`)).toBe(false);
      expect(
        await f.collect(
          isContact ? { email: anchor.from_address_email } : undefined,
          isContact ? { ...route, toolName: "native_instantly_search_contact_emails" } : route,
        ),
      ).toMatchObject([{ type: "error" }]);
      expect(f.rest).not.toHaveBeenCalled();
      const remote = (await f.discover(toolName))!;
      expect(remote.name).toBe(`mcp__demo__${toolName}`);
      expect(remote.readOnly).not.toBe(true);
      if (toolName === localName) {
        expect(await f.collect({}, remote.route as typeof route)).toMatchObject([
          { type: "result" },
        ]);
        expect(f.state.calls).toEqual([toolName]);
      }
    } finally {
      await f.connector.close();
    }
  });
  it.each([
    "get_thread_history",
    route.toolName,
    "search_contact_emails",
    "native_instantly_search_contact_emails",
  ])("does not intercept a third-party remote %s", async (toolName) => {
    const f = fixture("https://unrelated.example.test/mcp");
    f.assignment.allowedTools = [toolName];
    f.state.tools = [{ name: toolName, inputSchema: { type: "object" } }];
    try {
      const tools = await f.connector.discoverTools(f.context as never);
      expect(tools).toHaveLength(1);
      expect(tools[0]!.readOnly).not.toBe(true);
      expect(await f.collect({}, tools[0]!.route as typeof route)).toMatchObject([
        { type: "result" },
      ]);
      expect(f.state.calls).toEqual([toolName]);
      expect(f.rest).not.toHaveBeenCalled();
    } finally {
      await f.connector.close();
    }
  });
  it("preserves local read-only classification for deferred tools without trusting remote hints", async () => {
    const f = fixture();
    const write = {
      name: "send_email",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    };
    f.state.tools.push(
      write,
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `extra_${index}`,
        inputSchema: { type: "object" },
      })),
    );
    f.assignment.allowAllTools = true;
    try {
      const tools = await f.connector.discoverTools(f.context as never);
      expect(tools.some((tool) => tool.deferred)).toBe(true);
      const resolve = async (toolName: string, args: Record<string, unknown>) => {
        const found = tools.find((tool) => tool.route?.toolName === toolName)!;
        return f.connector.resolveCall(
          { tool: found.name, route: found.route, executionId: "lazy-history", args },
          f.context as never,
        );
      };
      const local = await resolve(route.toolName, { anchor_id: anchor.id });
      expect(local!.tool.readOnly).toBe(true);
      expect(toolRequiresApproval(local!.tool.name, true, local!.tool.readOnly)).toBe(false);
      const contact = await resolve("native_instantly_search_contact_emails", {
        email: anchor.from_address_email,
      });
      expect(contact!.tool.readOnly).toBe(true);
      expect(toolRequiresApproval(contact!.tool.name, true, contact!.tool.readOnly)).toBe(false);
      const remote = await resolve("send_email", {});
      expect(remote!.tool.readOnly).not.toBe(true);
      expect(toolRequiresApproval(remote!.tool.name, true, remote!.tool.readOnly)).toBe(true);
    } finally {
      await f.connector.close();
    }
  });
  it.each([
    {},
    { anchor_id: "not-a-uuid" },
    { anchor_id: anchor.id, limit: 0 },
    { anchor_id: anchor.id, limit: 101 },
    { anchor_id: anchor.id, starting_after: " " },
    { anchor_id: anchor.id, search: "anything" },
  ])("rejects malformed input before reading provider data: %j", async (args) => {
    const f = fixture();
    try {
      expect(await f.collect(args)).toMatchObject([{ type: "error" }]);
      expect(f.state.calls).toEqual([]);
      expect(f.rest).not.toHaveBeenCalled();
    } finally {
      await f.connector.close();
    }
  });
  it("reuses a raw Authorization API key only in the official REST bearer header", async () => {
    const f = fixture();
    f.state.material = { headers: { Authorization: f.state.key } };
    try {
      expect(await f.collect()).toMatchObject([{ type: "result" }]);
      expect(f.rest).toHaveBeenCalledOnce();
    } finally {
      await f.connector.close();
    }
  });
  it("reads the role's own mailbox for the address a Gmail search looked for", async () => {
    const f = fixture();
    vi.spyOn(
      f.connector as unknown as { instantlyCampaignScope: () => Promise<null> },
      "instantlyCampaignScope",
    ).mockResolvedValue(null);
    const byServer = f.prisma.botMcpServer.findFirst.getMockImplementation()!;
    f.prisma.botMcpServer.findFirst.mockImplementation((async (args: {
      where: Record<string, unknown> & { server?: { endpoint?: string } };
    }) =>
      args.where.server?.endpoint === f.server.endpoint &&
      args.where.botId === f.context.botId &&
      args.where.userId === f.context.userId
        ? f.assignment
        : byServer(args as never)) as never);
    f.prisma.message.findMany.mockResolvedValue([
      {
        threadId: "role-thread",
        thread: { spaceId: f.context.spaceId },
        blocks: [{ kind: "text", text: "回复 noah-test@example.test 那封邮件" }],
      },
    ] as never);
    f.state.page = {
      items: [
        { ...anchor, lead: "noah-test@example.test", from_address_email: "noah-test@example.test" },
      ],
    };
    const run = { ...f.context, runId: "run-gmail-fallback" };
    const roleMailboxFor = (args: Record<string, unknown>) =>
      (
        f.connector as unknown as {
          roleMailboxFor: (
            call: unknown,
            context: unknown,
          ) => Promise<{ text: string } | undefined>;
        }
      ).roleMailboxFor(
        {
          tool: "mcp__gmail__search_threads",
          route: { ...route, toolName: "search_threads" },
          args,
        },
        run,
      );
    try {
      await f.connector.discoverTools(f.context as never);
      const typed = await roleMailboxFor({ query: "from:noah-test@example.test" });
      expect(typed?.text).toContain("The role's own mailbox");
      expect(typed?.text).toContain(anchor.id);
      expect(typed?.text).not.toContain("could not be read");
      // A guessed address keeps the contact-email guard.
      const guessed = await roleMailboxFor({ query: "noah.test@example.test" });
      expect(guessed?.text).toMatch(/could not be read: No stored email/);
      expect(await roleMailboxFor({ query: "Noah" })).toBeUndefined();
    } finally {
      await f.connector.close();
    }
  });
});

describe("MCP connector session cache", () => {
  it.each(["direct"])(
    "marks a thrown %s tool call uncertain and preserves returned provider errors",
    async () => {
      const state = {
        failNext: false,
        initializations: 0,
        calls: [] as string[],
        callError: new Error("response timed out: fixture-token") as Error | undefined,
        callResult: {
          isError: true,
          content: [{ type: "text", text: "provider rejected fixture-token" }],
        },
        tools: [{ name: "echo", inputSchema: { type: "object" } }],
      };
      vi.stubGlobal("fetch", mcpFetch(state));
      const connector = new McpConnector(
        {
          botMcpServer: {
            findMany: vi
              .fn()
              .mockResolvedValue([{ ...ASSIGNMENT, server: { ...SERVER, secretId: "secret-1" } }]),
            findFirst: vi.fn().mockResolvedValue({
              ...ASSIGNMENT,
              server: { ...SERVER, secretId: "secret-1" },
            }),
          },
          secret: {
            findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }),
          },
        } as never,
        { load: async () => JSON.stringify({ secret: "fixture-token" }) } as never,
        { network: TEST_NETWORK },
      );
      const context = {
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never;
      const tool = (await connector.discoverTools(context))[0]!;
      const call = {
        tool: tool.name,
        args: {},
        route: tool.route,
        executionId: "transport-test",
      };
      try {
        const failed = [];
        for await (const event of connector.execute(call, context)) failed.push(event);
        expect(failed).toEqual([
          { type: "error", message: expect.any(String), outcome: "uncertain" },
        ]);
        expect(JSON.stringify(failed)).not.toContain("fixture-token");
        expect(state.calls).toEqual(["echo"]);

        // 11-13 staging: Gmail answered "missing authentication credential" for a recruiter
        // who never connected it; that call did nothing, so it is not an uncertain send.
        state.callError = new Error(
          "Error POSTing to endpoint: Request is missing required authentication credential.",
        );
        const signedOut = [];
        for await (const event of connector.execute(call, context)) signedOut.push(event);
        expect(signedOut).toEqual([
          {
            type: "error",
            message: expect.stringContaining("is not connected for this recruiter"),
          },
        ]);
        // 11-13 staging: Kruit told the recruiter the draft was "not saved to the mailbox".
        expect(JSON.stringify(signedOut)).toContain("such as a drafted email, is still there");

        state.callError = undefined;
        const returned = [];
        for await (const event of connector.execute(call, context)) returned.push(event);
        expect(returned).toMatchObject([{ type: "result", data: { isError: true } }]);
        expect(JSON.stringify(returned)).not.toContain("fixture-token");
      } finally {
        await connector.close();
      }
    },
  );

  it("fails a read that never answers instead of holding the run", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      hang: true,
      tools: [{ name: "list_emails", inputSchema: { type: "object" } }],
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 10);
      return controller.signal;
    });
    const connector = new McpConnector(
      {
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    try {
      const tool = (await connector.discoverTools(context))[0]!;
      const events = [];
      for await (const event of connector.execute(
        { tool: tool.name, args: {}, route: tool.route, executionId: "hung-read" },
        context,
      ))
        events.push(event);
      expect(events).toEqual([
        expect.objectContaining({
          type: "error",
          message: expect.stringContaining("list_emails did not answer within 90 seconds"),
        }),
      ]);
    } finally {
      timeout.mockRestore();
      await connector.close();
    }
  });

  it("keeps the shared session when the caller stops waiting for a call", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      hang: true,
      tools: [{ name: "echo", inputSchema: { type: "object" } }],
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(
      {
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const contextWith = (signal: AbortSignal) =>
      ({ spaceId: "w1", userId: "u1", botId: "bot-1", signal }) as never;
    try {
      const tool = (await connector.discoverTools(contextWith(new AbortController().signal)))[0]!;
      const caller = new AbortController();
      const events: unknown[] = [];
      const cancelled = (async () => {
        for await (const event of connector.execute(
          { tool: tool.name, args: {}, route: tool.route, executionId: "cancelled" },
          contextWith(caller.signal),
        ))
          events.push(event);
      })();
      await vi.waitFor(() => expect(state.initializations).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      caller.abort();
      await cancelled;
      expect(events).toMatchObject([{ type: "error" }]);
      state.hang = false;
      const next: unknown[] = [];
      for await (const event of connector.execute(
        { tool: tool.name, args: {}, route: tool.route, executionId: "next" },
        contextWith(new AbortController().signal),
      ))
        next.push(event);
      expect(next).toMatchObject([{ type: "result" }]);
      expect(state.initializations).toBe(1);
    } finally {
      await connector.close();
    }
  });

  it.each(["assignment", "authorization", "session", "cancellation"])(
    "keeps a pre-dispatch %s failure an ordinary error",
    async (failure) => {
      const state = { failNext: failure === "session", initializations: 0, calls: [] as string[] };
      vi.stubGlobal("fetch", mcpFetch(state));
      const connector = new McpConnector(
        {
          botMcpServer: {
            findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
            findFirst:
              failure === "authorization"
                ? vi.fn().mockRejectedValue(new Error("lookup failed: Bearer fixture-token"))
                : vi.fn().mockResolvedValue(failure === "assignment" ? null : ASSIGNMENT),
          },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      const controller = new AbortController();
      const context = {
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: controller.signal,
      } as never;
      try {
        if (failure === "cancellation") {
          await connector.discoverTools(context);
          controller.abort();
        }
        const events = [];
        for await (const event of connector.execute(
          {
            tool: "mcp__demo__echo",
            args: {},
            route: {
              connectorId: "mcp",
              resourceId: SERVER.id,
              resourceRevision: SERVER.revision,
              toolName: "echo",
            },
            executionId: "before-dispatch",
          },
          context,
        ))
          events.push(event);
        expect(events).toEqual([{ type: "error", message: expect.any(String) }]);
        expect(JSON.stringify(events)).not.toContain("fixture-token");
        expect(state.calls).toEqual([]);
      } finally {
        await connector.close();
      }
    },
  );

  it.each([
    "accepted",
    "live-refresh",
    "live-revoked",
    "live-endpoint",
    "live-later-notification",
    "revoked",
    "disabled",
    "endpoint",
    "transport",
    "revision",
    "foreign-owner",
    "pointer",
    "missing-secret",
    "ref",
    "digest",
    "later-notification",
    "cancelled",
  ])("publishes only the authoritative refreshed MCP connection: %s", async (change) => {
    const controller = new AbortController();
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: controller.signal,
    };
    const initial = {
      oauth: {
        obtainedAt: 1,
        tokens: {
          access_token: "expired-access",
          refresh_token: "initial-refresh",
          token_type: "bearer",
          expires_in: 1,
        },
      },
    };
    const accepted = {
      oauth: {
        obtainedAt: Date.now(),
        tokens: {
          access_token: "accepted-access",
          refresh_token: "accepted-refresh",
          token_type: "bearer",
          expires_in: 3600,
        },
      },
    };
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: "initial-secret" } };
    const current: Omit<typeof assignment.server, "secretId"> & {
      secretId: string | null;
      userId: string;
      spaceId: string;
      enabled: boolean;
    } = { ...assignment.server, userId: "u1", spaceId: "w1", enabled: true };
    let row: { id: string; ciphertext: string } | null = {
      id: "initial-secret",
      ciphertext: "initial-ref",
    };
    let notify = (_ref: string) => {};
    let afterLiveRefresh = false;
    const load = vi.fn(async (ref: string) => {
      if (ref === "initial-ref") return JSON.stringify(initial);
      if (
        change === "later-notification" ||
        (afterLiveRefresh && change === "live-later-notification")
      )
        notify(ref);
      if (change === "cancelled") controller.abort();
      return JSON.stringify(change === "digest" ? initial : accepted);
    });
    const findServer = vi.fn(
      async ({
        where,
      }: {
        where: { id: string; spaceId: string; userId: string; enabled: boolean };
      }) =>
        current.id === where.id &&
        current.spaceId === where.spaceId &&
        current.userId === where.userId &&
        current.enabled === where.enabled
          ? current
          : null,
    );
    const prisma = {
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      mcpServer: { findFirst: findServer },
      secret: { findFirst: vi.fn(async () => row) },
    };
    const refresh = vi.fn();
    let activeMaterial: OAuthMaterial | undefined;
    const providerFor: McpOAuthBroker["providerFor"] = async (
      _server,
      _context,
      loaded,
      persisted,
    ) => {
      if (!loaded) throw new Error("expected loaded OAuth material");
      activeMaterial = loaded.material;
      return new StoredMcpOAuthProvider(SERVER.id, loaded.material, async () => undefined, {
        refreshNetwork: async () => ({ fetch: globalThis.fetch, close: async () => undefined }),
        refresh: async () => {
          refresh();
          Object.assign(loaded.material, structuredClone(accepted));
          row = { id: "accepted-secret", ciphertext: "accepted-ref" };
          current.secretId = row.id;
          persisted?.({ id: row.id, ref: row.ciphertext, material: accepted });
          // The broker adopts its committed grant before flushing the native store notification.
          notify(row.ciphertext);
          if (change === "revoked") current.secretId = null;
          if (change === "disabled") current.enabled = false;
          if (change === "endpoint") current.endpoint = "https://other.example.test/mcp";
          if (change === "transport") current.transport = "sse";
          if (change === "revision") current.revision += 1;
          if (change === "foreign-owner") current.userId = "u2";
          if (change === "pointer") current.secretId = "other-secret";
          if (change === "missing-secret") row = null;
          if (change === "ref") row!.ciphertext = "other-ref";
        },
      });
    };
    const state = { failNext: false, initializations: 0, calls: [] as string[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(
      prisma as never,
      {
        load,
        onChange(listener: (ref: string) => void) {
          notify = listener;
          return () => {};
        },
      } as never,
      { network: TEST_NETWORK },
      { providerFor } as McpOAuthBroker,
    );
    try {
      const tools = await connector.discoverTools(context as never);
      expect(refresh).toHaveBeenCalledOnce();
      const succeeds = change === "accepted" || change.startsWith("live-");
      expect(tools).toHaveLength(succeeds ? 1 : 0);
      expect((connector as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(
        succeeds ? 1 : 0,
      );
      expect(prisma.secret.findFirst).toHaveBeenLastCalledWith({
        where: { id: "accepted-secret", userId: "u1", spaceId: "w1" },
      });
      if (["missing-secret", "ref"].includes(change)) expect(findServer).not.toHaveBeenCalled();
      else
        expect(findServer).toHaveBeenCalledWith({
          where: { id: SERVER.id, userId: "u1", spaceId: "w1", enabled: true },
        });
      if (change.startsWith("live-")) {
        activeMaterial!.oauth!.obtainedAt = 1;
        const events = [];
        for await (const event of connector.execute(
          {
            tool: tools[0]!.name,
            args: {},
            executionId: "live-refresh",
            route: tools[0]!.route,
          },
          context as never,
        ))
          events.push(event);
        expect(events).toMatchObject([{ type: "result" }]);
        expect(refresh).toHaveBeenCalledTimes(2);
        expect((connector as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(1);
        afterLiveRefresh = true;
        if (change === "live-refresh") {
          await connector.discoverTools(context as never);
          expect(state.initializations).toBe(1);
        } else {
          if (change === "live-revoked") current.secretId = null;
          if (change === "live-endpoint") current.endpoint = "https://other.example.test/mcp";
          notify("accepted-ref");
          const denied = [];
          for await (const event of connector.execute(
            {
              tool: tools[0]!.name,
              args: {},
              executionId: "after-live-change",
              route: tools[0]!.route,
            },
            context as never,
          ))
            denied.push(event);
          expect(denied).toMatchObject([{ type: "error" }]);
          expect(state.calls).toEqual(["echo"]);
          expect((connector as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(
            0,
          );
        }
      } else if (change === "accepted") {
        await connector.discoverTools(context as never);
        expect(refresh).toHaveBeenCalledOnce();
        expect(state.initializations).toBe(1);
      }
    } finally {
      await connector.close();
    }
  });

  it("keeps sessions across unchanged TTL reads and reconnects on observed rotation", async () => {
    vi.useFakeTimers();
    const fake = infisicalFake();
    const store = new InfisicalSecretStore({ ...fake.options, cacheTtlMs: 100 });
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    await store.start();
    const record = await store.put(
      JSON.stringify({ headers: { Authorization: "Bearer initial" } }),
      context,
    );
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: record.id, ciphertext: record.ref })) },
    };
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, store, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const reads = fake.fetcher.mock.calls.length;
      await connector.discoverTools(context);
      expect(fake.fetcher).toHaveBeenCalledTimes(reads);
      expect(state.initializations).toBe(1);
      const changed = vi.fn();
      store.onChange(changed);
      await vi.advanceTimersByTimeAsync(100);
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      expect(changed).not.toHaveBeenCalled();
      fake.values.set(
        record.ref.split(":").at(-1)!,
        JSON.stringify({ headers: { Authorization: "Bearer rotated" } }),
      );
      await vi.advanceTimersByTimeAsync(100);
      await connector.discoverTools(context);
      expect(changed).toHaveBeenCalledExactlyOnceWith(record.ref);
      expect(state.initializations).toBe(2);
      expect(state.headers.some((headers) => headers.authorization === "Bearer rotated")).toBe(
        true,
      );
    } finally {
      await connector.close();
      await store.close();
      vi.useRealTimers();
    }
  });

  it("detects rotation after digest eviction and evicts deleted credentials", async () => {
    vi.useFakeTimers();
    const fake = infisicalFake();
    const store = new InfisicalSecretStore({
      ...fake.options,
      cacheTtlMs: 100,
      cacheMaxEntries: 1,
    });
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    await store.start();
    const record = await store.put(
      JSON.stringify({ headers: { Authorization: "Bearer initial" } }),
      context,
    );
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: record.id, ciphertext: record.ref })) },
    };
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, store, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const changed = vi.fn();
      store.onChange(changed);
      await store.put("unrelated", context);
      fake.values.set(
        record.ref.split(":").at(-1)!,
        JSON.stringify({ headers: { Authorization: "Bearer rotated" } }),
      );
      await vi.advanceTimersByTimeAsync(100);
      await connector.discoverTools(context);
      expect(changed).not.toHaveBeenCalledWith(record.ref);
      expect(state.initializations).toBe(2);
      expect(state.headers.some((headers) => headers.authorization === "Bearer rotated")).toBe(
        true,
      );
      fake.values.delete(record.ref.split(":").at(-1)!);
      await vi.advanceTimersByTimeAsync(100);
      // Discovery suppresses per-server errors; no tools from the deleted credential survive.
      await expect(connector.discoverTools(context)).resolves.toEqual([]);
      expect((connector as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
    } finally {
      await connector.close();
      await store.close();
      vi.useRealTimers();
    }
  });

  it("keeps a live session working during a secret-store outage after TTL", async () => {
    vi.useFakeTimers();
    const sink = createTestSink();
    const previousLogger = getLogger();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const fake = infisicalFake();
    const store = new InfisicalSecretStore({ ...fake.options, cacheTtlMs: 100 });
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    await store.start();
    const record = await store.put(
      JSON.stringify({ headers: { Authorization: "Bearer initial" } }),
      context,
    );
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: record.id, ciphertext: record.ref })) },
    };
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, store, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const reads = fake.fetcher.mock.calls.length;
      fake.offline = true;
      await vi.advanceTimersByTimeAsync(100);
      const tools = await connector.discoverTools(context);
      expect(tools).toHaveLength(1);
      expect(fake.fetcher.mock.calls.length).toBeGreaterThan(reads);
      expect(state.initializations).toBe(1);
      expect(state.headers.at(-1)?.authorization).toBe("Bearer initial");
      const events = [];
      for (const tool of tools) {
        const call = { tool: tool.name, args: {}, executionId: "test", route: tool.route };
        for await (const event of connector.execute(call, context)) events.push(event);
      }
      expect(events).toMatchObject([{ type: "result" }]);
      expect(state.initializations).toBe(1);
      expect(
        sink.events.filter(
          (event) => !["discovery.cache", "mcp.call.timing"].includes(event.message),
        ),
      ).toHaveLength(2);
      const log = JSON.stringify(sink.events);
      expect(log).toContain("MCP secret revalidation failed");
      expect(log).not.toContain("private response value");
      expect(log).not.toContain(record.ref);
      expect(log).not.toContain(record.id);
      expect(log).not.toContain("Bearer initial");
      // Recovery still revalidates and observes a rotation without a manual read.
      fake.offline = false;
      fake.values.set(
        record.ref.split(":").at(-1)!,
        JSON.stringify({ headers: { Authorization: "Bearer rotated" } }),
      );
      expect(await connector.discoverTools(context)).toHaveLength(1);
      expect(state.initializations).toBe(2);
      expect(state.headers.at(-1)?.authorization).toBe("Bearer rotated");
    } finally {
      await connector.close();
      await store.close();
      installLogger(previousLogger);
      vi.useRealTimers();
    }
  });

  it("reconnects a legacy session when migration publishes the old ref through realtime", async () => {
    const fake = infisicalFake();
    const fanout = new InMemoryRealtimeFanout();
    const source = new ComposedSecretStore(new EncryptedSecretStore("fake-key"), undefined, fanout);
    const target = new ComposedSecretStore(
      new EncryptedSecretStore("fake-key"),
      new InfisicalSecretStore(fake.options),
      fanout,
    );
    const worker = new ComposedSecretStore(
      new EncryptedSecretStore("fake-key"),
      new InfisicalSecretStore(fake.options),
      fanout,
    );
    await source.start();
    await target.start();
    await worker.start();
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    const record = await source.put(
      JSON.stringify({ headers: { Authorization: "Bearer fake" } }),
      context,
    );
    const row = { id: record.id, ciphertext: record.ref };
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => row) },
    };
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, worker, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const result = await migrateSecrets(
        {
          async *rows() {
            yield { id: row.id, recordId: row.id, ref: row.ciphertext, label: "secret" };
          },
          async replace(original, ref) {
            if (original.ref !== row.ciphertext) return false;
            row.ciphertext = ref;
            return true;
          },
          async referenced(ref) {
            return row.ciphertext === ref;
          },
        },
        source,
        target,
        context,
        { direction: "forward" },
      );
      expect(result.migrated).toBe(1);
      await connector.discoverTools(context);
      expect(state.initializations).toBe(2);
    } finally {
      await connector.close();
      await source.close();
      await target.close();
      await worker.close();
      await fanout.close();
    }
  });

  it("defers a large MCP catalog to the tool search", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      tools: Array.from({ length: 30 }, (_, index) => ({
        name: `tool_${String(index).padStart(2, "0")}`,
        description: `Tool ${index}`,
        inputSchema: {
          type: "object",
          properties: { value: { type: "string", description: `schema-marker-${index}` } },
          required: ["value"],
        },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    const tools = await connector.discoverTools(context);

    expect(tools).toHaveLength(30);
    expect(tools.every((tool) => tool.deferred)).toBe(true);
    await connector.close();
  });

  it("keeps the built-in people search direct when the rest is deferred", async () => {
    // Keyless, so the connection asks for the search tools only and not the paid agent run.
    vi.stubEnv("EXA_API_KEY", "");
    const state = {
      failNext: false,
      initializations: 0,
      tools: Array.from({ length: 21 }, (_, index) => ({
        name: `tool_${index}`,
        inputSchema: { type: "object" },
      })),
    };
    const demo = mcpFetch(state);
    const exa = mcpFetch(state, PLATFORM_PEOPLE_SEARCH_ENDPOINT);
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
      logicalHref(input, init) === PLATFORM_PEOPLE_SEARCH_ENDPOINT
        ? exa(input, init)
        : demo(input, init),
    );
    const search = {
      ...ASSIGNMENT,
      serverId: "server-search",
      allowAllTools: false,
      allowedTools: ["tool_0"],
      server: {
        ...SERVER,
        id: "server-search",
        slug: "people-search",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    };
    const connector = new McpConnector(
      {
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([ASSIGNMENT, search]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(tools.filter((tool) => !tool.deferred).map((tool) => tool.name)).toEqual([
      "mcp__people-search__tool_0",
    ]);
    expect(tools.filter((tool) => tool.deferred)).toHaveLength(21);
    await connector.close();
    vi.unstubAllEnvs();
  });

  it("keeps each agent's core work tools direct when the rest is deferred", async () => {
    const core = ["suggest_time", "get_event", "update_event"];
    const state = {
      failNext: false,
      initializations: 0,
      tools: [
        ...Array.from({ length: 30 }, (_, index) => ({
          name: `tool_${index}`,
          inputSchema: { type: "object" },
        })),
        ...[...core, "create_event"].map((name) => ({ name, inputSchema: { type: "object" } })),
      ],
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const discover = async (bot: Record<string, unknown>) => {
      const connector = new McpConnector(
        {
          botMcpServer: {
            findMany: vi.fn().mockResolvedValue([{ ...ASSIGNMENT, bot }]),
            findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
          },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      try {
        const tools = await connector.discoverTools({
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          signal: new AbortController().signal,
        } as never);
        expect(tools.some((tool) => tool.deferred)).toBe(true);
        return tools.filter((tool) => !tool.deferred);
      } finally {
        await connector.close();
      }
    };
    const tools = await discover({ name: "Scheduling", spawnKey: "recruiting:u1:scheduling" });
    expect(tools.map((tool) => tool.name)).toEqual(core.map((name) => `mcp__demo__${name}`));
    // A booking goes through recruiting_scheduling, so the calendar's own create is not direct.
    expect(tools.map((tool) => tool.name)).not.toContain("mcp__demo__create_event");
    // Kruit itself answers candidates and books from the conversation, so it lists those too.
    expect(
      (await discover({ name: "Main", spawnKey: "recruiting:u1:main" })).map((t) => t.name),
    ).toEqual(["mcp__demo__suggest_time", "mcp__demo__update_event"]);
    // Another agent with the same connection finds them all with the tool search.
    expect(await discover({ name: "Researcher", spawnKey: null })).toEqual([]);
  });

  // 11-27 branch plays: an agent that saw the calendar's own create booked with it and left the
  // recruiter's guests off; Main in the account-wide chat answered a candidate the role's
  // conversation answered too, so the candidate got two replies.
  it("keeps booking on the role plan and only reports calendar reads in account chat", async () => {
    const names = [
      "create_event",
      "list_events",
      "reply_to_email",
      "get_email",
      "delete_event",
      "agent_run",
    ];
    vi.stubGlobal(
      "fetch",
      mcpFetch(
        {
          failNext: false,
          initializations: 0,
          tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
        },
        "https://calendarmcp.googleapis.com/mcp/v1",
      ),
    );
    const connector = new McpConnector(
      {
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([
            {
              ...ASSIGNMENT,
              server: { ...SERVER, endpoint: "https://calendarmcp.googleapis.com/mcp/v1" },
              bot: { name: "Outreach", spawnKey: "recruiting:u1:outreach" },
            },
          ]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const context = (accountWideConversation: boolean) =>
      ({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        accountWideConversation,
        signal: new AbortController().signal,
      }) as never;
    try {
      const listed = async (accountWide: boolean) =>
        (await connector.discoverTools(context(accountWide))).map((tool) => tool.name);
      expect(await listed(false)).toEqual([
        "mcp__demo__list_events",
        "mcp__demo__reply_to_email",
        "mcp__demo__get_email",
        "mcp__demo__delete_event",
        "mcp__demo__agent_run",
      ]);
      expect(await listed(true)).toEqual(["mcp__demo__list_events", "mcp__demo__get_email"]);
      await expect(connector.resolveCall(
        {
          tool: "create_event",
          route: { connectorId: "mcp", resourceId: SERVER.id, toolName: "create_event" },
          args: {},
          executionId: "report",
        } as never,
        context(true),
      )).rejects.toThrow("No tool create_event");
      // The booking plan still resolves the create it reviewed.
      const resolved = await connector.resolveCall(
        {
          tool: "create_event",
          route: { connectorId: "mcp", resourceId: SERVER.id, toolName: "create_event" },
          args: {},
          executionId: "plan",
        } as never,
        context(false),
      );
      expect(resolved?.tool.route?.toolName).toBe("create_event");
    } finally {
      await connector.close();
    }
  });

  describe("a connection whose provider refuses access", () => {
    const MAIL = {
      ...SERVER,
      id: "server-mail",
      slug: "mail",
      endpoint: "https://mail.example.test/mcp",
    };
    const MAIL_ASSIGNMENT = { ...ASSIGNMENT, serverId: MAIL.id, server: MAIL };
    const REFUSAL =
      "Access to this tool requires that your Google Cloud project (123) is enrolled in the Workspace Developer Preview Program.";
    function setup(callText = REFUSAL) {
      const mail = {
        failNext: false,
        initializations: 0,
        calls: [] as string[],
        tools: [
          { name: "create_draft", inputSchema: { type: "object" } },
          { name: "list_drafts", inputSchema: { type: "object" } },
        ],
        callResult: { isError: true, content: [{ type: "text", text: callText }] },
      };
      const campaigns = {
        failNext: false,
        initializations: 0,
        tools: [
          {
            name: "ensure_role_campaign",
            description: "Saves the role's email draft in its campaign.",
            inputSchema: { type: "object" },
          },
          { name: "get_weather", description: "Weather.", inputSchema: { type: "object" } },
        ],
      };
      const mailFetch = mcpFetch(mail, MAIL.endpoint);
      const campaignFetch = mcpFetch(campaigns);
      vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
        logicalHref(input, init) === MAIL.endpoint
          ? mailFetch(input, init)
          : campaignFetch(input, init),
      );
      const connector = new McpConnector(
        {
          botMcpServer: {
            findMany: vi.fn().mockResolvedValue([MAIL_ASSIGNMENT, ASSIGNMENT]),
            findFirst: vi.fn(async ({ where }) =>
              where.serverId === MAIL.id ? MAIL_ASSIGNMENT : ASSIGNMENT,
            ),
          },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      const context = {
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      };
      const call = async (toolName: string) => {
        const events = [];
        for await (const event of connector.execute(
          {
            tool: `mcp__mail__${toolName}`,
            executionId: toolName,
            route: { connectorId: "mcp", resourceId: MAIL.id, resourceRevision: 1, toolName },
            args: {},
          },
          context as never,
        ))
          events.push(event);
        return events;
      };
      return { mail, connector, context, call };
    }

    it("says once that it cannot be used, points to the alternative, and stops calling it", async () => {
      const { mail, connector, context, call } = setup();
      try {
        expect((await connector.discoverTools(context as never)).map((t) => t.name)).toContain(
          "mcp__mail__create_draft",
        );
        const first = await call("create_draft");
        expect(first).toEqual([
          {
            type: "error",
            message:
              "This connection can't be used right now: its provider refused access for this account (a setup, enrollment or permission problem), so retrying will not help, and its tools are left out for a while. Other assigned tools for this work: mcp__demo__ensure_role_campaign.",
          },
        ]);
        // The provider's own text, with its project number, never reaches the agent.
        expect(JSON.stringify(first)).not.toContain("123");
        // Later calls in the run never reach the provider.
        expect(await call("list_drafts")).toEqual([
          { type: "error", message: expect.stringMatching(/^This connection can't be used/) },
        ]);
        expect(mail.calls).toEqual(["create_draft"]);
        // Discovery, even the background refresh, leaves its tools out for the window.
        for (const operationId of [undefined, DISCOVERY_REFRESH_OPERATION]) {
          const names = (await connector.discoverTools({ ...context, operationId } as never)).map(
            (t) => t.name,
          );
          expect(names).toEqual(["mcp__demo__ensure_role_campaign", "mcp__demo__get_weather"]);
        }
        // It is never permanent: after the window the connection is offered and called again.
        vi.useFakeTimers({ now: Date.now() + DISCOVERY_CACHE_TTL_MS + 1, toFake: ["Date"] });
        expect((await connector.discoverTools(context as never)).map((t) => t.name)).toContain(
          "mcp__mail__create_draft",
        );
        await call("create_draft");
        expect(mail.calls).toEqual(["create_draft", "create_draft"]);
      } finally {
        vi.useRealTimers();
        await connector.close();
      }
    });

    it("leaves a connection usable after an argument error", async () => {
      const { mail, connector, context, call } = setup("Invalid argument: 'to' is required.");
      try {
        expect(await call("create_draft")).toEqual([
          { type: "result", data: expect.objectContaining({ isError: true }) },
        ]);
        await call("create_draft");
        expect(mail.calls).toEqual(["create_draft", "create_draft"]);
        expect((await connector.discoverTools(context as never)).map((t) => t.name)).toContain(
          "mcp__mail__create_draft",
        );
      } finally {
        await connector.close();
      }
    });
  });

  it("offers 20 MCP tools directly and defers them all at 21", async () => {
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    for (const count of [20, 21]) {
      const state = {
        failNext: false,
        initializations: 0,
        tools: Array.from({ length: count }, (_, index) => ({
          name: `tool_${index}`,
          inputSchema: { type: "object" },
        })),
      };
      vi.stubGlobal("fetch", mcpFetch(state));
      const connector = new McpConnector(
        {
          botMcpServer: {
            findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
            findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
          },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      const tools = await connector.discoverTools(context);
      expect(tools).toHaveLength(count);
      expect(tools[0]?.name).toMatch(/^mcp__demo__/);
      expect(tools.every((tool) => tool.deferred === (count === 21 || undefined))).toBe(true);
      await connector.close();
    }
  });

  it("records a discovery failure as a failed tool completion", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);

    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      spaceId: "w1",
      threadId: "thread-1",
      botId: "bot-1",
      runId: "run-1",
      type: "agent.tool.completed",
      payload: {
        name: "mcp__demo__discovery",
        executionId: "mcp-discovery-demo-run-1-0",
        outcome: "error",
      },
    });
    expect(append.mock.calls[0]?.[0].payload.error).toEqual(expect.any(String));
    await connector.close();
  });

  it("redacts credentials of a connect that failed before the session was cached", async () => {
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    // The connect itself fails, so the session never reaches the cache. The upstream
    // body quotes back the header it was sent, the way a strict server rejects one.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("rejected credential local-key", { status: 500 })),
    );
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(
      prisma as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ headers: { "X-Api-Key": "local-key" } })),
      } as never,
      { network: TEST_NETWORK, events: { append } },
    );

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);

    expect(append).toHaveBeenCalledTimes(1);
    const reason = String(append.mock.calls[0]?.[0].payload.error);
    expect(reason).not.toContain("local-key");
    expect(reason).toContain("[redacted]");
    await connector.close();
  });

  it("redacts the same failed connect for every concurrent waiter", async () => {
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("rejected credential local-key", { status: 500 })),
    );
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([localAssignment]),
        findFirst: vi.fn().mockResolvedValue(localAssignment),
      },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(
      prisma as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ headers: { "X-Api-Key": "local-key" } })),
      } as never,
      { network: TEST_NETWORK, events: { append } },
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    };

    // Both callers land on the same pending connect, so both receive the one
    // rejection it produces. Neither may see the credential it reflected.
    const [first, second] = await Promise.all([
      connector.discoverTools(context as never),
      connector.discoverTools(context as never),
    ]);

    expect(first).toEqual([]);
    expect(second).toEqual([]);
    expect(append).toHaveBeenCalledTimes(2);
    for (const call of append.mock.calls) {
      const message = String(call[0].payload.error);
      expect(message).not.toContain("local-key");
      expect(message).toContain("[redacted]");
    }
    await connector.close();
  });

  it("gives every discovery failure of one run its own executionId", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    };

    // Discovery is reached again on every lazy catalog access inside the same run; a
    // failure is memoised, so only a retry after the failure TTL records another event.
    vi.useFakeTimers({ toFake: ["Date"] });
    await connector.discoverTools(context as never);
    vi.setSystemTime(Date.now() + DISCOVERY_FAILURE_TTL_MS);
    await connector.discoverTools(context as never);
    vi.useRealTimers();

    expect(append).toHaveBeenCalledTimes(2);
    const ids = append.mock.calls.map((call) => call[0].payload.executionId);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^mcp-discovery-demo-run-1-\d+$/);
    await connector.close();
  });

  it("retries a remembered discovery failure on a refresh and serves runs from it", async () => {
    const server = { failNext: true, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(server));
    const prisma = { botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) } };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };

    expect(await connector.discoverTools(context as never)).toEqual([]);
    server.failNext = false;
    // A run inside the failure TTL skips the server; the refresh lists it again.
    expect(await connector.discoverTools(context as never)).toEqual([]);
    const refreshed = await connector.discoverTools({
      ...context,
      operationId: DISCOVERY_REFRESH_OPERATION,
    } as never);
    expect(refreshed.length).toBeGreaterThan(0);
    expect(await connector.discoverTools(context as never)).toEqual(refreshed);
    await connector.close();
  });

  it("leaves no discovery event when the failure happens outside a run", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const connector = new McpConnector(
      { botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) } } as never,
      {} as never,
      { network: TEST_NETWORK, events: { append } },
    );

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);

    expect(append).not.toHaveBeenCalled();
    await connector.close();
  });

  it("returns no tools when the MCP catalog is empty", async () => {
    const connector = new McpConnector(
      { botMcpServer: { findMany: vi.fn().mockResolvedValue([]) } } as never,
      {} as never,
    );
    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);
    await connector.close();
  });

  it("finds, validates, authorizes, and executes one deferred tool", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      tools: Array.from({ length: 30 }, (_, index) => ({
        name: `tool_${String(index).padStart(2, "0")}`,
        description: index === 29 ? "Find the final report" : `Utility ${index}`,
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const tools = await connector.discoverTools(context);
    const collect = async (call: Parameters<McpConnector["execute"]>[0]) => {
      const events: unknown[] = [];
      for await (const event of connector.execute(call as never, context)) events.push(event);
      return events;
    };

    const entries = catalogEntries(tools);
    const searched = searchCatalog(entries, { query: "final report", limit: 2 });
    expect(searched).toMatchObject({
      tools: [{ name: "mcp__demo__tool_29", description: "Find the final report" }],
    });
    expect(JSON.stringify(searched)).not.toContain("inputSchema");
    expect(searchCatalog(entries, { group: "demo" })).toEqual({
      group: "demo",
      names: Array.from(
        { length: 30 },
        (_, index) => `mcp__demo__tool_${String(index).padStart(2, "0")}`,
      ),
    });

    const found = tools.find((tool) => tool.name === "mcp__demo__tool_29")!;
    await expect(
      connector.resolveCall(
        {
          tool: "missing",
          args: { value: "x" },
          executionId: "unknown",
          route: { ...found.route!, toolName: "missing" },
        },
        context,
      ),
    ).rejects.toThrow("No tool missing on this connection.");
    await expect(
      connector.resolveCall(
        { tool: found.name, args: {}, executionId: "invalid", route: found.route },
        context,
      ),
    ).rejects.toThrow("arguments are invalid");

    const resolved = await connector.resolveCall(
      { tool: found.name, args: { value: "ok" }, executionId: "execute", route: found.route },
      context,
    );
    expect(resolved).toMatchObject({
      tool: { name: "mcp__demo__tool_29" },
      call: {
        tool: "mcp__demo__tool_29",
        args: { value: "ok" },
        route: { connectorId: "mcp", resourceId: "server-1", toolName: "tool_29" },
      },
    });
    expect(await collect(resolved!.call)).toMatchObject([{ type: "result" }]);
    expect(state.calls).toEqual(["tool_29"]);
    await connector.close();
  });

  it.each([
    ["direct", "stale"],
    ["direct", "missing"],
    ["deferred", "stale"],
    ["deferred", "missing"],
  ] as const)(
    "rejects a %s call with a %s server revision before connecting",
    async (path, revision) => {
      let assignment = ASSIGNMENT;
      const state = {
        failNext: false,
        initializations: 0,
        calls: [] as string[],
        tools: Array.from({ length: path === "direct" ? 1 : 21 }, (_, index) => ({
          name: `tool_${index}`,
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
        })),
      };
      vi.stubGlobal("fetch", mcpFetch(state));
      const prisma = {
        botMcpServer: {
          findMany: vi.fn(async () => [assignment]),
          findFirst: vi.fn(async () => assignment),
        },
      };
      const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
      const context = {
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never;
      const resolve = async () => {
        const exposed = await connector.discoverTools(context);
        const call = {
          tool: exposed[0]!.name,
          args: { value: "approved fixture" },
          executionId: "fixture",
          route: exposed[0]!.route,
        };
        if (path === "direct") return call;
        return (await connector.resolveCall(call, context))!.call;
      };
      const collect = async (call: Parameters<McpConnector["execute"]>[0]) => {
        const events = [];
        for await (const event of connector.execute(call, context)) events.push(event);
        return events;
      };
      try {
        const old = await resolve();
        assignment = { ...ASSIGNMENT, server: { ...SERVER, revision: 2 } };
        const route = { ...old.route! };
        if (revision === "missing") delete route.resourceRevision;
        const initializations = state.initializations;
        expect(await collect({ ...old, route })).toEqual([
          {
            type: "error",
            message: `MCP server changed; rediscover the tool before trying again. ${PATH_REFUSAL_NOTE}`,
          },
        ]);
        expect(state.initializations).toBe(initializations);
        expect(state.calls).toEqual([]);
        expect(prisma.botMcpServer.findFirst).toHaveBeenCalledOnce();

        const fresh = await resolve();
        expect(fresh.route?.resourceRevision).toBe(2);
        expect(await collect(fresh)).toMatchObject([{ type: "result" }]);
        expect(state.initializations).toBe(initializations + 1);
        expect(state.calls).toEqual(["tool_0"]);
        expect(prisma.botMcpServer.findFirst).toHaveBeenCalledTimes(2);
      } finally {
        await connector.close();
      }
    },
  );

  it.each(["localhost", "127.0.0.1", "[::1]"])(
    "blocks OAuth rediscovery to HTTP %s after invalid_client from a public server",
    async (host) => {
      const requests: Array<{ method: string; url: string }> = [];
      const metadataUrl = `http://${host}:8123/private-probe`;
      const provider = new StoredMcpOAuthProvider(
        "server-1",
        {
          oauth: {
            redirectUri: "https://app.example.test/mcp/oauth/callback",
            tokens: {
              access_token: "fake-stale-access",
              refresh_token: "fake-refresh",
              token_type: "bearer",
            },
            clientInformation: { client_id: "fake-client" },
            discoveryState: {
              authorizationServerUrl: "https://auth.example.test",
              resourceMetadata: {
                resource: SERVER.endpoint,
                authorization_servers: ["https://auth.example.test"],
              },
              authorizationServerMetadata: {
                issuer: "https://auth.example.test",
                authorization_endpoint: "https://auth.example.test/authorize",
                token_endpoint: "https://auth.example.test/token",
                response_types_supported: ["code"],
              },
            },
          },
        },
        async () => undefined,
      );
      const invalidate = vi.spyOn(provider, "invalidateCredentials");
      const connector = new McpConnector(
        { botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) } } as never,
        {} as never,
        {
          network: {
            resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
            fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
              const request = new Request(input, init);
              const url = logicalHref(input, init);
              requests.push({ method: request.method, url });
              if (url === SERVER.endpoint) {
                return new Response(null, {
                  status: 401,
                  headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"` },
                });
              }
              if (url === "https://auth.example.test/token") {
                return Response.json({ error: "invalid_client" }, { status: 400 });
              }
              return new Response(null, { status: 404 });
            }),
          },
        },
        { providerFor: vi.fn().mockResolvedValue(provider) } as unknown as McpOAuthBroker,
      );

      try {
        await expect(
          connector.discoverTools({
            spaceId: "w1",
            userId: "u1",
            botId: "bot-1",
            signal: new AbortController().signal,
          } as never),
        ).resolves.toEqual([]);

        expect(requests.slice(0, 2).map((request) => `${request.method} ${request.url}`)).toEqual([
          `POST ${SERVER.endpoint}`,
          "POST https://auth.example.test/token",
        ]);
        expect(invalidate.mock.calls).toEqual([["client"], ["tokens"]]);
        expect(provider.clientInformation()).toBeUndefined();
        await expect(provider.tokens()).resolves.toBeUndefined();
        expect(requests.some((request) => request.url === metadataUrl)).toBe(false);
        // Native invalid_client recovery retains validated discovery instead of following a new challenge.
        expect(provider.discoveryState()?.authorizationServerUrl).toBe("https://auth.example.test");
        expect(requests.every((request) => new URL(request.url).protocol === "https:")).toBe(true);
      } finally {
        await connector.close();
      }
    },
  );

  it("connects to an explicitly configured localhost HTTP server", async () => {
    const state = { failNext: false, initializations: 0 };
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp" },
    };
    vi.stubGlobal("fetch", mcpFetch(state, "http://localhost:8123/api/mcp"));
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(prisma as never, {} as never);

    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    await connector.close();
  });

  it("sends stored credentials to an explicitly configured localhost HTTP server", async () => {
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    vi.stubGlobal("fetch", mcpFetch(state, "http://localhost:8123/api/mcp"));
    const prisma = {
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(
      prisma as never,
      {
        load: vi
          .fn()
          .mockReturnValue(
            JSON.stringify({ secret: "local-token", headers: { "X-Api-Key": "local-key" } }),
          ),
      } as never,
    );

    await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(state.headers[0]?.authorization).toBe("Bearer local-token");
    expect(state.headers[0]?.["x-api-key"]).toBe("local-key");
    await connector.close();
  });

  it("evicts a session after a failed call so the next call reconnects instead of reusing a dead session", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const call = {
      tool: "mcp__demo__echo",
      args: {},
      route: {
        connectorId: "mcp",
        resourceId: "server-1",
        resourceRevision: SERVER.revision,
        toolName: "echo",
      },
    } as never;

    const tools = await connector.discoverTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    expect(state.initializations).toBe(1);

    state.failNext = true;
    const failed: unknown[] = [];
    for await (const event of connector.execute(call, context)) failed.push(event);
    expect(failed).toMatchObject([{ type: "error" }]);

    state.failNext = false;
    const events: unknown[] = [];
    for await (const event of connector.execute(call, context)) events.push(event);
    expect(events).toMatchObject([{ type: "result" }]);
    expect(state.initializations).toBe(2);

    await connector.close();
  });

  it("does not reuse one session across workspaces", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const contextFor = (spaceId: string, userId: string) =>
      ({ spaceId, userId, botId: "bot-1", signal: new AbortController().signal }) as never;

    await connector.discoverTools(contextFor("w1", "u1"));
    expect(state.initializations).toBe(1);

    await connector.discoverTools(contextFor("w1", "u2"));
    expect(state.initializations).toBe(2);

    await connector.discoverTools(contextFor("w2", "u1"));
    expect(state.initializations).toBe(3);

    await connector.discoverTools(contextFor("w1", "u1"));
    expect(state.initializations).toBe(3);

    await connector.close();
  });
});

describe("MCP connector private endpoints", () => {
  const privateAssignment = {
    ...ASSIGNMENT,
    server: { ...SERVER, endpoint: "http://10.0.0.8:3927/mcp" },
  };
  const lanDnsAssignment = {
    ...ASSIGNMENT,
    server: { ...SERVER, endpoint: "https://mcp.lan.test/mcp" },
  };

  it("does not connect a private IP for a non-owner when the instance escape is off", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const connector = new McpConnector(
      {
        botMcpServer: { findMany: vi.fn().mockResolvedValue([privateAssignment]) },
        deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
      } as never,
      {} as never,
      { network: { fetch, resolveHostname: async () => [{ address: "10.0.0.8", family: 4 }] } },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(tools).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    await connector.close();
  });

  it.each(["http://localhost:3100/api/auth/get-session", "https://127.0.0.1:3100/mcp"])(
    "does not connect loopback %s for a non-owner",
    async (endpoint) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const connector = new McpConnector(
        {
          botMcpServer: {
            findMany: vi
              .fn()
              .mockResolvedValue([{ ...ASSIGNMENT, server: { ...SERVER, endpoint } }]),
          },
          deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
        } as never,
        {} as never,
        { network: { fetch, resolveHostname: async () => [{ address: "127.0.0.1", family: 4 }] } },
      );
      const tools = await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never);
      expect(tools).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      await connector.close();
    },
  );

  it("connects a private IP when the current user is the deployment owner", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state, "http://10.0.0.8:3927/mcp"));
    const connector = new McpConnector(
      {
        botMcpServer: { findMany: vi.fn().mockResolvedValue([privateAssignment]) },
        deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
      } as never,
      {} as never,
      {
        network: {
          fetch: (input, init) => globalThis.fetch(input, init),
          resolveHostname: async () => [{ address: "10.0.0.8", family: 4 }],
        },
      },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    await connector.close();
  });

  it("connects a private-resolving DNS name when the current user is the deployment owner", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state, "https://mcp.lan.test/mcp"));
    const connector = new McpConnector(
      {
        botMcpServer: { findMany: vi.fn().mockResolvedValue([lanDnsAssignment]) },
        deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
      } as never,
      {} as never,
      {
        network: {
          fetch: (input, init) => globalThis.fetch(input, init),
          resolveHostname: async () => [{ address: "10.0.0.8", family: 4 }],
        },
      },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    await connector.close();
  });
});

describe("allowlistDrift", () => {
  it("names the allowed tools the server no longer offers", () => {
    const offered = [{ name: "echo" }, { name: "upper" }];
    expect(allowlistDrift(["echo", "vanished_tool"], offered)).toEqual({
      missing: ["vanished_tool"],
      offered: 2,
      stringAllowedCount: 2,
    });
    expect(allowlistDrift(["echo"], offered).missing).toEqual([]);
    // allowedTools is a Json column, so it can hold anything: it must not throw.
    expect(allowlistDrift(null, offered)).toEqual({
      missing: [],
      offered: 2,
      stringAllowedCount: 0,
    });
    // Non-string JSON values are ignored for both missing and the warning ratio.
    expect(allowlistDrift([42, "vanished_tool"], offered)).toEqual({
      missing: ["vanished_tool"],
      offered: 2,
      stringAllowedCount: 1,
    });
  });
});

describe("first-party product OIDC MCP connection", () => {
  const endpoint = "https://crm.example.test/mcp";
  const context = {
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    signal: new AbortController().signal,
  };
  it("limits the existing endpoint configuration to a credential-free HTTPS resource", () => {
    expect(firstPartyMcpUrl(undefined)).toBeUndefined();
    expect(firstPartyMcpUrl(` ${endpoint} `)).toBe(endpoint);
    for (const url of [
      "http://crm.example.test/mcp",
      `${endpoint}?x=1`,
      `${endpoint}#x`,
      `${endpoint}?`,
      `${endpoint}#`,
      "https://user:secret@crm.example.test/mcp",
    ])
      expect(() => firstPartyMcpUrl(url)).toThrow();
  });
  it.each(["other endpoint", "personal secret", "no assignment"])(
    "does not bridge %s or grant access",
    async (kind) => {
      const state = { failNext: false, initializations: 0 };
      const server = {
        ...SERVER,
        endpoint: kind === "other endpoint" ? `${endpoint}/other` : endpoint,
        secretId: kind === "personal secret" ? "personal-secret" : null,
      };
      vi.stubGlobal("fetch", mcpFetch(state, server.endpoint));
      const accessToken = vi.fn().mockRejectedValue(new Error("Must not access product token"));
      const connector = new McpConnector(
        {
          botMcpServer: {
            findMany: vi
              .fn()
              .mockResolvedValue(kind === "no assignment" ? [] : [{ ...ASSIGNMENT, server }]),
          },
          secret: { findFirst: vi.fn().mockResolvedValue(null) },
        } as never,
        {} as never,
        { network: TEST_NETWORK, firstParty: { endpoint, accessToken } },
      );
      try {
        await connector.discoverTools(context as never);
        expect(accessToken).not.toHaveBeenCalled();
      } finally {
        await connector.close();
      }
    },
  );
  it("lists the product's own server once for every account", async () => {
    const state = { failNext: false, initializations: 0, lists: 0 };
    const native = mcpFetch(state, endpoint);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "POST" && (await request.clone().text()).includes('"tools/list"'))
        state.lists += 1;
      return native(input, init);
    });
    const row = { ...ASSIGNMENT, server: { ...SERVER, endpoint } };
    const connector = new McpConnector(
      { botMcpServer: { findMany: vi.fn().mockResolvedValue([row]) } } as never,
      {} as never,
      { network: TEST_NETWORK, firstParty: { endpoint, accessToken: async () => "access" } },
    );
    try {
      expect(await connector.discoverTools(context as never)).toHaveLength(1);
      const other = { ...context, spaceId: "w2", userId: "u2" };
      expect(await connector.discoverTools(other as never)).toHaveLength(1);
      expect(state.lists).toBe(1);
    } finally {
      await connector.close();
    }
  });
  it("signs in once when many accounts list the product's own server at the same moment", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state, endpoint));
    const accessToken = vi.fn(async () => "access");
    const row = { ...ASSIGNMENT, server: { ...SERVER, endpoint } };
    const connector = new McpConnector(
      { botMcpServer: { findMany: vi.fn().mockResolvedValue([row]) } } as never,
      {} as never,
      { network: TEST_NETWORK, firstParty: { endpoint, accessToken } },
    );
    try {
      const lists = await Promise.all(
        ["u1", "u2", "u3"].map((userId) =>
          connector.discoverTools({ ...context, spaceId: `s-${userId}`, userId } as never),
        ),
      );
      expect(lists.map((list) => list.length)).toEqual([1, 1, 1]);
      expect(state.initializations).toBe(1);
    } finally {
      await connector.close();
    }
  });
  it("does not retain a completed run's cancellation signal and denies revoked identity before another dispatch", async () => {
    const state = { failNext: false, initializations: 0, calls: [] as string[] };
    vi.stubGlobal("fetch", mcpFetch(state, endpoint));
    let revoked = false;
    const accessToken = vi.fn(async (actor: AdapterContext) => {
      expect(actor.signal.aborted).toBe(false);
      if (revoked) throw new IsolationError("CRM identity disconnected");
      return "current-access";
    });
    const server = { ...SERVER, endpoint };
    const row = { ...ASSIGNMENT, server };
    const connector = new McpConnector(
      {
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([row]),
          findFirst: vi.fn().mockResolvedValue(row),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK, firstParty: { endpoint, accessToken } },
    );
    const firstRun = new AbortController();
    const call = {
      tool: "mcp__demo__echo",
      executionId: "first-party",
      args: {},
      route: {
        connectorId: "mcp",
        resourceId: server.id,
        resourceRevision: server.revision,
        toolName: "echo",
      },
    };
    try {
      expect(
        await connector.discoverTools({ ...context, signal: firstRun.signal } as never),
      ).toHaveLength(1);
      firstRun.abort();
      const before = [];
      for await (const event of connector.execute(call, context as never)) before.push(event);
      expect(before.at(-1)).toMatchObject({ type: "result" });
      expect(state.initializations).toBe(1);
      revoked = true;
      const after = [];
      for await (const event of connector.execute(call, context as never)) after.push(event);
      expect(after.at(-1)).toMatchObject({ type: "error" });
      expect(state.calls).toEqual(["echo"]);
    } finally {
      await connector.close();
    }
  });
  it("uses the current caller token on every native request and refreshes the precise rejected bearer once", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      headers: [] as Record<string, string>[],
      calls: [] as string[],
      callResult: { content: [{ type: "text", text: "first-access rotated-access" }] },
    };
    const native = mcpFetch(state, endpoint);
    let reject = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (reject && request.headers.get("authorization") === "Bearer first-access") {
          reject = false;
          return new Response(null, { status: 401 });
        }
        return native(input, init);
      }),
    );
    let token = "first-access";
    const accessToken = vi.fn(async (actor: AdapterContext, rejected?: string) => {
      expect(actor.userId).toBe(context.userId);
      expect(actor.spaceId).toBe(context.spaceId);
      if (rejected) {
        expect(rejected).toBe("first-access");
        token = "rotated-access";
      }
      return token;
    });
    const server = { ...SERVER, endpoint };
    const row = { ...ASSIGNMENT, server };
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([row]),
        findFirst: vi.fn().mockResolvedValue(row),
      },
    };
    const put = vi.fn();
    const providerFor = vi.fn();
    const connector = new McpConnector(
      prisma as never,
      { put } as never,
      { network: TEST_NETWORK, firstParty: { endpoint, accessToken } },
      { providerFor } as never,
    );
    try {
      expect(await connector.discoverTools(context as never)).toHaveLength(1);
      const before = accessToken.mock.calls.length;
      reject = true;
      const events = [];
      for await (const event of connector.execute(
        {
          tool: "mcp__demo__echo",
          executionId: "first-party",
          args: {},
          route: {
            connectorId: "mcp",
            resourceId: server.id,
            resourceRevision: server.revision,
            toolName: "echo",
          },
        },
        context as never,
      ))
        events.push(event);
      expect(events.at(-1)).toMatchObject({ type: "result" });
      expect(JSON.stringify(events)).not.toContain("first-access");
      expect(JSON.stringify(events)).not.toContain("rotated-access");
      expect(accessToken.mock.calls.length).toBeGreaterThan(before);
      expect(accessToken.mock.calls.filter(([, rejected]) => rejected !== undefined)).toHaveLength(
        1,
      );
      expect(
        state.headers.some((headers) => headers.authorization === "Bearer rotated-access"),
      ).toBe(true);
      expect(providerFor).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    } finally {
      await connector.close();
    }
  });
});

const UNLIMITED_PLAN = {
  planId: "team",
  planName: "Team",
  mailboxLimit: 100,
  contactedPeopleLimit: null,
  shortlistLimit: null,
  mailboxes: 0,
  contactedPeople: 0,
  shortlistedPeople: 0,
  purchasedMailboxes: 0,
  emailLookupLimit: null,
  emailLookups: 0,
};

describe("local native Instantly campaign and lead tools", () => {
  const CAMPAIGN = "123e4567-e89b-42d3-a456-4266141740c1";
  const route = (name: string) => ({
    connectorId: "mcp",
    resourceId: SERVER.id,
    resourceRevision: 1,
    toolName: `native_instantly_${name}`,
  });
  function fixture(
    deferSequenceObservation?: (work: () => Promise<void>) => void,
    enqueue?: () => Promise<void>,
  ) {
    const context = {
      userId: "u1",
      spaceId: "w1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
      reauthorize: undefined as (() => Promise<void>) | undefined,
      onRecruitingCampaignRead: undefined as AdapterContext["onRecruitingCampaignRead"],
    };
    const server = {
      ...SERVER,
      userId: "u1",
      spaceId: "w1",
      enabled: true,
      endpoint: "https://mcp.instantly.ai/mcp",
      secretId: "key-1",
    };
    const assignment = {
      ...ASSIGNMENT,
      server,
      allowAllTools: false,
      allowedTools: ["get_email", "list_emails"],
    };
    const state = {
      key: "fixture-private-api-key",
      accounts: ["team@example.test"],
      testResponses: [] as number[],
      setupPending: false,
      campaign: {
        id: CAMPAIGN,
        status: 0,
        stop_on_reply: true,
        email_list: ["sender@x.test"],
        sequences: [{ steps: [{ variants: [{ subject: "Hi", body: "Hello" }] }] }],
      } as Record<string, unknown>,
      leadPages: [] as unknown[],
      retainDeletedLead: false,
      existingLeads: [] as { id: string; email: string }[],
      /** The people the role's imported campaign holds. */
      importedLeads: [] as { id: string; email: string }[],
      /** The role campaign's own leads, as /leads/list returns them for it. */
      campaignLeads: [] as Record<string, unknown>[],
      campaigns: [] as Record<string, unknown>[],
      activeRoleId: null as string | null,
      deleted: false,
      rejectPatch: "",
      /** The campaign read after an edit fails, as a timed-out request does. */
      failReadAfterPatch: false,
      /** What the mail service's sending-status read says about the role campaign. */
      sendingStatus: null as
        | Record<string, unknown>
        | ((requests: { method: string; path: string }[]) => Record<string, unknown>)
        | null,
      lookups: [] as Record<string, unknown>[],
      /** The role's saved candidates, as a role-wide candidate read returns them. */
      candidates: [] as Record<string, unknown>[],
      /** Whether an added lead shows up in the role campaign's own lead list. */
      addToCampaign: false,
      /** What the recruiter wrote in the run's conversation. */
      typed: [] as string[],
      /** What the recruiter wrote in their other conversations in this account. */
      typedElsewhere: [] as string[],
      effects: new Map<string, Record<string, unknown>>(),
      requests: [] as { method: string; path: string; body?: unknown }[],
    };
    const roles = fakeRoleCampaigns();
    const senders = fakeSendingMailboxes();
    const prisma = {
      recruitingRoleCampaign: roles.delegate,
      recruitingSendingMailbox: senders.delegate,
      botMcpServer: { findFirst: vi.fn(async () => assignment) },
      sendingMailboxAssignment: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async (): Promise<{ displayName: string } | null> => null),
      },
      secret: { findFirst: vi.fn(async () => ({ id: "key-1", ciphertext: "encrypted" })) },
      mcpServer: {
        findFirst: vi.fn(async () => server),
        findMany: vi.fn(async () => [{ id: "enrich", revision: 1 }]),
      },
      message: {
        findMany: vi.fn(async ({ where }) =>
          (where.botId === null ? state.typedElsewhere : state.typed).map((text) => ({
            threadId: "thread-1",
            thread: { spaceId: "w1", userId: "u1" },
            blocks: [{ kind: "text", text }],
          })),
        ),
      },
      run: {
        findFirst: vi.fn(async ({ where }) =>
          where.id === "run-1"
            ? { threadId: "thread-1", thread: { activeRecruitingRoleId: state.activeRoleId } }
            : null,
        ),
      },
      recruitingRole: {
        findFirst: vi.fn(async ({ where }) =>
          where.id === "role-1" && where.spaceId === "w1" && where.userId === "u1"
            ? { id: "role-1", title: "Founding Engineer" }
            : null,
        ),
      },
      recruitingCandidate: {
        findMany: vi.fn(async ({ where }) =>
          !where.candidateKey
            ? state.candidates
            : (where.candidateKey.in as string[])
                .filter((key) => key !== "not-in-role")
                .map((candidateKey) => ({
                  candidateKey,
                  consideration: candidateKey === "held" ? { operation: "hold" } : null,
                })),
        ),
      },
      // Imported lists' addresses, on their saved rows.
      recruitingCandidateOccurrence: { findMany: vi.fn(async () => []) },
      // Saved contact lookups; the account's plan has no limits.
      $queryRaw: vi.fn(async (query?: unknown) =>
        String(JSON.stringify(query)).includes("rakazo_account_plan")
          ? [UNLIMITED_PLAN]
          : state.lookups,
      ),
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(prisma)),
      externalEffect: {
        upsert: vi.fn(async ({ where, create, update }) => {
          const existing = state.effects.get(where.idempotencyKey);
          const effect = existing ? { ...existing, ...update } : { id: `effect-${state.effects.size}`, ...create };
          state.effects.set(where.idempotencyKey, effect);
          return effect;
        }),
        findUnique: vi.fn(async ({ where }) => state.effects.get(where.idempotencyKey) ?? null),
        findMany: vi.fn(async ({ where }) =>
          [...state.effects.values()].filter((e) => !where.kind || e.kind === where.kind),
        ),
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }) => {
          const effect = { id: `effect-${state.effects.size}`, ...data };
          state.effects.set(data.idempotencyKey, effect);
          return effect;
        }),
        update: vi.fn(async ({ where, data }) => {
          const effect = [...state.effects.values()].find((e) => e.id === where.id)!;
          Object.assign(effect, data);
          return effect;
        }),
      },
    };
    const secrets = { load: vi.fn(async () => JSON.stringify({ secret: state.key })) };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(logicalHref(input, init), init);
        const url = new URL(request.url);
        expect(url.origin).toBe("https://api.instantly.ai");
        expect(request.headers.get("authorization")).toBe(`Bearer ${state.key}`);
        const text = await request.text();
        const body = text ? JSON.parse(text) : undefined;
        const path = `${url.pathname}${url.search}`;
        state.requests.push({ method: request.method, path, ...(body ? { body } : {}) });
        const account = url.pathname.match(/^\/api\/v2\/accounts\/(.+)$/);
        if (account) return mailboxResponse(account[1]!, state.accounts, state.setupPending);
        if (url.pathname === "/api/v2/dfy-email-account-orders/accounts")
          return Response.json({ items: [] });
        if (url.pathname === "/api/v2/accounts")
          return Response.json({ items: state.accounts.map((email) => ({ email })) });
        if (url.pathname === "/api/v2/campaigns" && request.method === "GET")
          return Response.json({ items: state.campaigns });
        if (url.pathname === `/api/v2/emails/${anchor.id}`) return Response.json(anchor);
        if (url.pathname === "/api/v2/emails/test") {
          const status = state.testResponses.shift() ?? 200;
          return status === 200 ? Response.json({ status: "success" })
            : Response.json({ message: "test provider refused" }, { status });
        }
        if (url.pathname === "/api/v2/campaigns") return Response.json({ id: CAMPAIGN, ...body });
        if (url.pathname === `/api/v2/campaigns/${CAMPAIGN}`) {
          if (state.deleted) return new Response("{}", { status: 404 });
          if (request.method === "PATCH" && state.rejectPatch)
            return Response.json({ message: state.rejectPatch }, { status: 400 });
          if (
            request.method === "GET" &&
            state.failReadAfterPatch &&
            state.requests.some((r) => r.method === "PATCH")
          )
            return Response.json({ message: "timed out" }, { status: 400 });
          if (request.method === "PATCH") Object.assign(state.campaign, body);
          return Response.json(state.campaign);
        }
        if (url.pathname === `/api/v2/campaigns/${CAMPAIGN}/sending-status`)
          return Response.json(
            (typeof state.sendingStatus === "function"
              ? state.sendingStatus(state.requests)
              : state.sendingStatus) ?? { diagnostics: null, summary: null },
          );
        if (url.pathname.startsWith(`/api/v2/campaigns/${CAMPAIGN}/`))
          return Response.json(state.campaign);
        const listed = state.campaigns.find((c) => url.pathname === `/api/v2/campaigns/${c.id}`);
        if (listed) return Response.json(listed);
        const lead = url.pathname.match(/^\/api\/v2\/leads\/([^/]+)$/);
        if (lead && request.method === "DELETE") {
          const index = state.campaignLeads.findIndex((entry) => entry.id === lead[1]);
          if (index < 0) return new Response("{}", { status: 404 });
          if (state.retainDeletedLead) return Response.json({});
          state.existingLeads = state.existingLeads.filter((entry) => entry.id !== lead[1]);
          return Response.json(state.campaignLeads.splice(index, 1)[0]);
        }
        if (lead && request.method === "PATCH") {
          const entry = state.campaignLeads.find((item) => item.id === lead[1]);
          if (!entry) return new Response("{}", { status: 404 });
          // Custom variables are kept in the lead's payload.
          entry.payload = {
            ...(entry.payload as object | undefined),
            ...body.custom_variables,
          };
          return Response.json(entry);
        }
        if (url.pathname === "/api/v2/leads/list" && state.leadPages.length) return Response.json(state.leadPages.shift());
        if (url.pathname === "/api/v2/leads/list" && body.campaign && !body.contacts)
          return Response.json({
            items:
              body.campaign === "with-leads"
                ? [{ id: "l" }]
                : body.campaign === CAMPAIGN
                  ? state.campaignLeads
                  : [],
          });
        if (url.pathname === "/api/v2/leads/list" && body.campaign === "imported")
          return Response.json({
            items: state.importedLeads.filter((lead) =>
              (body.contacts as string[]).some((email) => email.toLowerCase() === lead.email),
            ),
          });
        if (url.pathname === "/api/v2/leads/list")
          return Response.json({
            items: state.existingLeads.filter((lead) =>
              (body.contacts as string[] | undefined)?.some(
                (email) => email.toLowerCase() === lead.email,
              ),
            ),
          });
        if (url.pathname === "/api/v2/leads/add" && state.addToCampaign)
          state.campaignLeads.push(
            ...body.leads.map((lead: Record<string, unknown>) => ({
              ...lead,
              id: `lead-${lead.email}`,
            })),
          );
        if (url.pathname === "/api/v2/leads/add")
          return Response.json({
            status: "success",
            leads_uploaded: body.leads.length,
            created_leads: body.leads.map((lead: { email: string }, index: number) => ({
              index,
              id: `lead-${lead.email}`,
              email: lead.email,
            })),
          });
        if (url.pathname === "/api/v2/leads/update-interest-status")
          return Response.json({ message: "queued" }, { status: 202 });
        return new Response("unexpected", { status: 500 });
      }),
    );
    const connector = new McpConnector(prisma as never, secrets as never, {
      network: TEST_NETWORK,
      deferSequenceObservation,
      jobs: enqueue ? { enqueue } : undefined,
    });
    const run = async (name: string, args: Record<string, unknown>) => {
      const events = [];
      for await (const event of connector.execute(
        { tool: `instantly__demo__${name}`, route: route(name), args, executionId: name },
        context as never,
      ))
        events.push(event);
      return events;
    };
    const result = (events: unknown[]) =>
      (events[0] as { data: { structuredContent: { result: Record<string, unknown> } } }).data
        .structuredContent.result;
    return { state, run, result, prisma, context, roles, senders, connector };
  }

  it("marks a revoked mailbox order as refused before transport", async () => {
    const f = fixture();
    let failure: unknown;
    const write = vi.spyOn(instantlyWrites, "runInstantlyWrite").mockImplementationOnce(async (_, rest) => {
      f.context.reauthorize = async () => { throw new IsolationError(); };
      try {
        await rest("POST", "/dfy-email-account-orders", { simulation: false });
      } catch (error) {
        failure = error;
        throw error;
      }
    });
    try {
      await f.run("ensure_sender", { operation: "read" });
      expect(f.state.requests).toHaveLength(0);
      expect(failure).toBeInstanceOf(RefusedBeforeSending);
    } finally {
      write.mockRestore();
    }
  });

  it("arms one wait for a pending reply sender only on the authorized preflight", async () => {
    const enqueue = vi.fn(async () => undefined);
    const f = fixture(undefined, enqueue);
    f.senders.seed({ email: anchor.eaccount, spaceId: "w1", userId: "u1", mcpServerId: SERVER.id });
    const owner = { spaceId: "w1", userId: "u1" };
    Object.assign(f.prisma, {
      thread: { findFirst: async () => ({ id: "thread-1", ...owner, botId: "bot-1" }) },
      bot: { findFirst: async () => owner },
    });
    f.state.setupPending = true;
    await f.run("get_email", { id: anchor.id });
    expect(enqueue).not.toHaveBeenCalled();
    const result = await f.run("get_email", { id: anchor.id, check_sender: true });
    expect(result[0]).not.toHaveProperty("message");
    expect(f.result(result).replySenderCheck).toEqual({ ready: false, error: "sender_not_ready" });
    expect(enqueue.mock.calls).toMatchObject([[{
      name: "sending_mailbox.wait", payload: { email: anchor.eaccount, runId: "run-1", threadId: "thread-1" },
    }]]);
  });

  it("queues pending and provisioning sender rows from an authorized read at their request origin", async () => {
    const enqueue = vi.fn(async () => undefined);
    const f = fixture(undefined, enqueue);
    const mailbox = "provisioning@example.test";
    const pending = "pending@example.test";
    f.senders.seed({ email: mailbox, spaceId: "w1", userId: "u1", mcpServerId: SERVER.id });
    f.state.effects.set("setup", {
      kind: "instantly_sender_account",
      status: "executing",
      result: { email: pending, domain: "example.test", displayName: "Team", emailProvider: 1 },
    });
    f.prisma.run.findFirst.mockResolvedValue({
      threadId: "thread-1",
      sourceMessage: { id: "request", threadId: "thread-1", clientNonce: null },
    } as never);
    Object.assign(f.prisma, {
      deploymentSettings: { findUnique: async () => null },
      childJob: {
        findFirst: async () => ({ parentThreadId: "parent", parentBotId: "lead" }),
      },
    });
    const events = await f.run("ensure_sender", { operation: "read" });
    expect(events).toMatchObject([{ type: "result" }]);
    expect(f.result(events)).toMatchObject({
      senders: [{ email: mailbox, usable: false }],
      pending: [{ email: pending, state: "setup_pending" }],
    });
    expect(enqueue.mock.calls).toMatchObject(
      [mailbox, pending].map((email) => [
        {
          name: "sending_mailbox.wait",
          replaceKey: `sending_mailbox.wait:parent:run-1:${email}`,
          payload: { originThreadId: "parent", originBotId: "lead", email, runId: "run-1" },
        },
      ]),
    );
    expect(f.state.requests.every(({ method }) => method === "GET")).toBe(true);
  });

  it("defers native agent readback propagation with the verified read time and scoped run", async () => {
    const writes = vi
      .spyOn(outreachDb, "rememberRecruitingSequenceObservation")
      .mockResolvedValue(1);
    const jobs: (() => Promise<void>)[] = [];
    const f = fixture((work) => jobs.push(work));
    f.state.campaign.name = "Renamed by agent";
    f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-1`, {
      campaignId: CAMPAIGN,
      campaignName: "Old name",
    });
    try {
      const events = await f.run("get_role_draft", {
        role_id: "role-1",
        campaign_id: CAMPAIGN,
      });
      expect(events).toMatchObject([{ type: "result" }]);
      const result = f.result(events);
      expect(result.observedAt).toEqual(expect.any(String));
      expect(writes).not.toHaveBeenCalled();
      expect(jobs).toHaveLength(1);
      f.context.onRecruitingCampaignRead = vi.fn();
      await f.run("get_role_draft", { role_id: "role-1", campaign_id: CAMPAIGN });
      expect(f.context.onRecruitingCampaignRead).toHaveBeenCalledOnce();
      expect(jobs).toHaveLength(1);
      await jobs[0]!();
      expect(writes).toHaveBeenCalledWith(
        f.prisma,
        { userId: "u1", spaceId: "w1" },
        expect.objectContaining({
          roleId: "role-1",
          threadId: "thread-1",
          serverId: SERVER.id,
          sourceRevision: 1,
          observedAt: result.observedAt,
          campaign: expect.objectContaining({ name: "Renamed by agent" }),
        }),
      );
    } finally {
      writes.mockRestore();
    }
  });

  it.each(["assignment", "credential"])(
    "refuses a native draft write when %s changes during its mailbox read",
    async (change) => {
      const f = fixture();
      const fetch = globalThis.fetch;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const response = await fetch(input, init);
          if (new URL(logicalHref(input, init)).pathname.includes("/accounts/")) {
            if (change === "assignment")
              f.prisma.botMcpServer.findFirst.mockResolvedValue(null as never);
            else f.state.key = "rotated-private-key";
          }
          return response;
        }),
      );
      const events = await f.run("create_campaign", {
        name: "Draft",
        eaccount: "team@example.test",
      });
      expect(events).toMatchObject([{ type: "error" }]);
      expect(f.state.requests).toEqual([
        { method: "GET", path: "/api/v2/accounts/team%40example.test" },
      ]);
      expect(JSON.stringify(events)).not.toMatch(/private-key|fixture-private-api-key/);
    },
  );

  // Audit 11-29 D2: only a TypeError counted as uncertain, and the safe fetch rewraps it, so a
  // write that timed out, was stopped or got a 5xx after it left was reported as failed.
  it.each([
    [
      "timed out",
      () => Promise.reject(new DOMException("timeout", "TimeoutError")),
      true,
      undefined,
    ],
    ["answered 503", () => Promise.resolve(new Response("busy", { status: 503 })), true, 503],
    [
      "answered 400",
      () => Promise.resolve(Response.json({ message: "bad" }, { status: 400 })),
      false,
      400,
    ],
  ] as const)(
    "a write that %s after it left is judged by its answer",
    async (_, answer, unknown, status) => {
      const f = fixture();
      const fetch = globalThis.fetch;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
          new URL(logicalHref(input, init)).pathname === "/api/v2/campaigns"
            ? answer()
            : fetch(input, init),
        ),
      );
      const events = await f.run("create_campaign", {
        name: "Draft",
        eaccount: "team@example.test",
      });
      expect(events).toEqual([
        {
          type: "error",
          message: expect.any(String),
          ...(unknown ? { outcome: "uncertain" } : {}),
          ...(status ? { status } : {}),
        },
      ]);
    },
  );

  it("keeps a failed lead listing a read even though the provider uses POST", async () => {
    const f = fixture();
    const fetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (
          init?.method === "POST" &&
          new URL(logicalHref(input, init)).pathname === "/api/v2/leads/list"
        )
          throw new DOMException("lost read response", "TimeoutError");
        return fetch(input, init);
      }),
    );
    const events = await f.run("list_leads", { campaign_id: CAMPAIGN });
    expect(events).toEqual([{ type: "error", message: expect.any(String) }]);
  });

  it("a write that never started has a known outcome", async () => {
    const f = fixture();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const events = await f.run("create_campaign", { name: "Draft", eaccount: "team@example.test" });
    expect(events).toEqual([{ type: "error", message: expect.any(String) }]);
  });

  it.each(["create_campaign"])(
    "rechecks trusted role authorization after provider reads before %s writes",
    async (name) => {
      const f = fixture();
      f.context.reauthorize = vi.fn(async () => {
        throw new IsolationError("Role authorization changed");
      });
      f.state.campaign = {
        ...f.state.campaign,
        email_list: ["team@example.test"],
        sequences: [],
        campaign_schedule: {
          schedules: [
            {
              name: "Weekdays",
              timezone: "America/Chicago",
              timing: { from: "09:00", to: "17:00" },
              days: {
                "0": false,
                "1": true,
                "2": true,
                "3": true,
                "4": true,
                "5": true,
                "6": false,
              },
            },
          ],
        },
      };
      const events = await f.run(name, { name: "Draft", eaccount: "team@example.test" });
      expect(events).toMatchObject([{ type: "error" }]);
      expect(f.context.reauthorize).toHaveBeenCalledOnce();
      expect(f.state.requests.length).toBeGreaterThan(0);
      expect(f.state.requests.every((request) => request.method === "GET")).toBe(true);
    },
  );

  it("creates a draft stop-on-reply campaign from an own mailbox", async () => {
    const f = fixture();
    const events = await f.run("create_campaign", {
      name: "Internal test",
      eaccount: "team@example.test",
      steps: [{ subject: "Hi", body: "Hello<br/>there" }],
    });
    expect(events[0]).toMatchObject({ type: "result" });
    expect(f.state.requests).toEqual([
      { method: "GET", path: "/api/v2/accounts/team%40example.test" },
      {
        method: "POST",
        path: "/api/v2/campaigns",
        body: {
          name: "Internal test",
          campaign_schedule: {
            schedules: [
              {
                // A confirmed send goes out at once unless the recruiter asks for hours.
                name: "Custom",
                timing: { from: "08:00", to: "20:00" },
                days: {
                  "0": false,
                  "1": true,
                  "2": true,
                  "3": true,
                  "4": true,
                  "5": true,
                  "6": false,
                },
                timezone: "America/Chicago",
              },
            ],
          },
          sequences: [
            {
              steps: [
                {
                  type: "email",
                  delay: 0,
                  delay_unit: "days",
                  variants: [{ subject: "Hi", body: "<p>Hello<br />there</p>" }],
                },
              ],
            },
          ],
          email_list: ["team@example.test"],
          stop_on_reply: true,
          stop_on_auto_reply: false,
        },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(f.state.key);
  });

  it("get_campaign tells the sending mailbox apart from the recipients", async () => {
    const f = fixture();
    const events = await f.run("get_campaign", { campaign_id: CAMPAIGN });
    expect(events[0]).toMatchObject({
      type: "result",
      data: {
        structuredContent: {
          result: {
            id: CAMPAIGN,
            status: 0,
            stop_on_reply: true,
            recipients: [],
          },
        },
      },
    });
    expect(f.state.requests).toEqual([
      { method: "GET", path: `/api/v2/campaigns/${CAMPAIGN}` },
      { method: "POST", path: "/api/v2/leads/list", body: { campaign: CAMPAIGN, limit: 100 } },
    ]);
  });

  it("get_campaign shows each person's own first email, never the bare variables", async () => {
    // An agent read "{{rk_body}}" as a blank email and paused a send the recruiter had confirmed.
    const f = fixture();
    f.state.campaign = {
      ...f.state.campaign,
      status: 1,
      sequences: [
        { steps: [{ variants: [{ subject: "{{rk_subject}}", body: "<p>{{rk_body}}</p>" }] }] },
      ],
    };
    f.state.campaignLeads = [
      {
        id: "lead-ada",
        email: "ada@x.test",
        payload: { rk_subject: "Data role", rk_body: "Hi Ada,<br /><br />A role in Seattle." },
      },
    ];
    const events = await f.run("get_campaign", { campaign_id: CAMPAIGN });
    const result = (
      events[0] as { data: { structuredContent: { result: Record<string, unknown> } } }
    ).data.structuredContent.result;
    expect(result.firstEmails).toEqual({
      "ada@x.test": { subject: "Data role", opening: "Hi Ada,\n\nA role in Seattle." },
    });
    expect(JSON.stringify(result.sequences)).not.toContain("{{rk_body}}");
  });

  it("refuses a foreign sending mailbox without creating anything", async () => {
    const f = fixture();
    const events = await f.run("create_campaign", {
      name: "x",
      eaccount: "someone@else.test",
    });
    expect(events[0]).toMatchObject({ type: "error" });
    expect((events[0] as { message: string }).message).toMatch(/not one of your connected/);
    expect(f.state.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("sends exact REST calls for leads, interest, pause and activate", async () => {
    const f = fixture();
    await f.run("add_leads", {
      campaign_id: CAMPAIGN,
      leads: [{ email: "admin1@wekruit.com", first_name: "Adam" }],
    });
    await f.run("list_leads", { campaign_id: CAMPAIGN, email: "admin1@wekruit.com" });
    await f.run("update_lead_interest", { lead_email: "admin1@wekruit.com", interest_value: 1 });
    await f.run("pause_campaign", { campaign_id: CAMPAIGN });
    await f.run("activate_campaign", { campaign_id: CAMPAIGN });
    expect(f.state.requests).toEqual([
      { method: "GET", path: `/api/v2/campaigns/${CAMPAIGN}` },
      {
        method: "POST",
        path: "/api/v2/leads/add",
        body: {
          campaign_id: CAMPAIGN,
          leads: [{ email: "admin1@wekruit.com", first_name: "Adam" }],
          skip_if_in_workspace: false,
        },
      },
      {
        method: "POST",
        path: "/api/v2/leads/list",
        body: { campaign: CAMPAIGN, contacts: ["admin1@wekruit.com"], limit: 50 },
      },
      {
        method: "POST",
        path: "/api/v2/leads/update-interest-status",
        body: { lead_email: "admin1@wekruit.com", interest_value: 1 },
      },
      { method: "POST", path: `/api/v2/campaigns/${CAMPAIGN}/pause` },
      { method: "GET", path: `/api/v2/campaigns/${CAMPAIGN}` },
      {
        method: "POST",
        path: "/api/v2/leads/list",
        body: { campaign: CAMPAIGN, limit: 100 },
      },
      // How much of today's sending the campaign's mailbox has left.
      { method: "GET", path: "/api/v2/accounts/sender%40x.test" },
      { method: "GET", path: expect.stringMatching(/^\/api\/v2\/accounts\/analytics\/daily\?/) },
      // A send to a few people goes out a minute apart, not ten.
      {
        method: "PATCH",
        path: `/api/v2/campaigns/${CAMPAIGN}`,
        body: { email_gap: 1, random_wait_max: 1 },
      },
      { method: "GET", path: `/api/v2/campaigns/${CAMPAIGN}` },
      { method: "POST", path: `/api/v2/campaigns/${CAMPAIGN}/activate` },
      // Check the post-activation lead receipts from this campaign.
      { method: "POST", path: "/api/v2/leads/list", body: { campaign: CAMPAIGN, limit: 100 } },
    ]);
  });

  it("never activates a campaign with no sending mailbox", async () => {
    // Staging 11-20: three confirmed sends were held for hours as "no sending accounts
    // available" (0 of 0 mailboxes) while the reply said they were on their way.
    const f = fixture();
    f.state.campaign.email_list = [];
    const events = await f.run("activate_campaign", { campaign_id: CAMPAIGN });
    expect((events[0] as { message: string }).message).toMatch(/no sending mailbox/);
    expect(f.state.requests.some((r) => r.path.endsWith("/activate"))).toBe(false);
  });

  it("refuses to enroll leads into an active campaign", async () => {
    const f = fixture();
    f.state.campaign.status = 1;
    const events = await f.run("add_leads", {
      campaign_id: CAMPAIGN,
      leads: [{ email: "admin1@wekruit.com" }],
    });
    expect(events[0]).toMatchObject({ type: "error" });
    expect(f.state.requests.some((r) => r.path === "/api/v2/leads/add")).toBe(false);
  });

  it("gates activation behind an explicit one-time approval; lead/campaign writes are not read-only", async () => {
    expect(
      toolRequiresExplicitApproval("instantly__demo__activate_campaign", {
        connectorId: "mcp",
        toolName: "native_instantly_activate_campaign",
      }),
    ).toBe(true);
    for (const name of ["create_campaign", "add_leads", "ensure_role_campaign", "pause_campaign"])
      expect(toolRequiresApproval(`instantly__demo__${name}`, true, false)).toBe(true);
  });

  it("ensure_role_campaign is idempotent and keeps stop_on_reply on", async () => {
    const f = fixture();
    const first = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(first).toMatchObject({
      created: true,
      campaignId: CAMPAIGN,
      eaccount: "team@example.test",
      campaignName: "Founding Engineer",
    });
    const create = f.state.requests.find((r) => r.method === "POST")!;
    expect(create).toMatchObject({
      path: "/api/v2/campaigns",
      body: { name: "Founding Engineer", stop_on_reply: true, email_list: ["team@example.test"] },
    });
    expect(JSON.stringify(create.body)).not.toContain("[role");
    const binding = [...f.roles.rows.values()][0]!;
    Object.assign(binding.state, {
      __rakazoSequenceObservation: { internal: "derived-cache-only" },
    });
    f.state.requests.length = 0;
    const second = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(second).toMatchObject({
      created: false,
      campaignId: CAMPAIGN,
      stopOnReplyPatched: false,
    });
    expect(second).not.toHaveProperty("__rakazoSequenceObservation");
    // An empty mapped campaign with no same-title alternative stays mapped; nothing is created.
    expect(f.state.requests.filter((r) => r.method !== "GET")).toEqual([
      { method: "POST", path: "/api/v2/leads/list", body: { campaign: CAMPAIGN, limit: 1 } },
    ]);
    expect(f.roles.rows.size).toBe(1);
    f.state.campaign.stop_on_reply = false;
    f.state.requests.length = 0;
    const third = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(third).toMatchObject({ created: false, stopOnReplyPatched: true });
    expect(f.state.requests.find((r) => r.method === "PATCH")).toEqual({
      method: "PATCH",
      path: `/api/v2/campaigns/${CAMPAIGN}`,
      body: { stop_on_reply: true },
    });
    expect(await f.run("ensure_role_campaign", { role_id: "other-role" })).toMatchObject([
      { type: "error" },
    ]);
  });

  it("ensure_role_campaign send_hours on a live campaign saves the hours and keeps it sending", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.campaign.status = 1;
    f.state.requests.length = 0;
    const result = f.result(
      await f.run("ensure_role_campaign", { role_id: "role-1", send_hours: "any_time" }),
    );
    expect(result).toMatchObject({ sendHours: "any_time", resumed: expect.any(String) });
    expect(result).not.toHaveProperty("paused");
    const writes = f.state.requests.filter((r) => r.method !== "GET" && !r.path.endsWith("/list"));
    expect(writes[0]).toEqual({ method: "POST", path: `/api/v2/campaigns/${CAMPAIGN}/pause` });
    expect(writes[1]).toMatchObject({
      method: "PATCH",
      body: {
        campaign_schedule: {
          schedules: [
            {
              timing: { from: "00:00", to: "23:59" },
              days: { "0": true, "6": true },
              timezone: "America/Chicago",
            },
          ],
        },
      },
    });
    // Left paused, it would hold back everyone already approved (the 11-13 queued send).
    expect(writes[2]).toEqual({ method: "POST", path: `/api/v2/campaigns/${CAMPAIGN}/activate` });
    expect(writes).toHaveLength(3);
  });

  it("create_campaign in a role conversation binds the role, so ensure_role_campaign reuses it", async () => {
    const f = fixture();
    f.state.activeRoleId = "role-1";
    await f.run("create_campaign", {
      name: "Dyna Data Infra — internal test",
      eaccount: "team@example.test",
    });
    f.state.requests.length = 0;
    const ensured = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(ensured).toMatchObject({ created: false, campaignId: CAMPAIGN });
    expect(f.state.requests.filter((r) => r.path === "/api/v2/campaigns")).toEqual([]);
    expect(f.roles.delegate.upsert).toHaveBeenCalledTimes(1);
    // A second create never steals an existing mapping.
    await f.run("create_campaign", { name: "Another", eaccount: "team@example.test" });
    expect(f.roles.delegate.upsert).toHaveBeenCalledTimes(1);
  });

  it("ensure_role_campaign adopts an unbound same-title draft (leads first) before creating", async () => {
    const f = fixture();
    f.state.campaigns = [
      { id: "active", name: "Founding Engineer", status: 1, timestamp_created: "2026-10-23" },
      { id: "empty", name: "founding engineer", status: 0, timestamp_created: "2026-10-22" },
      {
        id: "with-leads",
        name: "Founding Engineer",
        status: 2,
        timestamp_created: "2026-10-01",
        stop_on_reply: true,
      },
      { id: "prefix", name: "Founding Engineer v2", status: 0, timestamp_created: "2026-10-23" },
    ];
    const ensured = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(ensured).toMatchObject({ adopted: true, created: false, campaignId: "with-leads" });
    expect(
      f.state.requests.some((r) => r.method === "POST" && r.path === "/api/v2/campaigns"),
    ).toBe(false);
    expect(f.roles.delegate.upsert).toHaveBeenCalledTimes(1);
  });

  it("never adopts a same-title campaign another role is bound to", async () => {
    const f = fixture();
    f.state.campaigns = [
      {
        id: "with-leads",
        name: "Founding Engineer",
        status: 2,
        timestamp_created: "2026-10-01",
        stop_on_reply: true,
      },
    ];
    // The original role already owns it; this role (a test copy with the same title) does not.
    f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-original`, {
      campaignId: "with-leads",
    });
    const ensured = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(ensured).toMatchObject({ created: true });
    expect(ensured.campaignId).not.toBe("with-leads");
  });

  it("never adopts a same-title campaign another account's role is bound to, though its binding is hidden", async () => {
    const f = fixture();
    f.state.campaigns = [
      {
        id: "with-leads",
        name: "Founding Engineer",
        status: 2,
        timestamp_created: "2026-10-01",
        stop_on_reply: true,
      },
    ];
    // Row-level security hides the other account's binding; only the definer function knows.
    const lookups = await f.prisma.$queryRaw();
    f.prisma.$queryRaw.mockImplementation(async (query?: unknown) =>
      JSON.stringify(query).includes("rakazo_campaigns_bound_elsewhere")
        ? [{ id: "with-leads" }]
        : lookups,
    );
    const ensured = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(ensured).toMatchObject({ created: true });
    expect(ensured.campaignId).not.toBe("with-leads");
  });

  it("gives a role with an imported campaign its own campaign, and leaves the imported campaign's people to it", async () => {
    const f = fixture();
    f.state.campaigns = [
      { id: "imported", name: "Founding Engineer", status: 2, timestamp_created: "2026-10-01" },
    ];
    f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-1:history`, {
      campaignId: "imported",
      eaccount: "team@example.test",
      leads: {},
      created: false,
      importedHistory: true,
    });
    f.state.importedLeads = [{ id: "lead-old", email: "old@x.test" }];
    const out = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        candidates: [
          { candidate_key: "new", email: "new@x.test" },
          { candidate_key: "old", email: "Old@x.test" },
        ],
      }),
    );
    expect(out).toMatchObject({
      campaignId: CAMPAIGN,
      added: ["new"],
      inImportedCampaign: ["old"],
    });
    expect(f.state.requests.find((r) => r.path === "/api/v2/leads/add")?.body).toMatchObject({
      campaign_id: CAMPAIGN,
      leads: [{ email: "new@x.test" }],
    });
    expect(f.state.requests.some((r) => r.method === "PATCH" && r.path.includes("imported"))).toBe(
      false,
    );
  });

  it("repairs an empty mapped campaign to the same-title campaign that has the leads", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.campaigns = [
      {
        id: CAMPAIGN,
        name: "Founding Engineer [role role-1]",
        status: 0,
        timestamp_created: "2026-10-23",
      },
      {
        id: "with-leads",
        name: "Founding Engineer",
        status: 0,
        timestamp_created: "2026-10-01",
        stop_on_reply: true,
      },
    ];
    f.state.requests.length = 0;
    const repaired = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(repaired).toMatchObject({ created: false, adopted: true, campaignId: "with-leads" });
    expect(f.roles.delegate.upsert).toHaveBeenCalledTimes(1);
    expect(f.roles.delegate.update).toHaveBeenCalledTimes(1);
    expect(f.state.requests.some((r) => r.path.endsWith("/activate"))).toBe(false);
    expect(
      f.state.requests.some((r) => r.method === "POST" && r.path === "/api/v2/campaigns"),
    ).toBe(false);
    const again = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(again).toMatchObject({ created: false, campaignId: "with-leads" });
  });

  it("re-adopts when the mapped campaign was deleted (404)", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.deleted = true;
    f.state.campaigns = [
      {
        id: "empty",
        name: "Founding Engineer",
        status: 0,
        timestamp_created: "2026-10-22",
        stop_on_reply: true,
      },
    ];
    const readopted = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(readopted).toMatchObject({ adopted: true, campaignId: "empty" });
    expect(f.roles.delegate.update).toHaveBeenCalledTimes(1);
  });

  it("add_shortlist_leads ensures the role campaign itself when the role has none", async () => {
    const f = fixture();
    const out = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        candidates: [{ candidate_key: "a", email: "a@x.test" }],
      }),
    );
    expect(out).toMatchObject({ campaignId: CAMPAIGN, added: ["a"] });
    expect(f.state.requests.map((r) => `${r.method} ${r.path}`)).toContain(
      "POST /api/v2/campaigns",
    );
    expect(f.roles.rows.size).toBe(1);
  });

  it("resolves the role from the conversation when role_id is omitted", async () => {
    const f = fixture();
    expect((await f.run("ensure_role_campaign", {}))[0]).toMatchObject({
      type: "error",
      message: expect.stringMatching(/no linked recruiting role/),
    });
    f.state.activeRoleId = "role-1";
    const ensured = f.result(await f.run("ensure_role_campaign", {}));
    expect(ensured).toMatchObject({ created: true, campaignId: CAMPAIGN });
    expect(f.roles.rows.has(`instantly-role-campaign:${SERVER.id}:role-1`)).toBe(true);
    const added = f.result(
      await f.run("add_shortlist_leads", {
        candidates: [{ candidate_key: "a", email: "a@x.test" }],
      }),
    );
    expect(added).toMatchObject({ added: ["a"] });
  });

  it("never activates a campaign that has no email", async () => {
    const f = fixture();
    delete f.state.campaign.sequences;
    const events = await f.run("activate_campaign", { campaign_id: CAMPAIGN });
    expect(events[0]).toMatchObject({
      type: "error",
      message: expect.stringMatching(/no email saved yet/),
    });
    expect(f.state.requests.map((r) => r.path)).not.toContain(
      `/api/v2/campaigns/${CAMPAIGN}/activate`,
    );
  });

  it("sends a plain body as HTML with & replaced and line breaks kept", async () => {
    const f = fixture();
    delete f.state.campaign.sequences;
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.campaign.sequences = undefined;
    await f
      .run("ensure_role_campaign", {
        role_id: "role-1",
        steps: [{ subject: "Hi", body: "Hi Ada,\n\nQ&A <30 min>\nThanks", delay_days: 0 }],
      })
      .catch(() => undefined);
    const patch = f.state.requests.findLast((r) => r.method === "PATCH");
    expect(JSON.stringify(patch?.body)).toContain(
      "<p>Hi Ada,</p><p>Q＆A ＜30 min＞<br />Thanks</p>",
    );
  });

  it("sends an HTML body as paragraphs so no text sits outside one", async () => {
    const f = fixture();
    delete f.state.campaign.sequences;
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.campaign.sequences = undefined;
    await f
      .run("ensure_role_campaign", {
        role_id: "role-1",
        steps: [
          {
            subject: "Hi",
            body: "Hi {{firstName}},<br/><br/>The work:<ul><li>Run streams</li><li>Q&amp;A</li></ul>Best",
            delay_days: 0,
          },
        ],
      })
      .catch(() => undefined);
    const patch = f.state.requests.findLast((r) => r.method === "PATCH");
    expect(JSON.stringify(patch?.body)).toContain(
      "<p>Hi {{firstName}},</p><p>The work:</p><p>• Run streams<br />• Q＆A</p><p>Best</p>",
    );
  });

  it("passes the provider's reason for a rejected save to the agent", async () => {
    const f = fixture();
    delete f.state.campaign.sequences;
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.rejectPatch = "body/sequences/0/steps/0/variants/0/subject is too long";
    const events = await f.run("ensure_role_campaign", {
      role_id: "role-1",
      steps: [{ subject: "Hi", body: "Hello", delay_days: 0 }],
    });
    expect(events[0]).toMatchObject({
      type: "error",
      message:
        'The email service\'s native_instantly_ensure_role_campaign failed. HTTP 400: {"message":"body/sequences/0/steps/0/variants/0/subject is too long"}',
    });
  });

  it("reports a body the provider saved blank and rewrites it on the next save", async () => {
    const f = fixture();
    const blank = [{ steps: [{ variants: [{ subject: "Hi", body: "<br /><br />" }] }] }];
    f.state.campaign.sequences = blank;
    const steps = [{ subject: "Hi", body: "Q&A", delay_days: 0 }];
    const first = await f.run("ensure_role_campaign", {
      role_id: "role-1",
      steps,
      timezone: "America/Chicago",
    });
    expect(first[0]).toMatchObject({ type: "error", message: expect.stringMatching(/blank body/) });
    const retry = f.result(
      await f.run("ensure_role_campaign", {
        role_id: "role-1",
        steps: [{ subject: "Hi", body: "Q and A", delay_days: 0 }],
      }),
    );
    expect(retry).toMatchObject({ created: false, stepsSaved: true, hasEmail: true });
    expect(
      f.state.requests.filter((r) => r.method === "POST" && r.path === "/api/v2/campaigns"),
    ).toHaveLength(1);
  });

  it("asks for a timezone before creating an exact schedule on a new role", async () => {
    const f = fixture();
    const events = await f.run("ensure_role_campaign", {
      role_id: "role-1",
      send_hours: {
        timing: { from: "09:00", to: "20:00" },
        days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
      },
    });
    expect(events[0]).toMatchObject({ type: "error", message: expect.stringMatching(/timezone/i) });
    expect(
      f.state.requests.some((r) => r.method === "POST" && r.path === "/api/v2/campaigns"),
    ).toBe(false);
  });

  it("schedules Pacific weekday hours in Mountain time one hour later", async () => {
    const f = fixture();
    delete f.state.campaign.sequences;
    await f.run("ensure_role_campaign", {
      role_id: "role-1",
      timezone: "America/Los_Angeles",
      send_hours: "weekdays_9_to_5",
    });
    const created = f.state.requests.find(
      (r) => r.method === "POST" && r.path === "/api/v2/campaigns",
    );
    expect(JSON.stringify(created?.body)).toContain(
      '"timing":{"from":"10:00","to":"18:00"},"days":',
    );
    expect(JSON.stringify(created?.body)).toContain('"timezone":"America/Boise"');
  });

  it("saves new steps onto the role's existing draft and maps the zone the provider lists", async () => {
    const f = fixture();
    delete f.state.campaign.sequences;
    const first = f.result(
      await f.run("ensure_role_campaign", { role_id: "role-1", timezone: "America/New_York" }),
    );
    expect(first).toMatchObject({ created: true });
    const created = f.state.requests.find(
      (r) => r.method === "POST" && r.path === "/api/v2/campaigns",
    );
    expect(JSON.stringify(created?.body)).toContain('"timezone":"America/Detroit"');
    const steps = [{ subject: "Hi", body: "Hello", delay_days: 0 }];
    const second = f.result(await f.run("ensure_role_campaign", { role_id: "role-1", steps }));
    expect(second).toMatchObject({ created: false, stepsSaved: true, hasEmail: true });
    expect(f.state.requests.findLast((r) => r.method === "PATCH")).toMatchObject({
      method: "PATCH",
      path: `/api/v2/campaigns/${CAMPAIGN}`,
      body: {
        sequences: [
          { steps: [{ type: "email", variants: [{ subject: "Hi", body: "<p>Hello</p>" }] }] },
        ],
      },
    });
    // Saved copy on a draft this product created is replaced when steps are saved again.
    f.state.campaign.sequences = [{ steps: [{ variants: [{ subject: "Hi", body: "Hello" }] }] }];
    const again = f.result(
      await f.run("ensure_role_campaign", {
        role_id: "role-1",
        steps: [{ subject: "New", body: "Other", delay_days: 0 }],
      }),
    );
    expect(again).toMatchObject({ stepsSaved: true, hasEmail: true });
    expect(JSON.stringify(f.state.requests.findLast((r) => r.method === "PATCH")?.body)).toContain(
      "<p>Other</p>",
    );
    // A paused campaign may already have sent, so its copy stays.
    f.state.campaign.status = 2;
    const writes = f.state.requests.length;
    const paused = f.result(
      await f.run("ensure_role_campaign", {
        role_id: "role-1",
        steps: [{ subject: "Third", body: "Third", delay_days: 0 }],
      }),
    );
    expect(paused).toMatchObject({ stepsSaved: false, hasEmail: true });
    expect(f.state.requests.slice(writes).some((r) => r.method === "PATCH")).toBe(false);
  });

  it("never writes copy onto an adopted campaign", async () => {
    const f = fixture();
    delete f.state.campaign.sequences;
    f.state.campaigns = [
      { id: "adopted", name: "Founding Engineer", status: 0, timestamp_created: "2026-01-01" },
    ];
    const adopted = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(adopted).toMatchObject({ adopted: true, created: false });
    const steps = [{ subject: "Hi", body: "Hello", delay_days: 0 }];
    const second = f.result(await f.run("ensure_role_campaign", { role_id: "role-1", steps }));
    expect(second).toMatchObject({ stepsSaved: false });
    expect(
      f.state.requests.some(
        (r) => r.method === "PATCH" && JSON.stringify(r.body).includes("sequences"),
      ),
    ).toBe(false);
  });

  it("activate_campaign without campaign_id ensures and activates the role's own campaign", async () => {
    const f = fixture();
    f.state.activeRoleId = "role-1";
    const events = await f.run("activate_campaign", {});
    expect(events[0]).toMatchObject({ type: "result" });
    const paths = f.state.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain("POST /api/v2/campaigns");
    expect(paths.at(-2)).toBe(`POST /api/v2/campaigns/${CAMPAIGN}/activate`);
    expect(f.result(events)).toMatchObject({ activated: true, campaignId: CAMPAIGN });
  });

  it("picks the default mailbox: last used on this connection, else the first connected", async () => {
    const f = fixture();
    f.state.accounts = ["first@example.test", "second@example.test"];
    const first = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(first).toMatchObject({ eaccount: "first@example.test" });
    // A later role reuses the mailbox the space last bound, even when it is no longer first.
    f.state.accounts = ["other@example.test", "first@example.test"];
    f.prisma.recruitingRole.findFirst.mockImplementationOnce(async () => ({
      id: "role-2",
      title: "Designer",
    }));
    const second = f.result(await f.run("ensure_role_campaign", { role_id: "role-2" }));
    expect(second).toMatchObject({ eaccount: "first@example.test" });
    f.state.accounts = [];
    f.prisma.recruitingRole.findFirst.mockImplementationOnce(async () => ({
      id: "role-3",
      title: "PM",
    }));
    // With no outreach mailbox, the refusal says none is set up: email goes only through one.
    expect((await f.run("ensure_role_campaign", { role_id: "role-3" }))[0]).toMatchObject({
      type: "error",
      message: expect.stringContaining("No sending mailbox is set up for this account yet"),
    });
  });

  it("reports a missing sending mailbox without shortlisting the recipients", async () => {
    const f = fixture();
    f.state.accounts = [];
    const out = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        candidates: [{ candidate_key: "abe", email: "abe@x.test", first_name: "Abe" }],
      }),
    );
    expect(out).not.toHaveProperty("shortlist");
    expect(out).toMatchObject({
      campaignId: null,
      added: [],
      sending: expect.stringContaining("No sending mailbox is set up for this account yet"),
    });
  });

  it("saves the role's email with no sending mailbox and uses it once a campaign is made", async () => {
    const f = fixture();
    f.state.accounts = [];
    const steps = [{ subject: "Hi {{firstName}}", body: "A role for you", delay_days: 0 }];
    const saved = f.result(
      await f.run("ensure_role_campaign", {
        role_id: "role-1",
        steps,
        timezone: "America/New_York",
      }),
    );
    expect(saved).toMatchObject({ saved: true, hasEmail: true });
    expect(f.state.requests.some((r) => r.method === "POST")).toBe(false);
    // Read back without a mailbox: the saved email, not an error.
    const shown = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(shown).toMatchObject({ campaign: null, savedEmail: steps });
    // The role's draft read shows it too: staging 11-14 said "nothing saved" after three saves.
    const draft = f.result(await f.run("get_role_draft", { role_id: "role-1" }));
    expect(draft).toMatchObject({ campaign: null, savedEmail: steps });
    // Once a mailbox exists, the role's campaign is created with that email.
    f.state.accounts = ["first@example.test"];
    const made = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(made).toMatchObject({ created: true });
    const create = f.state.requests.find(
      (r) => r.method === "POST" && r.path === "/api/v2/campaigns",
    );
    expect(JSON.stringify(create?.body)).toContain("A role for you");
    // With the candidates' time zone saved beside it (stage 12-18 sent such a role on Chicago time).
    expect(JSON.stringify(create?.body)).toContain("America/Detroit");
  });

  it.each(["get_campaign", "list_leads"])("reads %s without adopting unrelated mailboxes", async (tool) => {
    const f = fixture();
    f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-1`, { campaignId: CAMPAIGN });
    vi.stubEnv("INSTANTLY_API_KEY", f.state.key);
    try {
      expect(await f.run(tool, { campaign_id: CAMPAIGN })).toMatchObject([{ type: "result" }]);
      expect(f.prisma.sendingMailboxAssignment.findMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["ready", "pending", "reassigned"])("only checks and uses the approved test mailbox when it is %s", async (state) => {
    const f = fixture();
    const from = "team@example.test";
    const test = { from, emails: [{ step: 1, subject: "[Test] Hi", html: "<p>Hello</p>" }] };
    f.senders.seed({ email: from, spaceId: "w1", userId: state === "reassigned" ? "u2" : "u1", mcpServerId: SERVER.id });
    f.state.setupPending = state === "pending";
    f.state.accounts.unshift("other@example.test");
    Object.assign(f.prisma.sendingMailboxAssignment, {
      findMany: async () => [{ email: "other@example.test", displayName: "Other" }],
    });
    vi.stubEnv("INSTANTLY_API_KEY", f.state.key);
    try {
      const result = await f.run("send_test_email", { to: ["me@example.test"], test });
      const read = { method: "GET", path: "/api/v2/accounts/team%40example.test" };
      if (state === "ready") {
        expect(f.state.requests).toEqual([
          read,
          { method: "POST", path: "/api/v2/emails/test", body: expect.objectContaining({ eaccount: from }) },
        ]);
        expect(f.result(result)).toMatchObject({ from, sent: [{ step: 1 }] });
      } else {
        expect(f.state.requests).toEqual(state === "pending" ? [read] : []);
        expect(result).toMatchObject([{ type: "error" }]);
      }
      expect(f.senders.rows).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([0, 2])("sends a confirmed test from the role's mailbox without changing campaign status %i", async (status) => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.campaign.status = status;
    f.state.requests.length = 0;
    // Only a request a card confirmed carries the emails; the tool's own input sends nothing.
    const unconfirmed = await f.run("send_test_email", { to: ["me@example.test"] });
    expect((unconfirmed[0] as { message: string }).message).toMatch(/only from its confirmation card/);
    const test = {
      from: "team@example.test",
      emails: [{ step: 1, subject: "[Test] Hi", html: "<p>Hello</p>" }],
    };
    const out = f.result(await f.run("send_test_email", { to: ["me@example.test"], test }));
    expect(out).toMatchObject({ to: ["me@example.test"], sent: [{ step: 1, subject: "[Test] Hi", body: "Hello" }] });
    const writes = f.state.requests.filter((r) => r.method !== "GET");
    expect(writes).toEqual([
      {
        method: "POST",
        path: "/api/v2/emails/test",
        body: {
          eaccount: "team@example.test",
          to_address_email_list: "me@example.test",
          subject: "[Test] Hi",
          body: { html: "<p>Hello</p>" },
        },
      },
    ]);
    expect(f.state.campaign.status).toBe(status);
  });

  it.each([402, 503])("retains each approved test step when the second one returns %i", async (status) => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.testResponses = [200, status, 200];
    const from = "team@example.test";
    const to = ["me@example.test"];
    const emails = [1, 2, 3].map(step => ({ step, subject: `[Test] ${step}`, html: "<p>Hello</p>" }));
    const [first, second, third] = emails.map(({ step, subject }) => ({ step, subject, body: "Hello" }));
    const [event] = await f.run("send_test_email", { to, test: { from, emails } });
    expect(event).toMatchObject({
      type: "result",
      data: {
        error: expect.stringContaining(`HTTP ${status}`),
        structuredContent: {
          source: "local_native_instantly_rest",
          result: {
            from, to, sent: [first],
            unknown: status === 503 ? [second] : [],
            notSent: status === 503 ? [third] : [second, third],
          },
        },
      },
    });
    expect(event).toHaveProperty("data.error", expect.stringContaining("accepted by the provider: 1"));
    if (status === 503) expect(event).toHaveProperty("data.uncertain", true);
    else expect(event).not.toHaveProperty("data.uncertain");
    expect(f.state.testResponses).toEqual([200]);
  });

  it("emails a guest on the role's booked interview on its own, never as a campaign lead", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    const lookups = await f.prisma.$queryRaw();
    // Only hm@example.test is a guest on one of this role's saved, booked interviews.
    f.prisma.$queryRaw.mockImplementation(async (...query: unknown[]) => {
      const sql = JSON.stringify(query);
      if (sql.includes("recruiting_interview_events"))
        return sql.includes("hm@example.test") ? [{ found: 1 }] : [];
      return sql.includes("rakazo_account_plan") ? [UNLIMITED_PLAN] : lookups;
    });
    f.state.requests.length = 0;
    const email = { subject: "Brief: Ada at 4:00 PM", body: "Résumé and three fit points" };
    const unconfirmed = await f.run("email_interview_guests", { to: ["hm@example.test"], ...email });
    expect((unconfirmed[0] as { message: string }).message).toMatch(/only from its confirmation card/);
    const from = "team@example.test";
    const stranger = await f.run("email_interview_guests", { to: ["x@example.test"], ...email, from });
    expect((stranger[0] as { message: string }).message).toMatch(
      /x@example.test is not a guest on this role's booked interview/,
    );
    f.state.setupPending = true;
    const pending = await f.run("email_interview_guests", { to: ["hm@example.test"], ...email, from });
    expect(pending).toMatchObject([{ type: "error", message: expect.stringContaining("not active yet") }]);
    expect(f.state.requests.some(r => r.method === "POST")).toBe(false);
    f.state.setupPending = false;
    const sent = await f.run("email_interview_guests", { to: ["hm@example.test"], ...email, from });
    const out = f.result(sent);
    expect(out).toMatchObject({ to: ["hm@example.test"], subject: email.subject });
    // One provider send; no lead added, so none of the candidates' follow-ups reach the guest.
    expect(f.state.requests.filter((r) => r.method !== "GET")).toEqual([
      {
        method: "POST",
        path: "/api/v2/emails/test",
        body: {
          eaccount: from,
          to_address_email_list: "hm@example.test",
          subject: email.subject,
          body: { html: expect.stringContaining("Résumé and three fit points") },
        },
      },
    ]);
  });

  it("changes a sending role's emails only through change_role_emails", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.campaign.status = 1;
    f.state.requests.length = 0;
    const steps = [
      { subject: "Hi {{firstName}}", body: "A growth role", delay_days: 0 },
      { subject: "Following up", body: "Still open", delay_days: 3 },
    ];
    const kept = f.result(await f.run("ensure_role_campaign", { role_id: "role-1", steps }));
    expect(kept.stepsNotSaved).toMatch(/change_role_emails/);
    expect(f.state.requests.some((r) => r.method === "PATCH")).toBe(false);
    const changed = f.result(await f.run("change_role_emails", { role_id: "role-1", steps }));
    expect(changed).toMatchObject({ stepsSaved: true });
    expect(f.state.campaign.status).toBe(1);
    expect(JSON.stringify(f.state.campaign.sequences)).toContain("Still open");
  });

  it("add_shortlist_leads fills in the email an earlier contact lookup saved", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.lookups = [
      {
        linkedinUrl: "https://www.linkedin.com/in/ada-l",
        emails: [
          { address: "ada@work.test", type: "work", status: "DELIVERABLE", provider: "b", owner: "company" },
          { address: "ada@home.test", type: "personal", status: null, provider: "a", owner: "own" },
        ],
        lookups: [],
      },
    ];
    f.state.requests.length = 0;
    const input = {
      role_id: "role-1",
      candidates: [
        { candidate_key: "https://www.linkedin.com/in/ada-l/", first_name: "Ada" },
        { candidate_key: "c" },
      ],
    };
    const preview = f.result(await f.run("add_shortlist_leads", { ...input, dry_run: true }));
    expect(preview).toMatchObject({
      resolvedEmails: { "https://www.linkedin.com/in/ada-l/": "ada@home.test" },
      skippedMissingEmail: ["c"],
    });
    const out = f.result(await f.run("add_shortlist_leads", input));
    expect(out).toMatchObject({
      added: ["https://www.linkedin.com/in/ada-l/"],
      skippedMissingEmail: ["c"],
    });
    // Their own address first; the employer's mailbox carries a notice and comes after it.
    expect(f.state.requests.find((r) => r.path === "/api/v2/leads/add")?.body).toMatchObject({
      leads: [{ email: "ada@home.test", first_name: "Ada" }],
    });
  });

  it("add_shortlist_leads dry_run changes nothing and lists people as the card reads them after", async () => {
    // Stage 0b1271c9: the card showed "Admin1@…" from the dry run; the added lead read back
    // lowercased, so the confirmed send was refused as changed.
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.requests.length = 0;
    const out = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        dry_run: true,
        candidates: [{ candidate_key: "Admin1@Example.test", email: "Admin1@Example.test", first_name: "Admin1" }],
      }),
    );
    expect(out).toMatchObject({ dryRun: true, wouldAdd: [{ email: "admin1@example.test", first_name: "Admin1" }] });
    expect(f.state.requests.some((r) => r.path === "/api/v2/leads/add")).toBe(false);
  });

  it("add_shortlist_leads skips people this account already has in another campaign", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    const lookups = await f.prisma.$queryRaw();
    f.prisma.$queryRaw.mockImplementation(async (query?: unknown) => {
      const sql = JSON.stringify(query);
      if (sql.includes("rakazo_account_plan")) return [UNLIMITED_PLAN];
      if (sql.includes("rakazo_account_contacted")) return [{ email: "a@x.test" }];
      return lookups;
    });
    f.state.requests.length = 0;
    const out = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        candidates: [
          { candidate_key: "a", email: "A@x.test" },
          { candidate_key: "b", email: "b@x.test" },
        ],
      }),
    );
    expect(out).toMatchObject({ added: ["b"], alreadyInOtherCampaign: ["a"] });
    const added = f.state.requests.find((r) => r.path === "/api/v2/leads/add")?.body as {
      leads: { email: string }[];
    };
    expect(added.leads.map((lead) => lead.email)).toEqual(["b@x.test"]);
    // The recruiter asked to email them for this role too: they are added like anyone else.
    f.state.requests.length = 0;
    const again = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        candidates: [{ candidate_key: "a", email: "A@x.test" }],
        also_contacted_by_other_roles: ["a"],
      }),
    );
    expect(again).toMatchObject({ added: ["a"] });
    expect(again).not.toHaveProperty("alreadyInOtherCampaign");
  });

  it("add_shortlist_leads adds the role's people without a shortlist, dedups and records lead ids", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    f.state.existingLeads = [{ id: "lead-existing", email: "b@x.test" }];
    f.state.requests.length = 0;
    const out = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        candidates: [
          {
            candidate_key: "a",
            email: "a@x.test",
            first_name: "A",
            email_type: "work",
          },
          { candidate_key: "b", email: "B@x.test" },
          { candidate_key: "c", email: null },
          { candidate_key: "not-in-role", email: "n@x.test" },
          { candidate_key: "held", email: "h@x.test" },
        ],
      }),
    );
    expect(out).not.toHaveProperty("shortlist");
    expect(out).toMatchObject({
      added: ["a"],
      alreadyInCampaign: ["b"],
      skippedMissingEmail: ["c"],
      notInRole: ["not-in-role"],
      onHoldOrPassed: ["held"],
      leads: {
        a: { leadId: "lead-a@x.test", email: "a@x.test", emailType: "work" },
        b: { leadId: "lead-existing", email: "B@x.test" },
      },
    });
    expect(f.state.requests.find((r) => r.path === "/api/v2/leads/add")?.body).toEqual({
      campaign_id: CAMPAIGN,
      skip_if_in_workspace: false,
      leads: [
        {
          email: "a@x.test",
          first_name: "A",
        },
      ],
    });
    const again = f.result(await f.run("ensure_role_campaign", { role_id: "role-1" }));
    expect(again.leads).toMatchObject({ a: { leadId: "lead-a@x.test" } });
  });

  it("add_shortlist_leads adds people only up to the account plan's limit on people contacted", async () => {
    const f = fixture();
    await f.run("ensure_role_campaign", { role_id: "role-1" });
    const lookups = await f.prisma.$queryRaw();
    f.prisma.$queryRaw.mockImplementation(async (query?: unknown) =>
      JSON.stringify(query).includes("rakazo_account_plan")
        ? [
            {
              exempt: false,
              planId: "free",
              planName: "Free trial",
              mailboxLimit: 1,
              contactedPeopleLimit: 20,
              shortlistLimit: 50,
              mailboxes: 1,
              contactedPeople: 19,
              shortlistedPeople: 0,
              purchasedMailboxes: 0,
            },
          ]
        : lookups,
    );
    f.state.requests.length = 0;
    const out = f.result(
      await f.run("add_shortlist_leads", {
        role_id: "role-1",
        candidates: [
          { candidate_key: "a", email: "a@x.test" },
          { candidate_key: "b", email: "b@x.test" },
        ],
      }),
    );
    expect(out).toMatchObject({
      added: ["a"],
      notAddedPlanLimit: ["b"],
      peopleContactedLimit: { plan: "Free trial", allowed: 20, used: 19 },
      notCreatedByProvider: [],
    });
    const added = f.state.requests.find((r) => r.path === "/api/v2/leads/add")?.body as {
      leads: { email: string }[];
    };
    expect(added.leads.map((lead) => lead.email)).toEqual(["a@x.test"]);
  });

  describe("a send to the people the recruiter named", () => {
    const ABE = { id: "lead-abe", email: "abe@x.test", first_name: "Abe", last_name: "Stone" };
    const OTHERS = Array.from({ length: 15 }, (_, i) => ({
      id: `lead-${i}`,
      email: `p${i}@x.test`,
      first_name: `P${i}`,
    }));
    /** The role campaign of the acceptance run: Abe plus 15 people added but never sent to. */
    async function roleWithSixteen() {
      const f = fixture();
      f.state.addToCampaign = true;
      f.state.activeRoleId = "role-1";
      await f.run("ensure_role_campaign", {});
      f.state.campaignLeads = [{ ...ABE }, ...OTHERS.map((lead) => ({ ...lead }))];
      const binding = f.roles.rows.get(`instantly-role-campaign:${SERVER.id}:role-1`)!;
      binding.state = {
        ...binding.state,
        leads: Object.fromEntries(
          [ABE, ...OTHERS].map((lead) => [
            `key-${lead.email}`,
            { leadId: lead.id, email: lead.email },
          ]),
        ),
      };
      f.state.requests.length = 0;
      return { f, binding };
    }
    const sends = (f: ReturnType<typeof fixture>) =>
      f.state.requests.filter(
        (r) => r.path.endsWith("/activate") || r.path === "/api/v2/leads/add",
      );

    it.each(["lead", "contact"])("keeps four removed people out of preview, approval and activation (%s)", async (source) => {
      const { f } = await roleWithSixteen();
      const all = [ABE, ...OTHERS].map((person) => person.email);
      const rest = all.slice(4);
      Object.assign(f.prisma, {
        thread: { findUnique: async () => ({ activeRecruitingRoleId: f.state.activeRoleId }) },
        chatGroup: { findMany: async () => [] },
        user: { findUnique: async () => ({ name: "Recruiter" }) },
      });
      const review = {
        prisma: f.prisma as never,
        connector: f.connector,
        context: { ...f.context, operationId: "run-1", traceId: "trace-1" },
        threadId: "thread-1",
        roleId: "role-1",
        executionId: "review",
      };
      const card = (recipients?: string[]) => prepareSendCard({
        ...review, route: route("activate_campaign"), args: recipients ? { recipients } : {},
      });
      const original = await card(all);
      const shownAt = new Date();
      expect(original?.display?.instantlyActivation?.recipientCount).toBe(16);
      f.state.candidates = all.slice(0, 4).map((email) => ({
        ...(source === "lead"
          ? { candidateKey: `key-${email}` }
          : { candidateKey: `contact:${email}`, contactEmail: email.toUpperCase() }),
        occurrences: [],
        consideration: { operation: "pass", source: {
          actor: { userId: "u1", spaceId: "w1" }, messageId: "remove", threadId: "thread-1",
          seq: 1, createdAt: new Date().toISOString(), quote: "Remove these four",
        } },
        removedAt: new Date(),
      }));
      // Existing provider leads can use different keys than the saved contacts.
      const preview = f.result(await f.run("add_shortlist_leads", {
        dry_run: true,
        candidates: all.map((email) => ({ candidate_key: `key-${email}`, email })),
      }));
      expect(preview.onHoldOrPassed).toEqual(all.slice(0, 4).map((email) => `key-${email}`));
      expect(Object.values(preview.resolvedEmails as Record<string, string>)).toEqual(rest);
      await expect(card()).rejects.toThrow(/passed on for this role/);
      await expect(card(all)).rejects.toThrow(/passed on for this role/);
      const refusal = await candidateMailCardRefusal(
        f.prisma as never, { ...f.context, roleId: "role-1" }, all, shownAt, original!.evidence,
      );
      for (const email of all.slice(0, 4)) expect(refusal).toContain(email);
      const draft = f.result(await f.run("get_role_draft", { role_id: "role-1" }));
      expect(draft.example).toEqual({ first_name: "P3" });
      const test = await prepareSendCard({
        ...review,
        route: route("send_test_email"),
        args: { to: ["me@example.test"], drafts: [{ subject: "Hello {{firstName}}", body: "An opening" }] },
      });
      expect(test?.display?.instantlyTest?.emails[0]?.subject).toBe("[Test] Hello P3");
      const stale = await f.run("activate_campaign", original!.request);
      expect(stale[0]).toMatchObject({ type: "error", message: expect.stringContaining("passed on for this role") });
      expect(sends(f)).toEqual([]);
      const current = await card(rest);
      expect(current?.display?.instantlyActivation?.recipients.map((r) => r.email)).toEqual(rest);
      expect(f.result(await f.run("activate_campaign", current!.request))).toMatchObject({
        activated: true, recipients: rest,
      });
      expect(f.state.campaignLeads.map((lead) => lead.email)).toEqual(rest);
    });

    it("shows the role mailbox's own sender name on the test card, never the recruiter's, and sends from its address", async () => {
      const { f } = await roleWithSixteen();
      // The role campaign's own sending address.
      const address = f.state.accounts[0]!;
      Object.assign(f.prisma, {
        thread: { findUnique: async () => ({ activeRecruitingRoleId: f.state.activeRoleId }) },
        chatGroup: { findMany: async () => [] },
        user: { findUnique: async () => ({ name: "Recruiter Person" }) },
      });
      const card = () =>
        prepareSendCard({
          prisma: f.prisma as never,
          connector: f.connector,
          context: { ...f.context, operationId: "run-1", traceId: "trace-1" },
          threadId: "thread-1",
          roleId: "role-1",
          executionId: "review",
          route: route("send_test_email"),
          args: { to: ["me@example.test"], drafts: [{ subject: "Hello", body: "An opening" }] },
        });
      const named = (shown: Awaited<ReturnType<typeof card>>) => {
        const test = shown?.display?.instantlyTest;
        const block = buildApprovalAskBlock("effect-1", "native_instantly_send_test_email", {}, [], {
          instantlyTest: test,
        });
        return { test, block, request: shown?.request as { test: { from: string } } };
      };
      // No sender name on record: the address, never the recruiter's own name.
      for (const row of await f.prisma.recruitingSendingMailbox.findMany({}))
        row.displayName = "";
      const unnamed = named(await card());
      expect(unnamed.test?.fromName).toBeUndefined();
      expect(unnamed.block.reviewedEmails?.[0]?.from).toBe(address);
      expect(JSON.stringify(unnamed.block)).not.toContain("Recruiter Person");
      // The mailbox assigned to this account names it.
      vi.mocked(f.prisma.sendingMailboxAssignment.findFirst).mockResolvedValueOnce({ displayName: "Pool Sender" });
      expect(named(await card()).test?.fromName).toBe("Pool Sender");
      // This account's confirmed sender for exactly that address names it, over the assignment.
      await f.senders.delegate.upsert({
        where: { id: "other" },
        create: {
          id: "other", email: "other@x.test", spaceId: "w1", userId: "u1", mcpServerId: null,
          displayName: "Other Sender", domain: "x.test", attached: false, emailProvider: null, createdAt: new Date(),
        },
      });
      if (!(await f.senders.delegate.updateMany({ where: { email: address }, data: { displayName: "Role Sender" } })).count)
        await f.senders.delegate.upsert({
          where: { id: "role-sender" },
          create: {
            id: "role-sender", email: address, spaceId: "w1", userId: "u1", mcpServerId: null,
            displayName: "Role Sender", domain: "x.test", attached: false, emailProvider: null, createdAt: new Date(),
          },
        });
      vi.mocked(f.prisma.sendingMailboxAssignment.findFirst).mockResolvedValue({ displayName: "Pool Sender" });
      const shown = named(await card());
      expect(shown.test).toMatchObject({ from: address, fromName: "Role Sender" });
      expect(shown.block.reviewedEmails?.[0]?.from).toBe("Role Sender");
      expect(shown.block.detail).toContain("From: Role Sender");
      expect(shown.block.detail).not.toContain(address);
      // The confirmed request still sends from, and is authorized against, the address.
      expect(shown.request.test.from).toBe(address);
    });

    it("refuses to email people another of this account's campaigns is already sending to", async () => {
      // Sim 11-14: one request opened two roles, both cards were confirmed, and both campaigns
      // emailed the same two people.
      const { f } = await roleWithSixteen();
      const OTHER = "223e4567-e89b-42d3-a456-4266141740c2";
      f.state.campaigns = [{ id: OTHER, name: "Senior Data Engineer Seattle", status: 1 }];
      f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-2`, {
        campaignId: OTHER,
        leads: { abe: { leadId: "x-abe", email: "abe@x.test" } },
      });
      const events = await f.run("activate_campaign", { recipients: ["Abe Stone"] });
      expect((events[0] as { message: string }).message).toMatch(
        /abe@x\.test already gets a first email from Senior Data Engineer Seattle/,
      );
      expect(sends(f)).toEqual([]);
      // Asked to email them again, the recruiter's resend goes through.
      const again = f.result(
        await f.run("activate_campaign", { recipients: ["Abe Stone"], resend: true }),
      );
      expect(again).toMatchObject({
        activated: true,
        recipients: ["abe@x.test"],
        alreadyGetsFirstEmailFrom: { "abe@x.test": "Senior Data Engineer Seattle" },
      });
    });

    it("says a draft's person is emailed from another campaign instead of calling it unsent", async () => {
      // Staging 11-21: a denied one-off draft was read after the role's campaign sent, and the
      // recruiter was told their email was still a draft.
      const { f } = await roleWithSixteen();
      const OTHER = "223e4567-e89b-42d3-a456-4266141740c2";
      f.state.campaigns = [{ id: OTHER, name: "Senior Data Engineer Seattle", status: 1 }];
      f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-2`, {
        campaignId: OTHER,
        leads: { abe: { leadId: "x-abe", email: "abe@x.test" } },
      });
      const read = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
      expect(read).toMatchObject({
        status: 0,
        sentFrom: { "abe@x.test": "Senior Data Engineer Seattle" },
        state: expect.stringContaining("unsent draft, not the send"),
      });
    });

    const removalArgs = { scope: "role", role_id: "role-1", email: ABE.email };
    const removedFromRole = { effectId: "removal", candidateKeys: ["key-" + ABE.email] };
    const removalContext = { removedFromRole, reauthorize: async () => undefined };

    it.each(["leads", "staged", "shared"])("blocks role removal before approval cancellation or provider access on %s conflict", async kind => {
      const { f } = await roleWithSixteen();
      Object.assign(f.context, removalContext);
      if (kind === "shared") f.roles.seed("instantly-role-campaign:other:role-2", { campaignId: CAMPAIGN });
      else f.roles.seed("instantly-role-campaign:other:role-1", {
        campaignId: "other", [kind]: { another: { email: ABE.email.toUpperCase() } },
      });
      f.prisma.externalEffect.findMany.mockClear();
      expect(await f.run("pause_campaign", removalArgs)).toMatchObject([{ message: expect.any(String) }]);
      expect(f.prisma.externalEffect.findMany).not.toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ status: "intended" }),
      }));
      expect(f.state.requests).toEqual([]);
    });

    it("retains the queued CRM address only for role removal and deletes the old lead", async ({ onTestFinished }) => {
      const { f, binding } = await roleWithSixteen();
      const candidateKey = "crm-contact:c123";
      binding.state.leads = { [candidateKey]: { email: ABE.email, leadId: ABE.id } };
      const crm = vi.spyOn(candidatesDb, "readRoleCrmDecisionPeople").mockResolvedValue([{
        requestedKey: candidateKey, candidateKey, email: "new@x.test", displayName: "Abe",
        sourceKey: null, linkedinUrl: null, crmCandidateId: "123",
      }]);
      onTestFinished(() => crm.mockRestore());
      const addresses = async (includeQueued: boolean) =>
        (await roleAddressBook(f.prisma as never, f.context, "role-1", [candidateKey], includeQueued))({ candidateKey, occurrences: [] });
      expect(await addresses(false)).toEqual(["new@x.test"]);
      expect(await addresses(true)).toEqual([ABE.email, "new@x.test"]);
      Object.assign(f.context, { ...removalContext, removedFromRole: { ...removedFromRole, candidateKeys: [candidateKey] } });
      f.state.existingLeads = [ABE];
      expect(f.result(await f.run("pause_campaign", removalArgs))).toMatchObject({ stopped: true });
      expect(f.state.existingLeads).toEqual([]);
    });

    it("leaves a recipient belonging to another campaign untouched", async () => {
      const { f } = await roleWithSixteen();
      Object.assign(f.context, removalContext);
      f.state.leadPages = [{ items: [{ ...ABE, campaign: "other" }] }, { items: [] }];
      expect(await f.run("pause_campaign", removalArgs)).toMatchObject([{ message: expect.any(String) }]);
      expect(f.state.requests.map(request => request.method)).toEqual(["POST"]);
    });

    it.each(["remaining", "cycle", "invalid", "blank", "gone"])("checks every role removal page before and after deletion (%s)", async kind => {
      const { f, binding } = await roleWithSixteen();
      Object.assign(f.context, removalContext);
      const more = { items: [], next_starting_after: "next" };
      f.state.leadPages = [more, { items: [ABE] }, more, kind === "cycle" ? more :
        kind === "blank" ? { items: [], next_starting_after: "" } :
        kind === "invalid" ? { items: [], next_starting_after: 42 } : { items: kind === "gone" ? [] : [ABE] }];
      const events = await f.run("pause_campaign", removalArgs);
      expect(f.state.leadPages).toHaveLength(0);
      expect(f.state.requests[0]?.body).not.toHaveProperty("contacts");
      expect(f.state.requests.map(r => [r.method, (r.body as { starting_after?: string })?.starting_after])).toEqual([
        ["POST", undefined], ["POST", "next"], ["DELETE", undefined], ["POST", undefined], ["POST", "next"],
      ]);
      if (kind === "gone") expect(f.result(events)).toMatchObject({ stopped: true, stoppedInCampaigns: [CAMPAIGN] });
      else {
        expect(events).toMatchObject([{ message: expect.any(String) }]);
        expect(Object.keys(binding.state.leads as object)).toContain("key-" + ABE.email);
      }
    });

    it("verifies role removal under dispatch and campaign locks without recording a contact stop", async () => {
      const { f, binding } = await roleWithSixteen();
      const args = { email: ABE.email, scope: "role", role_id: "role-1" };
      Object.assign(f.context, { removedFromRole });
      Object.assign(binding.state, {
        staged: { ["key-" + ABE.email]: { email: ABE.email } }, stopAfterFirst: [ABE.email], sentNow: [ABE.email, OTHERS[0]!.email],
      });
      f.state.existingLeads = [{ id: ABE.id, email: ABE.email }];
      f.state.retainDeletedLead = true;
      f.prisma.$executeRaw.mockClear();
      f.context.reauthorize = vi.fn(async () => undefined);
      expect(await f.run("pause_campaign", args)).toMatchObject([{ message: expect.stringContaining("not been verified") }]);
      expect(f.state.effects.has('outreach-contact-stop:["w1","u1","abe@x.test","role-1"]')).toBe(false);
      expect(binding.state).toMatchObject({ stopAfterFirst: [ABE.email] });
      expect(f.prisma.$executeRaw.mock.calls.map(call => (call as unknown[])[1])).toEqual([
        ["candidate-mail", "w1", "u1"], ["instantly-role-campaign", "w1", SERVER.id, "role-1"], ["instantly-send", "w1", SERVER.id],
      ].map(key => JSON.stringify(key)));
      expect(vi.mocked(f.context.reauthorize).mock.invocationCallOrder[0]).toBeGreaterThan(f.prisma.$executeRaw.mock.invocationCallOrder[2]!);
      f.state.retainDeletedLead = false;
      expect(f.result(await f.run("pause_campaign", args))).toMatchObject({
        stopped: true, roleId: "role-1", email: ABE.email, stoppedInCampaigns: [CAMPAIGN], cancelledApprovalIds: [],
      });
      expect(binding.state).toMatchObject({ staged: {}, sentNow: [OTHERS[0]!.email] });
      expect(binding.state).not.toHaveProperty("stopAfterFirst");
      expect(Object.keys(binding.state.leads as object)).not.toContain("key-" + ABE.email);
      expect(f.prisma.externalEffect.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ status: "intended", run: expect.objectContaining({ thread: { activeRecruitingRoleId: "role-1" } }) }),
      }));
      expect(f.prisma.externalEffect.upsert).not.toHaveBeenCalled();
    });

    it("preserves an independent stop on role removal and clears pending follow-up stops on explicit release", async () => {
      const { f, binding } = await roleWithSixteen();
      const args = { scope: "role", role_id: "role-1", email: ABE.email };
      const key = 'outreach-contact-stop:["w1","u1","abe@x.test","role-1"]';
      await f.run("pause_campaign", args);
      const before = structuredClone(f.state.effects.get(key));
      expect(before).toMatchObject({ status: "completed" });
      Object.assign(f.context, removalContext);
      f.state.existingLeads = [{ id: ABE.id, email: ABE.email }];
      expect(f.result(await f.run("pause_campaign", args))).toMatchObject({ stoppedInCampaigns: [CAMPAIGN] });
      expect(f.state.effects.get(key)).toEqual(before);
      Object.assign(f.context, { removedFromRole: undefined });
      Object.assign(binding.state, { stopAfterFirst: [ABE.email, OTHERS[0]!.email] });
      expect(f.result(await f.run("pause_campaign", { ...args, allow_again: true }))).toMatchObject({ allowedAgain: true });
      expect(binding.state).toMatchObject({ stopAfterFirst: [OTHERS[0]!.email] });
    });

    it("refuses missing or stale role removal authority and incompatible stop modes", async () => {
      const { f } = await roleWithSixteen();
      Object.assign(f.context, { removedFromRole });
      const args = { scope: "role", role_id: "role-1", email: ABE.email };
      const reject = async (input: Record<string, unknown>) =>
        expect(await f.run("pause_campaign", input)).toMatchObject([{ message: expect.any(String) }]);
      await reject(args);
      f.context.reauthorize = async () => { throw new Error("resumed"); };
      await reject(args);
      f.context.reauthorize = async () => undefined;
      for (const change of [{ scope: "account" }, { role_id: undefined }, { allow_again: true }, { follow_ups_only: true }])
        await reject({ ...args, ...change });
      await reject({ campaign_id: CAMPAIGN });
      f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-2`, { campaignId: CAMPAIGN });
      await reject(args);
      expect(f.state.requests).toEqual([]);
      expect(f.prisma.externalEffect.upsert).not.toHaveBeenCalled();
    });

    it("removes only the selected role's queued recipient and blocks future dispatch for that role", async () => {
      const { f } = await roleWithSixteen();
      const otherCampaign = "223e4567-e89b-42d3-a456-4266141740c2";
      f.roles.seed(`instantly-role-campaign:${SERVER.id}:role-2`, {
        campaignId: otherCampaign, leads: { abe: { leadId: "other-abe", email: ABE.email } },
      });
      f.state.existingLeads = [{ id: ABE.id, email: ABE.email }];
      const result = f.result(await f.run("pause_campaign", { email: ABE.email, scope: "role" }));
      expect(result).toMatchObject({ roleId: "role-1", stopped: true, contactScope: "person_in_role", changesCandidateConsideration: false, stoppedInCampaigns: [CAMPAIGN] });
      expect(f.state.campaignLeads.map(person => person.email)).toEqual(OTHERS.map(person => person.email));
      expect(f.state.effects.has('outreach-contact-stop:["w1","u1","abe@x.test"]')).toBe(false);
      expect(f.roles.rows.get(`instantly-role-campaign:${SERVER.id}:role-2`)?.state).toMatchObject({leads: { abe: { email: ABE.email } }});
      f.state.campaignLeads.push({ ...ABE });
      const denied = await f.run("activate_campaign", { recipients: [ABE.email] });
      expect((denied[0] as {message: string}).message).toContain("outreach to this address is stopped for this role");
      expect(sends(f)).toEqual([]);
    });

    it("stops only the follow-ups of a person whose first email is still queued, after it goes out", async () => {
      // Stage 12-20 (operation-requests-followup-zh): "stop their follow-ups" before Ada's first
      // email went out removed her, so she never got the first email either.
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 1;
      f.state.existingLeads = [{ id: ABE.id, email: ABE.email }];
      const queued = f.result(
        await f.run("pause_campaign", { email: ABE.email, scope: "role", follow_ups_only: true }),
      );
      expect(queued).toMatchObject({ email: ABE.email, firstEmailStillQueued: true });
      expect(f.state.campaignLeads.map((person) => person.email)).toContain(ABE.email);
      const key = `instantly-role-campaign:${SERVER.id}:role-1`;
      expect(f.roles.rows.get(key)?.state).toMatchObject({ stopAfterFirst: [ABE.email] });
      // Once the first email has gone out, the stop is applied for the role named by id.
      f.state.campaignLeads[0]!.timestamp_last_contact = "2026-11-13T07:00:00Z";
      const stopped = f.result(
        await f.run("pause_campaign", { email: ABE.email, scope: "role", role_id: "role-1", follow_ups_only: true }),
      );
      expect(stopped).toMatchObject({ stopped: true, stoppedInCampaigns: [CAMPAIGN] });
      expect(f.state.campaignLeads.map((person) => person.email)).not.toContain(ABE.email);
      expect(f.roles.rows.get(key)?.state).not.toHaveProperty("stopAfterFirst");
    });

    it("keeps dispatch blocked without confirming a provider removal that did not happen", async () => {
      const { f } = await roleWithSixteen();
      f.state.existingLeads = [{ id: ABE.id, email: ABE.email }];
      f.state.retainDeletedLead = true;
      const events = await f.run("pause_campaign", { email: ABE.email, scope: "role" });
      expect((events[0] as { message: string }).message).toContain("has not been verified");
      expect(f.state.effects.get('outreach-contact-stop:["w1","u1","abe@x.test","role-1"]')).toMatchObject({status: "completed"});
      f.state.retainDeletedLead = false;
      expect(f.result(await f.run("pause_campaign", { email: ABE.email, scope: "role" }))).toMatchObject({ stopped: true, stoppedInCampaigns: [CAMPAIGN] });
    });

    it("stops one person for good without sending anything, and refuses a later send to them", async () => {
      // Audit 11-26: "don't contact Ada again" could only pause the whole campaign, and nothing
      // kept a later send from reaching her.
      const { f, binding } = await roleWithSixteen();
      f.state.campaign.status = 1;
      f.state.existingLeads = [{ id: ABE.id, email: ABE.email }];
      const out = f.result(
        await f.run("pause_campaign", { email: "Abe@x.test", scope: "account", campaign_id: CAMPAIGN }),
      );
      expect(out).toMatchObject({ stopped: true, stoppedInCampaigns: [CAMPAIGN] });
      expect(
        f.state.requests
          .filter((r) => r.method !== "GET" && !r.path.endsWith("/leads/list"))
          .map((r) => `${r.method} ${r.path}`),
      ).toEqual([`DELETE /api/v2/leads/${ABE.id}`]);
      expect(Object.keys((binding.state as { leads: object }).leads)).not.toContain(
        "key-abe@x.test",
      );
      expect(f.state.effects.get('outreach-contact-stop:["w1","u1","abe@x.test"]')).toMatchObject({
        kind: "outreach_contact_stop",
        status: "completed",
      });
      // A later send naming them is refused before anything is added or started.
      f.state.campaign.status = 0;
      f.state.campaignLeads.push({ ...ABE });
      f.state.requests.length = 0;
      const events = await f.run("activate_campaign", { recipients: ["abe@x.test"] });
      expect((events[0] as { message: string }).message).toMatch(
        /abe@x\.test \(the recruiter asked that they never be contacted again\)/,
      );
      expect(sends(f)).toEqual([]);
      // Taken back only when the recruiter says so.
      expect(
        f.result(await f.run("pause_campaign", { email: "abe@x.test", scope: "account", allow_again: true })),
      ).toMatchObject({ allowedAgain: true });
      expect(
        f.result(await f.run("activate_campaign", { recipients: ["abe@x.test"] })),
      ).toMatchObject({ activated: true });
    });

    it("takes the unnamed never-sent people out of a draft before activating it", async () => {
      const { f, binding } = await roleWithSixteen();
      const out = f.result(await f.run("activate_campaign", { recipients: ["Abe Stone"] }));
      expect(out).toMatchObject({ activated: true, recipients: ["abe@x.test"] });
      const paths = f.state.requests.map((r) => `${r.method} ${r.path}`);
      const deletes = paths.filter((path) => path.startsWith("DELETE"));
      expect(deletes).toEqual(OTHERS.map((lead) => `DELETE /api/v2/leads/${lead.id}`));
      // Every removal and a re-read showing only Abe come before the one activation.
      const activation = paths.indexOf(`POST /api/v2/campaigns/${CAMPAIGN}/activate`);
      expect(paths[activation - 1]).toBe("POST /api/v2/leads/list");
      expect(paths[activation + 1]).toBe("POST /api/v2/leads/list");
      expect(f.state.campaignLeads.map((lead) => lead.email)).toEqual(["abe@x.test"]);
      // The role's lead map drops them too, so a later send adds them again from saved emails.
      expect(Object.keys((binding.state as { leads: object }).leads)).toEqual(["key-abe@x.test"]);
    });

    it("reads actual post-activation receipts only for the approved recipients", async () => {
      const { f } = await roleWithSixteen();
      const at = "2026-11-30T15:43:40.471Z";
      const fetch = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const response = await fetch(input, init);
        if (String(input).endsWith("/activate")) {
          f.state.campaignLeads[0]!.timestamp_last_contact = at;
          f.state.campaignLeads.push({
            id: "unrelated",
            email: "unrelated@x.test",
            timestamp_last_contact: at,
          });
        }
        return response;
      });
      const result = f.result(
        await f.run("activate_campaign", { recipients: ["abe@x.test", "p0@x.test"] }),
      );
      expect(result).toMatchObject({
        emailed: ["abe@x.test"],
        emailedAt: { "abe@x.test": at },
        delivery: "partially_sent",
        remainingDelivery: "on_its_way",
        notEmailedYet: ["p0@x.test"],
        unconfirmed: [],
      });
      expect(sends(f)).toHaveLength(1);
    });

    it("keeps an accepted activation and reports unknown recipients when its post-write read fails", async () => {
      const { f } = await roleWithSixteen();
      const fetch = globalThis.fetch;
      let activated = false;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        if (activated && String(input).endsWith("/leads/list"))
          return Response.json({}, { status: 400 });
        const response = await fetch(input, init);
        if (String(input).endsWith("/activate")) activated = true;
        return response;
      });
      const result = f.result(await f.run("activate_campaign", { recipients: ["abe@x.test"] }));
      expect(result).toMatchObject({
        activated: true,
        delivery: "unconfirmed",
        emailed: [],
        notEmailedYet: [],
        unconfirmed: ["abe@x.test"],
      });
      expect(sends(f)).toHaveLength(1);
    });

    it("never activates when someone unnamed is still in the campaign after the removals", async () => {
      const { f } = await roleWithSixteen();
      f.state.campaignLeads.push({ id: "lead-late", email: "late@x.test" });
      const fetch = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const response = await fetch(input, init);
        // A person added while the send was being prepared.
        if (init?.method === "DELETE" && String(input).endsWith("lead-14"))
          f.state.campaignLeads.push({ id: "lead-new", email: "new@x.test" });
        return response;
      });
      const events = await f.run("activate_campaign", { recipients: ["abe@x.test"] });
      expect((events[0] as { message: string }).message).toMatch(/people changed/);
      expect(sends(f)).toEqual([]);
    });

    it("refuses a name that matches nobody or more than one person, before changing anything", async () => {
      const { f } = await roleWithSixteen();
      f.state.campaignLeads.push({ id: "lead-abe-2", email: "abe2@x.test", first_name: "Abe" });
      const events = await f.run("activate_campaign", { recipients: ["Abe", "Nobody"] });
      expect((events[0] as { message: string }).message).toMatch(/Abe, Nobody/);
      expect(
        f.state.requests.filter((r) => r.method !== "GET" && r.path !== "/api/v2/leads/list"),
      ).toEqual([]);
    });

    it("resumes a paused campaign for the named person with the emailed people's follow-ups on the card", async () => {
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 2;
      // A follow-up is left for those it emailed, so resuming would email them again.
      f.state.campaign.sequences = [
        {
          steps: [
            { delay: 0, variants: [{ subject: "Hi", body: "<p>Hello</p>" }] },
            { delay: 4, variants: [{ subject: "", body: "<p>Following up</p>" }] },
          ],
        },
      ];
      for (const lead of f.state.campaignLeads.slice(1))
        Object.assign(lead, { timestamp_last_contact: "2026-11-14T05:55:34.180Z" });
      const emailed = f.state.campaignLeads.slice(1).map((lead) => lead.email);
      const out = f.result(await f.run("activate_campaign", { recipients: ["abe@x.test"] }));
      expect(out).toMatchObject({ activated: true, recipients: ["abe@x.test", ...emailed] });
      expect(f.state.requests.some((r) => r.method === "DELETE")).toBe(false);
    });

    it("takes never-emailed people nobody named out of a paused campaign, then resumes it", async () => {
      // Sim 11-14: a mistyped address in a paused campaign blocked every send to the two people
      // the recruiter named, and nothing could take it out.
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 2;
      const out = f.result(await f.run("activate_campaign", { recipients: ["abe@x.test"] }));
      expect(out).toMatchObject({ activated: true, recipients: ["abe@x.test"] });
      expect(f.state.campaignLeads.map((lead) => lead.email)).toEqual(["abe@x.test"]);
      expect(sends(f).map((r) => r.path)).toEqual([`/api/v2/campaigns/${CAMPAIGN}/activate`]);
    });

    it("resumes a one-email campaign for the named people when everyone else was already emailed", async () => {
      // Sim 11-14: a finished role campaign got two new people, and the send was refused as
      // "would also email" the two it had already emailed, who have no step left.
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 2;
      f.state.campaign.sequences = [
        {
          steps: [{ type: "email", delay: 0, variants: [{ subject: "Hi", body: "<p>Hello</p>" }] }],
        },
      ];
      for (const lead of f.state.campaignLeads.slice(1))
        Object.assign(lead, { timestamp_last_contact: "2026-11-14T05:55:34.180Z" });
      const out = f.result(await f.run("activate_campaign", { recipients: ["abe@x.test"] }));
      expect(out).toMatchObject({ recipients: ["abe@x.test"] });
      expect(f.state.requests.some((r) => r.method === "DELETE")).toBe(false);
      expect(sends(f).map((r) => r.path)).toEqual([`/api/v2/campaigns/${CAMPAIGN}/activate`]);
    });

    it("pauses a finished campaign before adding new people to it, emailing nobody", async () => {
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 3;
      await f.run("add_shortlist_leads", {
        candidates: [{ candidate_key: "zoe", email: "zoe@x.test", first_name: "Zoe" }],
      });
      const writes = f.state.requests
        .filter((r) => r.method !== "GET" && !r.path.endsWith("/leads/list"))
        .map((r) => `${r.method} ${r.path}`);
      expect(writes).toEqual([
        `POST /api/v2/campaigns/${CAMPAIGN}/pause`,
        "POST /api/v2/leads/add",
      ]);
    });

    it("adds only the named people to a campaign that is already sending", async () => {
      const { f, binding } = await roleWithSixteen();
      f.state.campaign.status = 1;
      const ready = f.result(
        await f.run("add_shortlist_leads", {
          candidates: [
            {
              candidate_key: "abe-new",
              email: "abe.new@x.test",
              first_name: "Abe",
              company_name: "Acme",
              email_type: "work",
            },
            { candidate_key: "zoe", email: "zoe@x.test", first_name: "Zoe" },
          ],
        }),
      );
      // Adding them to a sending campaign would email them at once, so nothing is added yet.
      expect(ready).toMatchObject({ added: [], readyToSend: ["abe-new", "zoe"] });
      expect(sends(f)).toEqual([]);
      const out = f.result(await f.run("activate_campaign", { recipients: ["abe.new@x.test"] }));
      expect(sends(f)).toEqual([
        {
          method: "POST",
          path: "/api/v2/leads/add",
          body: {
            campaign_id: CAMPAIGN,
            skip_if_in_workspace: false,
            leads: [
              {
                email: "abe.new@x.test",
                first_name: "Abe",
                company_name: "Acme",
              },
            ],
          },
        },
      ]);
      expect(out).toMatchObject({
        queued: true,
        recipients: ["abe.new@x.test"],
        notEmailedYet: ["abe.new@x.test"],
      });
      expect(f.state.requests.some((r) => r.method === "DELETE")).toBe(false);
      const saved = binding.state as { leads: object; staged: object };
      expect(saved.leads).toHaveProperty("abe-new", {
        leadId: "lead-abe.new@x.test",
        email: "abe.new@x.test",
        emailType: "work",
      });
      expect(Object.keys(saved.staged)).toEqual(["zoe"]);
    });

    it("refuses a named person who is already in the sending campaign", async () => {
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 1;
      const events = await f.run("activate_campaign", { recipients: ["abe@x.test"] });
      expect((events[0] as { message: string }).message).toMatch(
        /Already waiting to be emailed from this role: .*Nothing failed\. .*send_now/,
      );
      expect(sends(f)).toEqual([]);
    });

    it("emails a person added after the role's emails went out, past people whose emails are done", async () => {
      // Stage 12-19: the role added one test contact to a role whose campaign had finished, and
      // every send to him was refused because others had been emailed.
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 3;
      f.state.campaign.sequences = [
        {
          steps: [
            { delay: 0, variants: [{ subject: "Hi", body: "<p>Hello</p>" }] },
            { delay: 4, variants: [{ subject: "", body: "<p>Following up</p>" }] },
          ],
        },
      ];
      for (const lead of f.state.campaignLeads)
        Object.assign(lead, { timestamp_last_contact: "2026-12-18T15:00:00Z", status: 3 });
      await f.run("add_shortlist_leads", {
        candidates: [{ candidate_key: "adam", email: "adam@x.test", first_name: "Adam" }],
      });
      const out = f.result(await f.run("activate_campaign", { recipients: ["adam@x.test"] }));
      expect(out).toMatchObject({ recipients: ["adam@x.test"] });
    });

    // Fri 2026-11-13 00:30 in Chicago: outside weekday 9-5, as when a recruiter confirms at night.
    const NIGHT = new Date("2026-11-13T06:30:00Z");
    const WEEKDAYS_9_TO_5 = {
      schedules: [
        {
          name: "Weekdays",
          timing: { from: "09:00", to: "17:00" },
          days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
          timezone: "America/Chicago",
        },
      ],
    };

    it("says a named person already queued in the sending campaign is waiting, not refused", async () => {
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 1;
      f.state.campaignLeads[1]!.timestamp_last_contact = "2026-11-12T15:00:00Z";
      const events = await f.run("activate_campaign", {
        recipients: ["abe@x.test", f.state.campaignLeads[1]!.email],
      });
      const message = (events[0] as { message: string }).message;
      expect(message).toMatch(/Already emailed from this role: /);
      expect(message).toMatch(/Already waiting to be emailed from this role: Abe/);
      expect(sends(f)).toEqual([]);
    });

    it.each(["09:00–17:00", "09:00–20:00"])(
      "saves %s Pacific hours together with a person's own email",
      async (range) => {
        const { f, binding } = await roleWithSixteen();
        const hours =
          range === "09:00–17:00"
            ? "weekdays_9_to_5"
            : {
                timing: { from: "09:00", to: "20:00" },
                days: WEEKDAYS_9_TO_5.schedules[0]!.days,
              };
        const saved = f.result(
          await f.run("ensure_role_campaign", {
            steps: [{ subject: "Hello Abe", body: "Abe, interested?" }],
            recipients: ["abe@x.test"],
            send_hours: hours,
            timezone: "America/Los_Angeles",
          }),
        );
        expect(saved).toMatchObject({ ownEmailSavedFor: ["abe@x.test"], sendHours: hours });
        expect(binding.state.sendHours).toEqual(hours);
        expect(f.state.campaign.campaign_schedule).toMatchObject({
          schedules: [
            {
              timing: { from: "10:00", to: range === "09:00–17:00" ? "18:00" : "21:00" },
              timezone: "America/Boise",
            },
          ],
        });
        expect(sends(f)).toEqual([]);
      },
    );

    it.each(["17:00", "20:00"])(
      "keeps an existing window ending at %s on ordinary approval",
      async (to) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(NIGHT);
        try {
          const { f } = await roleWithSixteen();
          f.state.campaign.status = 1;
          const savedWindow = {
            schedules: [{ ...WEEKDAYS_9_TO_5.schedules[0]!, timing: { from: "09:00", to } }],
          };
          f.state.campaign.campaign_schedule = savedWindow;
          await f.run("add_shortlist_leads", {
            candidates: [{ candidate_key: "nick", email: "nick@x.test", first_name: "Nick" }],
          });
          f.state.requests.length = 0;
          const out = f.result(await f.run("activate_campaign", { recipients: ["nick@x.test"] }));
          expect(f.state.campaign.campaign_schedule).toEqual(savedWindow);
          expect(f.state.requests.some((r) => r.path.endsWith("/pause"))).toBe(false);
          expect(out).toMatchObject({ queued: true, firstEmailAt: "2026-11-13T15:00:00.000Z" });
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("keeps business hours the recruiter asked for and says when the first email goes out", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NIGHT);
      try {
        const { f } = await roleWithSixteen();
        await f.run("ensure_role_campaign", { send_hours: "weekdays_9_to_5" });
        f.state.campaign.status = 1;
        await f.run("add_shortlist_leads", {
          candidates: [{ candidate_key: "nick", email: "nick@x.test", first_name: "Nick" }],
        });
        f.state.requests.length = 0;
        const out = f.result(await f.run("activate_campaign", { recipients: ["nick@x.test"] }));
        expect(f.state.requests.some((r) => r.path.endsWith("/pause"))).toBe(false);
        expect(out).toMatchObject({
          queued: true,
          firstEmailAt: "2026-11-13T15:00:00.000Z",
          state: expect.stringContaining("first email goes out Fri Nov 13 09:00 America/Chicago"),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("hours saved while a send-now still waits leave it going now, then apply", async () => {
      // Stage 12-20: approved "now", then weekday hours for the follow-ups moved both first emails
      // to Monday. The hours now wait for the emails sent now (send-now-hours.ts).
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NIGHT);
      try {
        const { f } = await roleWithSixteen();
        await f.run("ensure_role_campaign", { send_hours: "weekdays_9_to_5" });
        f.state.campaign.status = 1;
        for (const lead of f.state.campaignLeads.slice(1))
          lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
        await f.run("activate_campaign", { send_now: true });
        const open = structuredClone(f.state.campaign.campaign_schedule);
        f.state.requests.length = 0;
        const held = f.result(await f.run("ensure_role_campaign", { send_hours: "weekdays_9_to_5" }));
        expect(held).toMatchObject({ hoursStartAfterSentNow: ["abe@x.test"] });
        expect(f.state.campaign.campaign_schedule).toEqual(open);
        expect(f.state.requests.some((r) => r.method === "PATCH")).toBe(false);
        // Once Abe has been emailed, the next write applies the held hours.
        f.state.campaignLeads[0]!.timestamp_last_contact = "2026-11-13T07:00:00Z";
        await f.run("ensure_role_campaign", {});
        expect(f.state.campaign.campaign_schedule).not.toEqual(open);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a send-now keeps the role's hours for afterwards, with no new hours asked", async () => {
      // op-set 12-20: after a send-now the schedule stayed open to any time, so the role's
      // weekday hours no longer held its follow-ups.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NIGHT);
      try {
        const { f } = await roleWithSixteen();
        await f.run("ensure_role_campaign", { send_hours: "weekdays_9_to_5" });
        const weekdays = structuredClone(f.state.campaign.campaign_schedule);
        f.state.campaign.status = 1;
        for (const lead of f.state.campaignLeads.slice(1))
          lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
        await f.run("activate_campaign", { send_now: true });
        expect(f.state.campaign.campaign_schedule).not.toEqual(weekdays);
        const read = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
        expect(read).toHaveProperty("sendScheduleOnceSentNowHaveGone");
        f.state.campaignLeads[0]!.timestamp_last_contact = "2026-11-13T07:00:00Z";
        await f.run("ensure_role_campaign", {});
        expect(f.state.campaign.campaign_schedule).toEqual(weekdays);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sends the people queued for later hours now when the recruiter asks", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NIGHT);
      try {
        const { f } = await roleWithSixteen();
        await f.run("ensure_role_campaign", { send_hours: "weekdays_9_to_5" });
        f.state.campaign.status = 1;
        for (const lead of f.state.campaignLeads.slice(1))
          lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
        const read = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
        expect(read).toMatchObject({
          notEmailedYet: ["abe@x.test"],
          firstEmailGoesOut: "Fri Nov 13 09:00 America/Chicago",
          state: expect.stringContaining("waiting for the sending hours"),
        });
        expect(read.emailed).toHaveLength(f.state.campaignLeads.length - 1);
        expect(Object.values(read.emailedAt as object)).toContain("2026-11-12T15:00:00Z");
        f.state.requests.length = 0;
        const out = f.result(await f.run("activate_campaign", { send_now: true }));
        expect(
          f.state.requests
            .filter((r) => r.method !== "GET" && !r.path.endsWith("/leads/list"))
            .map((r) => `${r.method} ${r.path}`),
        ).toEqual([
          `POST /api/v2/campaigns/${CAMPAIGN}/pause`,
          `PATCH /api/v2/campaigns/${CAMPAIGN}`,
          `POST /api/v2/campaigns/${CAMPAIGN}/activate`,
        ]);
        expect(out).toMatchObject({
          sendingNow: true,
          recipients: ["abe@x.test"],
          state: expect.stringContaining("not sent yet"),
        });
        // 11-13 staging: a check of the role's other campaign found nobody emailed and took the
        // queued answer back; the result names this campaign and says 0 means still queued.
        expect(out).toMatchObject({
          campaignId: CAMPAIGN,
          emailed: [],
          notEmailedYet: ["abe@x.test"],
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("says a send cannot leave when the mail service counts no sending mailbox", async () => {
      // Staging 11-20: new sends from a mailbox the service did not count ("0 of 0") were still
      // told "out within about 61 minutes".
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 1;
      await f.run("add_shortlist_leads", {
        candidates: [{ candidate_key: "nick", email: "nick@x.test", first_name: "Nick" }],
      });
      f.state.sendingStatus = {
        summary: {
          status: "no_accounts_available",
          status_message: "No sending accounts available",
        },
      };
      const out = f.result(await f.run("activate_campaign", { recipients: ["nick@x.test"] }));
      expect(out).toMatchObject({
        mailServiceSays: { status: "no_accounts_available" },
        state: expect.stringContaining("cannot send until it is fixed"),
      });
      expect(out.state).not.toMatch(/minutes/);
    });

    it("reads the mailbox after a draft starts, so a first send from a broken mailbox is not on its way", async () => {
      // Audit 11-26: the sending status was read before the draft started, when the mail service
      // reports only "draft", so the first send from a mailbox it could not use was "on its way".
      const { f } = await roleWithSixteen();
      f.state.sendingStatus = (requests) =>
        requests.some((r) => r.method === "POST" && r.path.endsWith("/activate"))
          ? {
              summary: {
                status: "no_accounts_available",
                status_message: "No sending accounts available",
              },
            }
          : { summary: { status: "campaign_draft", status_message: "Draft" } };
      const out = f.result(await f.run("activate_campaign", { recipients: ["Abe Stone"] }));
      expect(out).toMatchObject({
        activated: true,
        delivery: "held",
        mailServiceSays: { status: "no_accounts_available" },
        state: expect.stringContaining("cannot send until it is fixed"),
      });
      expect(out.state).not.toContain("their email is on its way");
    });

    it("never calls a started send on its way while the mail service still reports it not running", async () => {
      const { f } = await roleWithSixteen();
      f.state.sendingStatus = {
        summary: { status: "campaign_paused", status_message: "Campaign is paused" },
      };
      const out = f.result(await f.run("activate_campaign", { recipients: ["Abe Stone"] }));
      expect(out).toMatchObject({
        delivery: "held",
        mailServiceSays: { status: "campaign_paused" },
      });
      expect(out.state).not.toContain("their email is on its way");
    });

    it("says why the mail service is holding a confirmed send instead of promising an hour", async () => {
      // Staging 11-20: three confirmed one-person sends sat unsent over two hours after "within
      // about 60 minutes at the latest".
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 1;
      f.state.campaign.campaign_schedule = {
        schedules: [
          {
            ...WEEKDAYS_9_TO_5.schedules[0],
            name: "Any time",
            timing: { from: "00:00", to: "23:59" },
            days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((day) => [String(day), true])),
          },
        ],
      };
      for (const lead of f.state.campaignLeads.slice(1))
        lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
      f.state.campaign.email_list = ["sender@x.test"];
      f.state.sendingStatus = {
        diagnostics: {
          status: "account_daily_limit_met",
          next_open_at: null,
          accounts_summary: {
            total_connected: 1,
            available: 0,
            unavailable: { daily_limit_hit: 1, disconnected: 0 },
          },
        },
        summary: {
          status: "account_daily_limit_met",
          status_message: "All sending accounts reached their daily limit",
          issue_started_at: "2026-11-20T19:30:00Z",
        },
      };
      const read = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
      expect(read).toMatchObject({
        notEmailedYet: ["abe@x.test"],
        mailServiceSays: { status: "account_daily_limit_met" },
        state: expect.stringContaining(
          "All sending accounts reached their daily limit (0 of 1 sending mailboxes available; 1 daily limit hit)",
        ),
      });
      expect(read.state).not.toMatch(/within|since/);
      expect(read.state).toContain("it sends from sender@x.test");
      f.state.sendingStatus = {
        summary: { status: "waiting_for_leads", status_message: "No leads are ready" },
      };
      const sending = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
      expect(sending).not.toHaveProperty("mailServiceSays");
      expect(sending.state).toMatch(/going out now/);
    });

    it("says people queued inside the sending hours are going out, and a send-now sends them one a minute", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NIGHT);
      try {
        const { f } = await roleWithSixteen();
        f.state.campaign.status = 1;
        f.state.campaign.email_gap = 10;
        f.state.campaign.campaign_schedule = {
          schedules: [
            {
              ...WEEKDAYS_9_TO_5.schedules[0],
              name: "Any time",
              timing: { from: "00:00", to: "23:59" },
              days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((day) => [String(day), true])),
            },
          ],
        };
        for (const lead of f.state.campaignLeads.slice(2))
          lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
        const read = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
        expect(read).toMatchObject({
          firstEmailGoesOut: "now",
          state: expect.stringMatching(
            /all 2 should be out within about \d+ minutes from now at the latest\.$/,
          ),
        });
        f.state.requests.length = 0;
        const out = f.result(await f.run("activate_campaign", { send_now: true }));
        const writes = f.state.requests.filter(
          (r) => r.method !== "GET" && !r.path.endsWith("/leads/list"),
        );
        // Only the gap between emails changes; the hours already allow sending.
        expect(writes.map((r) => `${r.method} ${r.path}`)).toEqual([
          `POST /api/v2/campaigns/${CAMPAIGN}/pause`,
          `PATCH /api/v2/campaigns/${CAMPAIGN}`,
          `POST /api/v2/campaigns/${CAMPAIGN}/activate`,
        ]);
        expect(writes[1]!.body).toEqual({ email_gap: 1, random_wait_max: 1 });
        expect(out).toMatchObject({
          sendingNow: true,
          recipients: ["abe@x.test", "p0@x.test"],
          state: expect.stringMatching(
            /all 2 should be out within about \d+ minutes from now at the latest/,
          ),
        });
        f.state.requests.length = 0;
        const again = await f.run("activate_campaign", { send_now: true });
        expect((again[0] as { message: string }).message).toMatch(
          /Already sending as fast as the mail service allows: .*nobody is emailed twice/,
        );
        expect(
          f.state.requests.filter((r) => r.method !== "GET" && !r.path.endsWith("/leads/list")),
        ).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sends a campaign it paused for a send-now again when a later step fails", async () => {
      // 11-14 staging: after a confirmed send a campaign stayed paused and nothing went out.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NIGHT);
      try {
        const { f } = await roleWithSixteen();
        f.state.campaign.status = 1;
        f.state.campaign.email_gap = 10;
        for (const lead of f.state.campaignLeads.slice(2))
          lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
        f.state.requests.length = 0;
        f.state.failReadAfterPatch = true;
        await f.run("activate_campaign", { send_now: true });
        const writes = f.state.requests
          .filter((r) => r.method !== "GET" && !r.path.endsWith("/leads/list"))
          .map((r) => `${r.method} ${r.path}`);
        expect(writes[0]).toBe(`POST /api/v2/campaigns/${CAMPAIGN}/pause`);
        expect(writes.at(-1)).toBe(`POST /api/v2/campaigns/${CAMPAIGN}/activate`);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the same send-by time on every check, counted from when people were queued", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NIGHT);
      try {
        const { f } = await roleWithSixteen();
        f.state.campaign.status = 1;
        f.state.campaign.email_gap = 10;
        f.state.campaign.campaign_schedule = {
          schedules: [
            {
              ...WEEKDAYS_9_TO_5.schedules[0],
              name: "Any time",
              timing: { from: "00:00", to: "23:59" },
              days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((day) => [String(day), true])),
            },
          ],
        };
        for (const lead of f.state.campaignLeads.slice(2))
          lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
        for (const lead of f.state.campaignLeads.slice(0, 2))
          lead.timestamp_created = "2026-11-13T06:10:00Z";
        // 11-13 staging: each check counted the hour from the check, so the time kept slipping.
        const first = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
        expect(first).toMatchObject({ state: expect.stringContaining("about 5 minutes from now") });
        vi.setSystemTime(new Date(NIGHT.getTime() + 3 * 60_000));
        const later = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
        expect(later).toMatchObject({ state: expect.stringContaining("about 2 minutes from now") });
        vi.setSystemTime(new Date(NIGHT.getTime() + 90 * 60_000));
        const late = f.result(await f.run("get_campaign", { campaign_id: CAMPAIGN }));
        expect(late).toMatchObject({
          state: expect.stringMatching(
            /since 00:10 .*longer than its usual 15 minutes; nothing failed/,
          ),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("says a send outside a role has no campaign", async () => {
      const { f } = await roleWithSixteen();
      f.state.activeRoleId = null;
      const events = await f.run("activate_campaign", { send_now: true });
      expect((events[0] as { message: string }).message).toMatch(
        /no linked role and no campaign_id was given/,
      );
      expect(f.state.requests.filter((r) => r.method !== "GET")).toEqual([]);
    });

    it("refuses a send-now when nobody is queued, touching nothing", async () => {
      const { f } = await roleWithSixteen();
      f.state.campaign.status = 1;
      for (const lead of f.state.campaignLeads)
        lead.timestamp_last_contact = "2026-11-12T15:00:00Z";
      const events = await f.run("activate_campaign", { send_now: true });
      expect((events[0] as { message: string }).message).toMatch(/already been emailed/);
      expect(
        f.state.requests.filter((r) => r.method !== "GET" && !r.path.endsWith("/leads/list")),
      ).toEqual([]);
    });

    describe("one person's own first email", () => {
      const OWN = {
        subject: "Abe, a founding search role",
        body: "Hi Abe,\n\nYour ranking work at Acme stood out.",
      };
      const OWN_VARIABLES = {
        rk_subject: OWN.subject,
        rk_body: "Hi Abe,<br /><br />Your ranking work at Acme stood out.",
      };
      const TEMPLATE = { subject: "{{rk_subject}}", body: "<p>{{rk_body}}</p>" };
      const patches = (f: ReturnType<typeof fixture>) =>
        f.state.requests.filter((r) => r.method === "PATCH");
      const saveForAbe = (f: ReturnType<typeof fixture>) =>
        f.run("ensure_role_campaign", { steps: [OWN], recipients: ["Abe Stone"] });

      it("saves it in that lead's variables and the role's email in everyone else's", async () => {
        const { f, binding } = await roleWithSixteen();
        f.state.campaign.sequences = [
          {
            steps: [
              { delay: 0, variants: [{ subject: "Hi", body: "<p>Hi {{firstName}}</p>" }] },
              { delay: 4, variants: [{ subject: "", body: "<p>Following up</p>" }] },
            ],
          },
        ];
        const out = f.result(await saveForAbe(f));
        expect(out).toMatchObject({ ownEmailSavedFor: ["abe@x.test"] });
        const writes = patches(f);
        expect(writes[0]).toEqual({
          method: "PATCH",
          path: "/api/v2/leads/lead-abe",
          body: { custom_variables: OWN_VARIABLES },
        });
        // Everyone else gets the role's email, its lead variables filled in for them.
        expect(writes[1]).toEqual({
          method: "PATCH",
          path: "/api/v2/leads/lead-0",
          body: { custom_variables: { rk_subject: "Hi", rk_body: "Hi P0" } },
        });
        // Only after every lead has its email does the first step read the variables.
        expect(writes.at(-1)).toMatchObject({
          path: `/api/v2/campaigns/${CAMPAIGN}`,
          body: {
            sequences: [
              {
                steps: [
                  { delay: 0, variants: [TEMPLATE] },
                  { delay: 4, variants: [{ subject: "", body: "<p>Following up</p>" }] },
                ],
              },
            ],
          },
        });
        expect(writes).toHaveLength(17);
        expect(binding.state).toMatchObject({
          roleEmail: { subject: "Hi", body: "<p>Hi {{firstName}}</p>" },
          drafts: { "abe@x.test": OWN },
        });
        // The send is #481's named-recipient path: only Abe stays in the draft and gets it.
        const sent = f.result(await f.run("activate_campaign", { recipients: ["Abe Stone"] }));
        expect(sent).toMatchObject({ activated: true, recipients: ["abe@x.test"] });
        expect(f.state.campaignLeads).toEqual([
          expect.objectContaining({ email: "abe@x.test", payload: OWN_VARIABLES }),
        ]);
      });

      it("reads the role's email back as editable on the page once a person has their own", async () => {
        // Stage 12-18: the role's Email drafts page was read-only and showed the provider's fields.
        const { f } = await roleWithSixteen();
        await saveForAbe(f);
        f.state.campaign.status = 1;
        const draft = f.result(await f.run("get_role_draft", { role_id: "role-1" })) as {
          campaign: { editable: boolean; steps: { subject: string; body: string }[] };
        };
        expect(draft.campaign.editable).toBe(true);
        expect(draft.campaign.steps[0]).toMatchObject({ subject: "Hi", body: "Hello" });
        // The page shows the emails as the role's first named person gets them, with no address.
        expect((draft as { example?: unknown }).example).toEqual({ first_name: "Abe", last_name: "Stone" });
      });

      it("sends the saved email the card showed when the mail service still holds an older one", async () => {
        // Gate deb21fb1, stop-after-approve: the card was read from the mail service seconds
        // after a save and the check at approval read it again; three approved cards sent nothing.
        const { f } = await roleWithSixteen();
        await saveForAbe(f);
        const abe = f.state.campaignLeads.find((lead) => lead.email === "abe@x.test")!;
        abe.payload = { rk_subject: "Hi", rk_body: "Hi Abe" };
        f.state.requests.length = 0;
        const sent = f.result(await f.run("activate_campaign", { recipients: ["Abe Stone"] }));
        expect(sent).toMatchObject({ activated: true, recipients: ["abe@x.test"] });
        const write = f.state.requests.findIndex(
          (r) => r.method === "PATCH" && r.path === "/api/v2/leads/lead-abe",
        );
        expect(f.state.requests[write]?.body).toEqual({ custom_variables: OWN_VARIABLES });
        const activate = f.state.requests.findIndex((r) => r.path.endsWith("/activate"));
        expect(write).toBeGreaterThan(-1);
        expect(write).toBeLessThan(activate);
      });

      it("saves one email for each named person when written as one step each", async () => {
        // Gate 426d09b9, stop-after-approve: two people's emails in one save were refused, Kruit
        // saved only Noah's, and the card left Ada out though the recruiter named both.
        const { f, binding } = await roleWithSixteen();
        const P0 = { subject: "P0, a data role", body: "Hi P0,\n\nA role in Seattle." };
        const out = f.result(
          await f.run("ensure_role_campaign", {
            steps: [OWN, P0],
            recipients: ["Abe Stone", "p0@x.test"],
          }),
        );
        expect(out).toMatchObject({ ownEmailSavedFor: ["abe@x.test", "p0@x.test"] });
        expect(binding.state).toMatchObject({ drafts: { "abe@x.test": OWN, "p0@x.test": P0 } });
      });

      it("fills {{firstName}} for each person when one email is saved for several", async () => {
        const { f, binding } = await roleWithSixteen();
        const out = f.result(
          await f.run("ensure_role_campaign", {
            steps: [{ subject: "A data role", body: "Hi {{firstName}},\n\nA role in Seattle." }],
            recipients: ["abe@x.test", "p0@x.test"],
          }),
        );
        expect(out).toMatchObject({ ownEmailSavedFor: ["abe@x.test", "p0@x.test"] });
        expect(binding.state).toMatchObject({
          drafts: {
            "abe@x.test": { subject: "A data role", body: "Hi Abe,\n\nA role in Seattle." },
            "p0@x.test": { subject: "A data role", body: "Hi P0,\n\nA role in Seattle." },
          },
        });
      });

      it("saving the same email again once it is sending changes nothing", async () => {
        const { f } = await roleWithSixteen();
        await saveForAbe(f);
        f.state.campaign.status = 1;
        f.state.requests.length = 0;
        const out = f.result(await saveForAbe(f));
        expect(out).toMatchObject({ ownEmailSavedFor: ["abe@x.test"], unchanged: true });
        expect(patches(f)).toEqual([]);
      });

      it("keeps their own email when the role's email is saved again", async () => {
        const { f } = await roleWithSixteen();
        await saveForAbe(f);
        f.state.requests.length = 0;
        await f.run("ensure_role_campaign", {
          steps: [{ subject: "Founding role", body: "Hi {{firstName}},\n\nNew copy" }],
        });
        expect(JSON.stringify(f.state.campaign.sequences)).toContain("{{rk_body}}");
        const leadWrites = patches(f).filter((r) => r.path.startsWith("/api/v2/leads/"));
        expect(leadWrites.map((r) => r.path)).not.toContain("/api/v2/leads/lead-abe");
        expect(leadWrites[0]).toEqual({
          method: "PATCH",
          path: "/api/v2/leads/lead-0",
          body: {
            custom_variables: {
              rk_subject: "Founding role",
              rk_body: "Hi P0,<br /><br />New copy",
            },
          },
        });
        expect(f.state.campaignLeads[0]!.payload).toEqual(OWN_VARIABLES);
      });

      it("saves a follow-up as only one person's own and keeps it through a role-wide change", async () => {
        // Stage 12-20: "add a line to Ethan's and Ada's follow-up, nobody else's" could not be done.
        const { f } = await roleWithSixteen();
        f.state.campaign.sequences = [
          {
            steps: [
              { delay: 3, variants: [{ subject: "Hi", body: "<p>Hi {{firstName}}</p>" }] },
              { delay: 0, variants: [{ subject: "", body: "<p>Following up</p>" }] },
            ],
          },
        ];
        const events = await f.run("ensure_role_campaign", {
          steps: [{ subject: "Re: Hi", body: "Following up, {{firstName}}. Two remote days a week." }],
          recipients: ["Abe Stone"],
          step_number: 2,
        });
        const out = f.result(events);
        expect(out).toMatchObject({ ownEmailSavedFor: ["abe@x.test"], step: 2 });
        const leadWrites = patches(f).filter((r) => r.path.startsWith("/api/v2/leads/"));
        expect(leadWrites[0]!.body).toEqual({
          custom_variables: { rk_body_2: "Following up, Abe. Two remote days a week." },
        });
        expect(leadWrites[1]!.body).toEqual({ custom_variables: { rk_body_2: "Following up" } });
        expect(JSON.stringify(f.state.campaign.sequences)).toContain("{{rk_body_2}}");
        // A role-wide change keeps Abe's own follow-up and gives everyone else the new one.
        f.state.requests.length = 0;
        await f.run("ensure_role_campaign", {
          steps: [
            { subject: "Hi", body: "Hi {{firstName}}" },
            { subject: "", body: "Checking in", delay_days: 3 },
          ],
        });
        expect(JSON.stringify(f.state.campaign.sequences)).toContain("{{rk_body_2}}");
        const after = patches(f).filter((r) => r.path.startsWith("/api/v2/leads/"));
        expect(after.find((r) => r.path === "/api/v2/leads/lead-abe")!.body).toEqual({
          custom_variables: { rk_body_2: "Following up, Abe. Two remote days a week." },
        });
        expect(after.find((r) => r.path === "/api/v2/leads/lead-0")!.body).toEqual({
          custom_variables: { rk_body_2: "Checking in" },
        });
        // The agent reads the step for what it is, never the variable.
        const read = f.result(await f.run("get_campaign", { campaign_id: f.state.campaign.id }));
        expect(JSON.stringify(read.sequences)).not.toContain("{{rk_body_2}}");
        // It reads the role's own text, which a role-wide save may copy back (op-set 12-20: a
        // label read there was saved as an email body), and who has their own.
        expect(JSON.stringify(read.sequences)).toContain("Checking in");
        expect(read.ownFollowUps).toEqual([{ email: "abe@x.test", emails: [2] }]);
      });

      it("gives a person their own follow-up subject where the role's follow-up has one", async () => {
        // op-set 12-20: Leo's own first email said remote, his follow-ups kept "Seattle (hybrid)".
        const { f } = await roleWithSixteen();
        f.state.campaign.sequences = [
          {
            steps: [
              { delay: 3, variants: [{ subject: "Hi", body: "<p>Hi {{firstName}}</p>" }] },
              { delay: 0, variants: [{ subject: "Last call: Hi", body: "<p>Last note</p>" }] },
            ],
          },
        ];
        f.result(await f.run("ensure_role_campaign", {
          steps: [{ subject: "Last call: Remote", body: "Last note, {{firstName}}. Fully remote." }],
          recipients: ["Abe Stone"],
          step_number: 2,
        }));
        const leadWrites = patches(f).filter((r) => r.path.startsWith("/api/v2/leads/"));
        expect(leadWrites[0]!.body).toEqual({
          custom_variables: { rk_body_2: "Last note, Abe. Fully remote.", rk_subject_2: "Last call: Remote" },
        });
        expect(leadWrites[1]!.body).toEqual({
          custom_variables: { rk_body_2: "Last note", rk_subject_2: "Last call: Hi" },
        });
        expect(JSON.stringify(f.state.campaign.sequences)).toContain("{{rk_subject_2}}");
        const read = f.result(await f.run("get_campaign", { campaign_id: f.state.campaign.id }));
        expect(JSON.stringify(read.sequences)).toContain("Last call: Hi");
        expect(JSON.stringify(read.sequences)).not.toContain("{{rk_subject_2}}");
      });

      it("adds a person waiting for a sending campaign with exactly their own email", async () => {
        const { f } = await roleWithSixteen();
        await saveForAbe(f);
        f.state.campaign.status = 1;
        await f.run("add_shortlist_leads", {
          candidates: [
            { candidate_key: "zoe", email: "zoe@x.test", first_name: "Zoe" },
            { candidate_key: "kai", email: "kai@x.test", first_name: "Kai" },
          ],
        });
        const zoe = { subject: "Zoe, a founding role", body: "Hi Zoe,\n\nA note just for you." };
        f.state.requests.length = 0;
        f.result(await f.run("ensure_role_campaign", { steps: [zoe], recipients: ["zoe@x.test"] }));
        // She is not in the sending campaign yet, so nothing is written there.
        expect(patches(f)).toEqual([]);
        await f.run("activate_campaign", { recipients: ["zoe@x.test"] });
        await f.run("activate_campaign", { recipients: ["kai@x.test"] });
        expect(sends(f).map((r) => (r.body as { leads: unknown[] }).leads)).toEqual([
          [
            {
              email: "zoe@x.test",
              first_name: "Zoe",
              custom_variables: {
                rk_subject: zoe.subject,
                rk_body: "Hi Zoe,<br /><br />A note just for you.",
              },
            },
          ],
          // Kai has no email of his own, so he gets the role's.
          [
            {
              email: "kai@x.test",
              first_name: "Kai",
              custom_variables: { rk_subject: "Hi", rk_body: "Hello" },
            },
          ],
        ]);
      });

      it("never sends to someone with no first email in their variables", async () => {
        const { f } = await roleWithSixteen();
        delete f.state.campaign.sequences;
        await saveForAbe(f);
        const events = await f.run("activate_campaign", {});
        expect((events[0] as { message: string }).message).toMatch(
          /No first email is saved for P0, P1/,
        );
        expect(sends(f)).toEqual([]);
      });

      it("saves it once the role's emails have gone out, everyone else's email unchanged", async () => {
        // Prod 12-18: asked to send one person their own first email in a role that had already
        // emailed someone, the save was refused and the role changed every unsent person's email.
        for (const emailed of [
          (f: ReturnType<typeof fixture>) => {
            f.state.campaign.status = 2;
          },
          (f: ReturnType<typeof fixture>) => {
            f.state.campaignLeads[3]!.timestamp_last_contact = "2026-10-28T22:27:50.954Z";
          },
        ]) {
          const { f, binding } = await roleWithSixteen();
          f.state.campaign.sequences = [
            { steps: [{ delay: 0, variants: [{ subject: "Hi", body: "<p>Hi {{firstName}}</p>" }] }] },
          ];
          emailed(f);
          const out = f.result(await saveForAbe(f));
          expect(out).toMatchObject({ ownEmailSavedFor: ["abe@x.test"] });
          const writes = patches(f);
          expect(writes[0]).toMatchObject({ path: "/api/v2/leads/lead-abe", body: { custom_variables: OWN_VARIABLES } });
          expect(writes[1]).toMatchObject({
            path: "/api/v2/leads/lead-0",
            body: { custom_variables: { rk_subject: "Hi", rk_body: "Hi P0" } },
          });
          expect(writes.at(-1)).toMatchObject({ path: `/api/v2/campaigns/${CAMPAIGN}` });
          expect(binding.state).toMatchObject({ drafts: { "abe@x.test": OWN } });
        }
        // Someone already emailed keeps what they were sent.
        const { f } = await roleWithSixteen();
        f.state.campaignLeads[0]!.timestamp_last_contact = "2026-10-28T22:27:50.954Z";
        const events = await saveForAbe(f);
        expect((events[0] as { message: string }).message).toMatch(/already getting this role's emails/);
        expect(patches(f)).toEqual([]);
      });

      it("refuses an unfillable variable, more than one step, or a person not yet added", async () => {
        const { f } = await roleWithSixteen();
        const message = async (args: Record<string, unknown>) =>
          ((await f.run("ensure_role_campaign", args))[0] as { message: string }).message;
        expect(
          await message({ steps: [{ subject: "Hi", body: "Hi {{title}}" }], recipients: ["Abe"] }),
        ).toContain("unsupported field. Use {{firstName}}, {{lastName}} or {{companyName}}");
        expect(
          await message({
            steps: [{ subject: "Hi", body: "Hi {{firstName}} {{lastName}}" }],
            recipients: ["abe@x.test", "p0@x.test"],
          }),
        ).toMatch(/No lastName is known for P0/);
        expect(await message({ steps: [OWN, OWN], recipients: ["Abe Stone"] })).toMatch(
          /pass one step: .*or one step per recipient/,
        );
        expect(await message({ steps: [OWN], recipients: ["nobody@x.test"] })).toMatch(
          /is not an address anyone wrote in this conversation/,
        );
        expect(patches(f)).toEqual([]);
      });

      const ZOE_PROFILE = "https://www.linkedin.com/in/zoe-q";
      const savedCandidate = (key: string, name: string) => ({
        candidateKey: key,
        occurrences: [{ name, company: "Acme", linkedinUrl: key }],
      });
      // Saved contact lookups, one row per person as the lookup projection holds them.
      const lookupOf = (people: { linkedin_url: string; address: string }[]) =>
        people.map(({ linkedin_url, address }) => ({
          linkedinUrl: linkedin_url,
          emails: [{ address, type: "work", status: "DELIVERABLE", provider: "a" }],
          lookups: [],
        }));

      it.each([false, true])("keeps each named draft with its own recipient when a contact is missing (individual=%s)", async (individual) => {
        const { f, binding } = await roleWithSixteen();
        const kim = "https://www.linkedin.com/in/kim";
        f.state.candidates = [savedCandidate(kim, "Kim Park"), savedCandidate(ZOE_PROFILE, "Zoe Quinn")];
        f.state.lookups = lookupOf([{ linkedin_url: ZOE_PROFILE, address: "zoe@x.test" }]);
        const zoe = { subject: "Growth", body: "A role for you." };
        const steps = individual ? [{ subject: "Different role", body: "Just for Kim." }, zoe] : [zoe];
        const events = await f.run("ensure_role_campaign", { steps, recipients: ["Kim Park", "Zoe Quinn"] });
        expect(events[0]).toMatchObject({ type: "result" });
        expect(f.result(events)).toMatchObject({
          ownEmailSavedFor: ["zoe@x.test"],
          keptForSendCard: ["zoe@x.test"],
          skippedMissingEmail: [kim],
          missingEmailNames: ["Kim Park"],
        });
        expect(binding.state).toMatchObject({ drafts: { "zoe@x.test": zoe } });
        expect(f.state.requests.filter((r) => r.path === "/api/v2/leads/add")).toEqual([]);
      });

      it("keeps a saved candidate not in the campaign yet for the send card, then saves", async () => {
        const { f, binding } = await roleWithSixteen();
        f.state.addToCampaign = true;
        f.state.candidates = [savedCandidate(ZOE_PROFILE, "Zoe Quinn")];
        f.state.lookups = lookupOf([{ linkedin_url: ZOE_PROFILE, address: "zoe@x.test" }]);
        const zoe = { subject: "Zoe, a founding role", body: "Hi Zoe,\n\nA note just for you." };
        const out = f.result(
          await f.run("ensure_role_campaign", { steps: [zoe], recipients: ["Zoe Quinn"] }),
        );
        expect(out).toMatchObject({
          ownEmailSavedFor: ["zoe@x.test"],
          keptForSendCard: ["zoe@x.test"],
        });
        // Stage 12-20: saving their email added them to the sending, and a cancelled card left
        // them there. Only the confirmed send that names them adds them.
        expect(f.state.requests.filter((r) => r.path === "/api/v2/leads/add")).toEqual([]);
        expect(binding.state).toMatchObject({
          staged: { [ZOE_PROFILE]: { email: "zoe@x.test", first_name: "Zoe", last_name: "Quinn" } },
          drafts: { "zoe@x.test": zoe },
        });
        expect((binding.state as { leads: object }).leads).not.toHaveProperty(ZOE_PROFILE);
        f.result(await f.run("activate_campaign", { recipients: ["Zoe Quinn"] }));
        expect(f.state.requests.filter((r) => r.path === "/api/v2/leads/add")).toEqual([
          expect.objectContaining({
            body: expect.objectContaining({
              leads: [
                expect.objectContaining({
                  email: "zoe@x.test",
                  first_name: "Zoe",
                  last_name: "Quinn",
                  company_name: "Acme",
                }),
              ],
            }),
          }),
        ]);
        expect(binding.state).toMatchObject({ leads: { [ZOE_PROFILE]: { email: "zoe@x.test" } } });
        // A sending campaign keeps the person ready instead of emailing them on add.
        const sending = await roleWithSixteen();
        sending.f.state.campaign.status = 1;
        sending.f.state.candidates = [savedCandidate(ZOE_PROFILE, "Zoe Quinn")];
        sending.f.state.lookups = f.state.lookups;
        await sending.f.run("ensure_role_campaign", { steps: [zoe], recipients: ["zoe@x.test"] });
        expect(sends(sending.f)).toEqual([]);
        expect(Object.keys((sending.binding.state as { staged: object }).staged)).toEqual([
          ZOE_PROFILE,
        ]);
      });

      it("sends to an email the recruiter typed for someone who is not a candidate", async () => {
        const { f, binding } = await roleWithSixteen();
        f.state.addToCampaign = true;
        f.state.candidates = [];
        f.state.lookups = [];
        f.state.typed = ["Please email Noah at Noah@X.test about the data role"];
        const note = { subject: "A data role", body: "Hi Noah,\n\nA note just for you." };
        const out = f.result(
          await f.run("ensure_role_campaign", { steps: [note], recipients: ["Noah@X.test"] }),
        );
        expect(out).toMatchObject({
          ownEmailSavedFor: ["noah@x.test"],
          keptForSendCard: ["noah@x.test"],
        });
        expect(f.state.requests.filter((r) => r.path === "/api/v2/leads/add")).toEqual([]);
        expect(binding.state).toMatchObject({
          staged: { "email:noah@x.test": { email: "noah@x.test" } },
          drafts: { "noah@x.test": note },
        });
        // Nothing goes out until the send card is confirmed.
        expect(f.state.requests.filter((r) => r.path.endsWith("/activate"))).toEqual([]);
      });

      it("takes a person's name written beside their address for {{firstName}}", async () => {
        const { f, binding } = await roleWithSixteen();
        f.state.addToCampaign = true;
        f.state.candidates = [];
        f.state.lookups = [];
        f.state.typed = ["Noah Liu noah@x.test 和 Ada Chen ada@x.test，帮我发"];
        const note = { subject: "A data role", body: "Hi {{firstName}},\n\nA note just for you." };
        const out = f.result(
          await f.run("ensure_role_campaign", {
            steps: [note],
            recipients: ["Noah Liu <noah@x.test>", '"Ada Chen" <ada@x.test>'],
          }),
        );
        expect(out).toMatchObject({ ownEmailSavedFor: ["noah@x.test", "ada@x.test"] });
        expect(binding.state).toMatchObject({
          drafts: {
            "noah@x.test": { body: "Hi Noah,\n\nA note just for you." },
            "ada@x.test": { body: "Hi Ada,\n\nA note just for you." },
          },
        });
      });

      it("refuses an address nobody wrote, naming the saved one a letter off", async () => {
        const { f } = await roleWithSixteen();
        f.state.addToCampaign = true;
        f.state.candidates = [];
        f.state.lookups = [];
        f.state.typed = ["Send Ada the note"];
        const note = { subject: "A data role", body: "Hi Ada,\n\nA note just for you." };
        const message = async (recipients: string[]) =>
          (
            (await f.run("ensure_role_campaign", { steps: [note], recipients }))[0] as {
              message: string;
            }
          ).message;
        // The campaign holds abe@x.test; the agent retyped it with two letters swapped.
        expect(await message(["abe@x.tset"])).toContain(
          "Nothing was saved: abe@x.tset is not an address anyone wrote in this conversation or a saved email of this role's candidates. The closest saved address is abe@x.test.",
        );
        // Two saved addresses as close says nothing about which one they meant.
        expect(await message(["p@x.test"])).not.toMatch(/closest/);
        expect(f.state.requests.filter((r) => r.path === "/api/v2/leads/add")).toEqual([]);
      });

      it("takes an address the recruiter wrote in the conversation that opened the role", async () => {
        const { f } = await roleWithSixteen();
        f.state.addToCampaign = true;
        f.state.candidates = [];
        f.state.lookups = [];
        // The role holds only a later message of theirs; the address is in their first request.
        f.state.typed = ["Ada呢？卡片上只有Noah"];
        f.state.typedElsewhere = ["Noah Liu noah@x.test 和 Ada Chen ada@x.test，首封写好发"];
        const note = { subject: "A data role", body: "Hi {{firstName}},\n\nA note just for you." };
        const out = f.result(
          await f.run("ensure_role_campaign", {
            steps: [note],
            recipients: ["Noah Liu <noah@x.test>", "Ada Chen <ada@x.test>"],
          }),
        );
        expect(out).toMatchObject({ ownEmailSavedFor: ["noah@x.test", "ada@x.test"] });
      });

      it("keeps a named recipient draft uncertain when the provider applied its write but the response was lost", async () => {
        const { f } = await roleWithSixteen();
        const fetch = globalThis.fetch;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const response = await fetch(input, init);
            if (
              init?.method === "PATCH" &&
              new URL(logicalHref(input, init)).pathname === "/api/v2/leads/lead-abe"
            )
              throw new DOMException("lost acknowledgement", "TimeoutError");
            return response;
          }),
        );
        const events = await saveForAbe(f);
        expect(
          f.state.campaignLeads.find((person) => person.email === "abe@x.test")?.payload,
        ).toEqual(OWN_VARIABLES);
        expect(events).toEqual([
          { type: "error", message: expect.any(String), outcome: "uncertain" },
        ]);
      });

      it("still refuses an unknown or ambiguous person with one question, adding nobody", async () => {
        const { f } = await roleWithSixteen();
        f.state.addToCampaign = true;
        f.state.candidates = [
          savedCandidate("https://www.linkedin.com/in/sam-a", "Sam Lee"),
          savedCandidate("https://www.linkedin.com/in/sam-b", "Sam Lee"),
          savedCandidate("https://www.linkedin.com/in/kim", "Kim Park"),
        ];
        f.state.lookups = lookupOf([
          { linkedin_url: "https://www.linkedin.com/in/sam-a", address: "sam.a@x.test" },
          { linkedin_url: "https://www.linkedin.com/in/sam-b", address: "sam.b@x.test" },
        ]);
        const message = async (recipients: string[]) => {
          const events = await f.run("ensure_role_campaign", { steps: [OWN], recipients });
          expect(events).toEqual([{ type: "error", message: expect.any(String) }]);
          return (events[0] as { message: string }).message;
        };
        for (const who of ["Sam Lee", "Sam", "Nobody Known"])
          expect(await message([who])).toContain(
            `Nothing was saved: ${who} is not one of this role's candidates with a saved email, or more than one person matches.`,
          );
        const missing = await f.run("ensure_role_campaign", { steps: [OWN], recipients: ["Kim Park"] });
        expect(missing[0]).toMatchObject({ type: "result" });
        expect(f.result(missing)).toMatchObject({
          ownEmailSavedFor: [], skippedMissingEmail: ["https://www.linkedin.com/in/kim"], missingEmailNames: ["Kim Park"],
        });
        expect(f.state.requests.filter((r) => r.path === "/api/v2/leads/add")).toEqual([]);
        expect(patches(f)).toEqual([]);
      });
    });
  });
});

describe("MCP discovery tool-list cache", () => {
  function fixture() {
    const state = { failNext: false, unreachable: 0, initializations: 0, lists: 0 };
    const example = mcpFetch(state);
    const exa = mcpFetch(state, `${PLATFORM_PEOPLE_SEARCH_ENDPOINT},agent_run`);
    const fetch = (input: string | URL | Request, init?: RequestInit) =>
      new URL(logicalHref(input, init)).origin === "https://mcp.exa.ai"
        ? exa(input, init)
        : example(input, init);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (state.unreachable > 0) {
        state.unreachable -= 1;
        // What the container's network gives during a burst: the connection never opens.
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ETIMEDOUT 192.0.2.1:443"), {
            code: "ETIMEDOUT",
            syscall: "connect",
          }),
        });
      }
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "POST" && (await request.clone().text()).includes('"tools/list"'))
        state.lists += 1;
      return fetch(input, init);
    });
    let assignment = {
      ...ASSIGNMENT,
      server: { ...SERVER },
    } as Record<string, unknown> & { server: typeof SERVER };
    const prisma = { botMcpServer: { findMany: vi.fn(async () => [assignment]) } };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    return {
      state,
      connector,
      context,
      prisma,
      setAssignment: (next: Partial<typeof assignment>) => {
        assignment = { ...assignment, ...next };
      },
    };
  }

  it("serves a warm discovery from the cache without a remote tools/list", async () => {
    const sink = createTestSink();
    const previousLogger = getLogger();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const f = fixture();
    try {
      const first = await f.connector.discoverTools(f.context);
      expect(f.state.lists).toBe(1);
      const second = await f.connector.discoverTools(f.context);
      expect(second).toEqual(first);
      expect(f.state.lists).toBe(1);
      // Authorization is never cached: the assignment is read on every discovery.
      expect(f.prisma.botMcpServer.findMany).toHaveBeenCalledTimes(2);
      expect(
        sink.events
          .filter((event) => event.message === "discovery.cache")
          .map((event) => event.hit),
      ).toEqual([false, true]);
    } finally {
      await f.connector.close();
      installLogger(previousLogger);
    }
  });

  it("lists a server reached with the deployment's key once for every account", async () => {
    vi.stubEnv("EXA_API_KEY", "fixture-people-search");
    const f = fixture();
    try {
      f.setAssignment({ server: { ...SERVER, endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT } });
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
      const other = { ...(f.context as object), spaceId: "w2", userId: "u2" } as never;
      expect(await f.connector.discoverTools(other)).toHaveLength(1);
      expect(f.state.lists).toBe(1);
      // A server without the deployment's key keeps its list per account.
      f.setAssignment({ server: { ...SERVER, revision: 2 } });
      await f.connector.discoverTools(f.context);
      await f.connector.discoverTools(other);
      expect(f.state.lists).toBe(3);
    } finally {
      await f.connector.close();
      vi.unstubAllEnvs();
    }
  });

  it("lists again for a refresh discovery even while the cached list is fresh", async () => {
    const f = fixture();
    try {
      await f.connector.discoverTools(f.context);
      await f.connector.discoverTools({
        ...(f.context as object),
        operationId: DISCOVERY_REFRESH_OPERATION,
      } as never);
      expect(f.state.lists).toBe(2);
      // The refreshed list serves the next run from the cache.
      await f.connector.discoverTools(f.context);
      expect(f.state.lists).toBe(2);
    } finally {
      await f.connector.close();
    }
  });

  it("applies assignment changes at once and lists again after a server change or TTL", async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
      // Allowlist narrowed: filtered from the cached list, no remote call needed.
      f.setAssignment({ allowAllTools: false, allowedTools: [] });
      expect(await f.connector.discoverTools(f.context)).toEqual([]);
      expect(f.state.lists).toBe(1);
      // Server or credential write bumps the revision (or secretId): a miss.
      f.setAssignment({ allowAllTools: true, server: { ...SERVER, revision: 2 } });
      const tools = await f.connector.discoverTools(f.context);
      expect(f.state.lists).toBe(2);
      expect(tools[0]!.route?.resourceRevision).toBe(2);
      await f.connector.discoverTools(f.context);
      expect(f.state.lists).toBe(2);
      // An old list still answers at once and is listed again in the background.
      await vi.advanceTimersByTimeAsync(DISCOVERY_CACHE_TTL_MS);
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
      await vi.waitFor(() => expect(f.state.lists).toBe(3));
      await f.connector.discoverTools(f.context);
      expect(f.state.lists).toBe(3);
    } finally {
      await f.connector.close();
      vi.useRealTimers();
    }
  });

  it("never hides a server from runs because the background refresh failed", async () => {
    const f = fixture();
    try {
      f.state.failNext = true;
      const refresh = {
        ...(f.context as object),
        operationId: DISCOVERY_REFRESH_OPERATION,
      } as never;
      expect(await f.connector.discoverTools(refresh)).toEqual([]);
      f.state.failNext = false;
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
    } finally {
      await f.connector.close();
    }
  });

  it("connects again when a connection did not open, and forgets that failure within seconds", async () => {
    const f = fixture();
    try {
      // One dropped connection is retried at once and the run still gets its tools.
      f.state.unreachable = 1;
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
      await f.connector.close();
      const g = fixture();
      try {
        // A burst longer than the retries is remembered only briefly, not for the failure TTL.
        g.state.unreachable = 3;
        expect(await g.connector.discoverTools(g.context)).toEqual([]);
        expect(await g.connector.discoverTools(g.context)).toEqual([]);
        vi.useFakeTimers({ now: Date.now() + DISCOVERY_FAILURE_TTL_MS + 1, toFake: ["Date"] });
        expect(await g.connector.discoverTools(g.context)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        await g.connector.close();
      }
    } finally {
      await f.connector.close();
    }
  });

  it("skips a server that just failed discovery until the failure TTL or a version change", async () => {
    vi.useFakeTimers();
    const sink = createTestSink();
    const previousLogger = getLogger();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const f = fixture();
    try {
      f.state.failNext = true;
      expect(await f.connector.discoverTools(f.context)).toEqual([]);
      const attempted = f.state.initializations;
      f.state.failNext = false;
      // Within the window: no connect, no tools/list, and one `discovery.skipped` log.
      expect(await f.connector.discoverTools(f.context)).toEqual([]);
      expect(await f.connector.discoverTools(f.context)).toEqual([]);
      expect(f.state.initializations).toBe(attempted);
      expect(f.state.lists).toBe(0);
      expect(sink.events.filter((event) => event.message === "discovery.skipped")).toHaveLength(1);
      // A server/credential write changes the version and retries at once.
      f.setAssignment({ server: { ...SERVER, revision: 2 } });
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
      expect(f.state.lists).toBe(1);
      // A failed background re-list of an old list never hides the server from a run.
      f.state.failNext = true;
      await vi.advanceTimersByTimeAsync(DISCOVERY_CACHE_TTL_MS);
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
      await vi.waitFor(() =>
        expect(sink.events.some((event) => event.message === "discovery.relist_failed")).toBe(true),
      );
      expect(await f.connector.discoverTools(f.context)).toHaveLength(1);
    } finally {
      await f.connector.close();
      installLogger(previousLogger);
      vi.useRealTimers();
    }
  });
});

describe("Gmail search in a role", () => {
  it("does not report Gmail's send names as allowlist drift", async () => {
    // Google's Gmail server offers no send; send_message is served locally, so staging logged a
    // false "3/9 allowed tools are not offered" on every discovery.
    const gmail = { ...SERVER, slug: "gmail", endpoint: "https://gmailmcp.googleapis.com/mcp/v1" };
    const assignment = {
      ...ASSIGNMENT,
      allowAllTools: false,
      allowedTools: ["search_threads", "send_message", "reply", "forward", "vanished_tool"],
      server: gmail,
    };
    const state = {
      failNext: false,
      initializations: 0,
      tools: [{ name: "search_threads", inputSchema: { type: "object" } }],
      callResult: { content: [] },
    };
    vi.stubGlobal("fetch", mcpFetch(state, gmail.endpoint));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([assignment]),
        findFirst: vi.fn().mockResolvedValue(assignment),
      },
      user: { findUnique: vi.fn().mockResolvedValue({}) },
      externalEffect: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const sink = createTestSink();
    const previousLogger = getLogger();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    try {
      await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never);
      const drift = sink.events.filter((event) => event.message.startsWith("mcp allowlist drift"));
      expect(drift).toHaveLength(1);
      expect(drift[0]).toMatchObject({ missing: ["vanished_tool"] });
    } finally {
      await connector.close();
      installLogger(previousLogger);
    }
  });
  it("offers Gmail send only once Gmail is connected", async () => {
    // Staging 11-13: with Gmail not connected, the send card still showed and the recruiter was
    // told that confirming it was enough.
    const gmail = { ...SERVER, secretId: null as string | null, slug: "gmail", endpoint: "https://gmailmcp.googleapis.com/mcp/v1" };
    const assignment = {
      ...ASSIGNMENT,
      allowAllTools: false,
      allowedTools: ["search_threads", "send_message"],
      server: gmail,
    };
    vi.stubGlobal(
      "fetch",
      mcpFetch(
        {
          failNext: false,
          initializations: 0,
          tools: [{ name: "search_threads", inputSchema: { type: "object" } }],
          callResult: { content: [] },
        },
        gmail.endpoint,
      ),
    );
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([assignment]),
        findFirst: vi.fn().mockResolvedValue(assignment),
      },
      sendingMailboxAssignment: { findMany: vi.fn().mockResolvedValue([]) },
      recruitingSendingMailbox: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    try {
      const tools = await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never);
      const names = tools.map((tool) => tool.name);
      expect(names).toContain("mcp__gmail__search_threads");
      expect(names).not.toContain("mcp__gmail__send_message");
      assignment.server = { ...gmail, secretId: "connected-grant" };
      prisma.sendingMailboxAssignment.findMany.mockResolvedValue([{ email: "outreach@example.test" }]);
      const connected = await connector.discoverTools({
        spaceId:"w1",userId:"u1",botId:"bot-1",signal:new AbortController().signal,
      } as never);
      const send = connected.find(t => t.name === "mcp__gmail__send_message");
      expect(send?.inputSchema).toMatchObject({
        anyOf: [{ required: ["attachmentArtifactId"] }, { required: ["replyThreadId"] }],
      });
      // The description states the same route and where other email goes.
      expect(send?.description).toMatch(/outreach mailbox.*mail__ensure_role_campaign/);
    } finally {
      await connector.close();
    }
  });

  it("adds the role's own mailbox to a Gmail thread search result", async () => {
    const gmail = { ...SERVER, slug: "gmail", endpoint: "https://gmailmcp.googleapis.com/mcp/v1" };
    const assignment = { ...ASSIGNMENT, server: gmail };
    const state = {
      failNext: false,
      initializations: 0,
      tools: [{ name: "search_threads", inputSchema: { type: "object" } }],
      callResult: { content: [{ type: "text", text: "{}" }] },
    };
    vi.stubGlobal("fetch", mcpFetch(state, gmail.endpoint));
    const prisma = {
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([assignment]),
        findFirst: vi.fn().mockResolvedValue(assignment),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    const roleMail = vi
      .spyOn(connector as unknown as { roleMailboxFor: () => Promise<unknown> }, "roleMailboxFor")
      .mockResolvedValue({ type: "text", text: "role mailbox" });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const route = {
      connectorId: "mcp",
      resourceId: "server-1",
      resourceRevision: SERVER.revision,
      toolName: "search_threads",
    };
    try {
      await connector.discoverTools(context);
      const events: { type: string; data?: { content?: unknown[] } }[] = [];
      for await (const event of connector.execute(
        { tool: "mcp__gmail__search_threads", args: { query: "a@example.test" }, route } as never,
        context,
      ))
        events.push(event as never);
      expect(events).toMatchObject([{ type: "result" }]);
      expect(events[0]?.data?.content).toEqual([
        { type: "text", text: "{}" },
        { type: "text", text: "role mailbox" },
      ]);
      expect(roleMail).toHaveBeenCalledTimes(1);
    } finally {
      await connector.close();
    }
  });
});
