import type { AdapterContext, ConnectorEvent } from "@rakazo/adapter-kit";
import { inboxThreadKey, inboxMessagePath } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { IsolationError, type PrismaClient } from "@rakazo/db"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import { afterEach, expect, it, vi } from "vitest";
import { connectorToolEffect } from "@rakazo/agent/tools/connector/catalog";
import { gmailReadScope } from "./gmail-role-mail.js";
import { createInstantlyMailboxFixture } from "./testing/mcp-connector-fixture.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
  "sent",
  "sent folder",
  "received",
  "thread",
  "unknown",
  "mixed role",
  "new private message",
  "different chat",
  "different account",
  "different mailbox",
  "different connector",
  "revoked grant",
  "switched after provider read",
] as const)(
  "opens only authorized Gmail originals from the account chat (%s)",
  async (scenario) => {
    const f = createInstantlyMailboxFixture(GMAIL_MCP_ENDPOINT);
    f.assignment.allowedTools = ["get_thread", "get_message", "search_threads"];
    f.state.tools = f.assignment.allowedTools.map((name) => ({
      name,
      inputSchema: { type: "object" },
    }));
    const context = { ...f.context, runId: "run", accountWideConversation: true } as AdapterContext;
    const thread = ["thread", "mixed role", "new private message"].some(
      (name) => name === scenario,
    );
    const chatId = "account-chat";
    const mailbox = "recruiter@example.test";
    const key = inboxThreadKey({
      sourceId: f.server.id,
      organizationId: null,
      mailbox,
      threadId: "gmail-thread",
    });
    const records = ["sent", "received"].map((id) => ({
      userId: scenario === "different account" ? "other-user" : f.context.userId,
      spaceId: f.context.spaceId,
      sourceId: scenario === "different connector" ? "other-gmail" : f.server.id,
      sourceKind: "observed",
      organizationId: null,
      threadKey: key,
      threadId: scenario === "different chat" ? "other-chat" : chatId,
      roleId: id === "received" && scenario === "mixed role" ? "other-role" : null,
      email: { providerThreadId: "gmail-thread", providerMessageId: id, eaccount: mailbox },
    }));
    Object.assign(f.prisma, {
      sendingMailboxAssignment: { findMany: async () => [] },
      recruitingSendingMailbox: { findMany: async () => [] },
      run: {
        findFirst: async ({ where }: { where: object }) => {
          expect(where).toEqual({
            id: "run",
            spaceId: f.context.spaceId,
            userId: f.context.userId,
            botId: f.context.botId,
            thread: {
              spaceId: f.context.spaceId,
              userId: f.context.userId,
              groupId: recruitingGlobalGroupId(f.context),
              activeRecruitingRoleId: null,
              group: { archivedAt: null },
            },
          });
          return {
            thread: {
              id: chatId,
              activeRecruitingRoleId: null,
              groupId: recruitingGlobalGroupId(f.context),
            },
          };
        },
      },
      recruitingInboxMessage: {
        findMany: async ({ where }: { where: Record<string, unknown> }) => {
          const { OR, ...owner } = where;
          expect(owner).toEqual({
            spaceId: f.context.spaceId,
            userId: f.context.userId,
            sourceKind: "observed",
            organizationId: null,
            sourceId: f.server.id,
          });
          const predicates = OR as {
            email: { path: ["providerThreadId" | "providerMessageId"]; equals: string };
          }[];
          return records.filter(
            (r) =>
              Object.entries(owner).every(([k, v]) => r[k as keyof typeof r] === v) &&
              predicates.some(({ email }) => r.email[email.path[0]] === email.equals),
          );
        },
      },
    });
    vi.spyOn(
      f.connector as unknown as { connectedGmailMailbox(): Promise<string> },
      "connectedGmailMailbox",
    ).mockImplementation(async () =>
      scenario === "different mailbox" ||
      (scenario === "switched after provider read" && f.state.calls.length > 0)
        ? "switched@example.test"
        : mailbox,
    );
    const messages = (
      scenario === "new private message" ? ["sent", "received", "private"] : ["sent", "received"]
    ).map((id) => ({ id, threadId: "gmail-thread", plaintextBody: id + " original" }));
    const search = scenario === "sent folder";
    const name = search ? "search_threads" : thread ? "get_thread" : "get_message";
    const id = scenario === "sent" ? "sent" : scenario === "unknown" ? "private" : "received";
    const args = search ? { query: "in:sent to:candidate@example.test", pageToken: "second" } : thread ? { threadId: "gmail-thread" } : { messageId: id };
    const response = search ? { threads: [{ id: "gmail-thread" }, { id: "private-thread" }], nextPageToken: "third" } : thread ? { id: "gmail-thread", messages } : messages.find((m) => m.id === id);
    f.state.callResult = { content: [], structuredContent: response } as never;
    let searchReads = 0;
    if (search) {
      const transport = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.method === "POST") {
          const rpc = await req.clone().json();
          if (rpc.method === "tools/call" && rpc.params.name === "search_threads") {
            expect(rpc.params.arguments).toEqual(args);
            if (++searchReads === 1) return new Response("Temporary gateway failure", { status: 503 });
          }
        }
        return transport(input, init);
      });
    }
    try {
      const discovered = await f.connector.discoverTools(context);
      const tool = discovered.find((t) => t.route?.toolName === name);
      expect(tool?.route).toBeDefined();
      expect(connectorToolEffect(tool!, GMAIL_MCP_ENDPOINT)).toBe("read");
      expect(tool?.description).toContain(search ? "in:sent" : "send receipt");
      if (name === "get_message") {
        expect(tool?.inputSchema.required).toContain("show");
        expect(tool?.inputSchema.properties).toMatchObject({ show: { type: "boolean" } });
      } else {
        expect(tool?.inputSchema.properties ?? {}).not.toHaveProperty("show");
      }
      if (scenario === "revoked grant") f.state.available = false;
      const events: ConnectorEvent[] = [];
      const readStarted = Date.now();
      for await (const event of f.connector.execute(
        { tool: tool!.name, route: tool!.route!, executionId: "read", args },
        context,
      ))
        events.push(event);
      const observation = { checkedAt: expect.stringMatching(/^\d{4}-/), scope: { kind: "conversation", conversationId: chatId, sourceId: f.server.id } };
      if (search || ["sent", "received", "thread"].includes(scenario)) {
        const result = events.find((event) => event.type === "result");
        const checked = (result?.data as { structuredContent: { checkedAt: string } }).structuredContent.checkedAt;
        expect(Date.parse(checked)).toBeGreaterThanOrEqual(readStarted);
        expect(Date.parse(checked)).toBeLessThanOrEqual(Date.now());
      }
      if (search) {
        expect(searchReads).toBe(2);
        expect(events).toContainEqual(expect.objectContaining({ type: "result", data: expect.objectContaining({
          structuredContent: {
            ...observation,
            query: args.query, coverage: { unit: "authorized_threads", mailboxWide: false },
            threads: [{ id: "gmail-thread" }], nextPageToken: "third",
          },
        }) }));
        expect(JSON.stringify(events)).not.toContain("private-thread");
      } else if (scenario === "sent" || scenario === "received" || scenario === "thread")
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "result",
            data: expect.objectContaining({
              structuredContent: thread
                ? {
                    ...observation,
                    id: "gmail-thread",
                    messages: messages.map((m) => ({
                      ...m,
                      inboxUrl: inboxMessagePath(chatId, key, m.id),
                    })),
                  }
                : { ...response, ...observation, inboxUrl: inboxMessagePath(chatId, key, id) },
            }),
          }),
        );
      else {
        expect(events).toContainEqual(expect.objectContaining({ type: "error" }));
        expect(JSON.stringify(events)).not.toMatch(
          /sent original|received original|private original/,
        );
      }
    } finally {
      await f.connector.close();
    }
  },
);

it("authorizes a runless Gmail scan only for the active bot in the account's Kruit chat", async () => {
  const { context } = createInstantlyMailboxFixture(GMAIL_MCP_ENDPOINT);
  const worker = {
    ...context,
    operationId: "worker",
    traceId: "mailbox-scan",
    accountWideConversation: true,
    mailboxCheckinThreadId: "kruit",
  };
  const expected = {
    id: "kruit",
    userId: worker.userId,
    spaceId: worker.spaceId,
    groupId: recruitingGlobalGroupId(worker),
    activeRecruitingRoleId: null,
    group: {
      archivedAt: null,
      members: { some: { botId: worker.botId, bot: { archivedAt: null } } },
    },
  };
  const findFirst = vi.fn(async ({ where }: { where: typeof expected }) =>
    where.id === expected.id &&
    where.userId === expected.userId &&
    where.group.members.some.botId === worker.botId
      ? { id: where.id }
      : null,
  );
  const prisma = { thread: { findFirst } } as unknown as PrismaClient;
  await expect(gmailReadScope(prisma, worker, "gmail")).resolves.toBeNull();
  expect(findFirst).toHaveBeenCalledWith({ where: expected, select: { id: true } });
  for (const changed of [
    { botId: undefined },
    { mailboxCheckinThreadId: undefined },
    { userId: "other-user" },
    { botId: "other-bot" },
    { mailboxCheckinThreadId: "other-chat" },
  ]) {
    await expect(gmailReadScope(prisma, { ...worker, ...changed }, "gmail")).rejects.toBeInstanceOf(
      IsolationError,
    );
  }
});
