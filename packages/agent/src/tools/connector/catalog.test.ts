import type { AdapterContext, ConnectorProvider, ConnectorTool } from "@rakazo/adapter-kit";
import { parseConnectorToolArgs } from "@rakazo/adapters/modules/lazy-tool-catalog";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/adapters/modules/mcp-connector";
import { FindEmailsInput, parseFindEmailsInput } from "@rakazo/adapters/modules/recruiting/candidates/contact-lookup";
import { withGmailOutreachRoute } from "@rakazo/adapters/modules/own-mailbox-sends";
import { callPeopleSearchRun } from "@rakazo/adapters/modules/recruiting/search/people-search-runs";
import {
  boundDirectApprovalRequest,
  GMAIL_MCP_ENDPOINT,
  GOOGLE_CALENDAR_ENDPOINT,
  INSTANTLY_MCP_ENDPOINT,
} from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { ConfirmationDecision } from "../../../tools/_kit/contract.js";
import { buildOperations } from "../../../tools/_kit/factory.js";
import { parametersFor } from "../../../tools/_kit/parameters.js";
import { z } from "zod";
import type { AdapterContextDeps } from "../adapter-context.js";
import { adapterContextFor } from "../adapter-context.js";
import { loadAssignedTools } from "../catalog.js";
import { createReplySteps } from "../connector-reply.js";
import { toHarnessTool } from "../../runtime/pi-tool-set.js";
import {
  ConnectorFailure,
  connectorCatalog,
  connectorDefinitions,
  connectorToolEffect,
  readDefinition,
} from "./catalog.js";

const tool = (toolName: string, extra: Partial<ConnectorTool> = {}): ConnectorTool => ({
  name: toolName,
  description: toolName,
  inputSchema: { type: "object" },
  route: { connectorId: "mcp", toolName, resourceId: "server" },
  ...extra,
});

it("keeps find_emails name length limits at the SDK boundary", () => {
  const { description, ...inputSchema } = z.toJSONSchema(FindEmailsInput, { io: "input" });
  const parameters = { ...parametersFor(tool("contacts__find_emails", { description, inputSchema })), type: "object" };
  for (const length of [0, 1, 200, 201]) {
    const args = { people: [{ name: "x".repeat(length), linkedin_url: "https://example.test/profile" }] };
    if (length === 0 || length === 201) {
      expect(() => parseFindEmailsInput(args)).toThrow(/name/);
      expect(() => parseConnectorToolArgs(parameters, args)).toThrow(/name/);
    } else {
      expect(parseConnectorToolArgs(parameters, args)).toEqual(parseFindEmailsInput(args));
    }
  }
});

it("does not import remote patterns when projecting string bounds", () => {
  const inputSchema = { type: "object", properties: { value: { type: "string", minLength: 0, maxLength: 4, pattern: "[" } } };
  const parameters = parametersFor(tool("lookup", { inputSchema }));
  expect(parameters.properties).toEqual({ value: { type: "string", minLength: 0, maxLength: 4 } });
});

// The effect class comes from the structured lists in core/action-approval.ts; a write no list
// classifies is a send (plan step 6).
describe("connectorToolEffect", () => {
  it.each([
    ["a read by name", tool("list_campaigns"), undefined, "read"],
    ["a declared write", tool("list_campaigns", { readOnly: false }), undefined, "send"],
    ["a name no list covers", tool("frobnicate_widget"), undefined, "send"],
    [
      "a draft campaign at its official endpoint",
      tool("native_instantly_create_campaign"),
      INSTANTLY_MCP_ENDPOINT,
      "internal",
    ],
    [
      "the same tool on another server",
      tool("native_instantly_create_campaign"),
      "https://example.test/mcp",
      "send",
    ],
    [
      "choosing a sending address on the product mail service (its card confirms select and confirm)",
      tool("native_instantly_ensure_sender"),
      INSTANTLY_MCP_ENDPOINT,
      "send",
    ],
    [
      "only reads availability on the assigned Google Calendar",
      tool("suggest_time"),
      GOOGLE_CALENDAR_ENDPOINT,
      "read",
    ],
    [
      "a tool called suggest_time on an unknown source",
      tool("suggest_time"),
      "https://other.example/mcp",
      "send",
    ],
    [
      "an explicitly mutating suggestion",
      tool("suggest_time", { readOnly: false }),
      GOOGLE_CALENDAR_ENDPOINT,
      "send",
    ],
    [
      "a calendar move needs approval even when marked read-only",
      tool("update_event", { readOnly: true }),
      GOOGLE_CALENDAR_ENDPOINT,
      "send",
    ],
    ["a Gmail send", tool("send_message"), "https://gmailmcp.googleapis.com/mcp/v1", "send"],
    ["the people search's agent run", tool("agent_run"), PLATFORM_PEOPLE_SEARCH_ENDPOINT, "read"],
    ["an agent run elsewhere", tool("agent_run"), "https://example.test/mcp", "send"],
  ] as const)("%s", (_, connectorTool, endpoint, effect) => {
    expect(connectorToolEffect(connectorTool, endpoint)).toBe(effect);
  });

  it("keeps a lookup failure code and the next step on the stored result", async () => {
    const complete = vi.fn();
    const definition = readDefinition(
      {
        prisma: {} as never,
        connector: {
          describe: () => ({}) as never,
          discoverTools: async () => [],
          execute: async function* () {
            yield {
              type: "error" as const,
              message: "unconfirmed: Check the original lookup receipt before another lookup.",
              code: "unconfirmed",
              nextStep: "Check the original lookup receipt before another lookup.",
            };
          },
        },
        effects: {
          claim: async () => ({ effectId: "effect-1" }),
          complete,
          begin: async () => true,
          outcome: async () => ({ status: "failed", result: null }),
        },
        context: async () => ({ signal: new AbortController().signal }) as never,
      },
      tool("contacts__find_emails", {
        route: { connectorId: "mcp", toolName: "native_find_emails", resourceId: "server" },
      }),
      "contacts__find_emails",
      undefined,
    );
    await expect(
      definition.run(
        {},
        {
          scope: {
            spaceId: "space",
            userId: "user",
            botId: "bot",
            threadId: "thread",
            sessionId: "session",
            roleId: "role",
            hideVendors: true,
          },
          invocationId: "inv-1",
          operationId: "run-1",
          signal: new AbortController().signal,
          progress: () => undefined,
          memo: { getMemo: async () => undefined, setMemo: async () => undefined },
          services: {} as never,
        },
      ),
    ).rejects.toThrow(/original lookup receipt/);
    expect(complete).toHaveBeenCalledWith(
      "effect-1",
      "failed",
      expect.objectContaining({
        code: "unconfirmed",
        nextStep: "Check the original lookup receipt before another lookup.",
      }),
    );
  });
  it.each([
    { event: { status: 402, message: "Payment Required" }, details: { status: 402 } },
    {
      event: { status: 422, message: 'Invalid query: {"detail":"HTTP 402 in a nested profile"}' },
      details: { status: 422 },
    },
    { event: { message: "Request was not sent." }, details: {} },
    {
      event: { status: 504, message: "Gateway timeout", outcome: "uncertain" as const },
      details: { status: 504, uncertain: true },
    },
  ])("gives the model the provider's own status for $event.message", async ({ event, details }) => {
    const complete = vi.fn();
    const definition = readDefinition(
      {
        prisma: {} as never,
        connector: {
          describe: () => ({}) as never,
          discoverTools: async () => [],
          execute: async function* () {
            yield { type: "error" as const, ...event };
          },
        },
        effects: {
          claim: async () => ({ effectId: "effect-1" }),
          complete,
          begin: async () => true,
          outcome: async () => ({ status: "failed", result: null }),
        },
        context: async () => ({ signal: new AbortController().signal }) as never,
      },
      tool("web_search", { route: { connectorId: "mcp", toolName: "web_search", resourceId: "server" } }),
      "web_search",
      undefined,
    );
    const thrown = await definition
      .run({}, {
        scope: { spaceId: "space", userId: "user", botId: "bot", threadId: "thread", sessionId: "session" },
        invocationId: "inv-1",
        operationId: "run-1",
        signal: new AbortController().signal,
        progress: () => undefined,
        memo: { getMemo: async () => undefined, setMemo: async () => undefined },
        services: {} as never,
      } as never)
      .catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ConnectorFailure);
    expect((thrown as ConnectorFailure).details).toEqual({ error: event.message, ...details });
    // The stored outcome and its status are unchanged: one failed row, no second call.
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith("effect-1", "failed", expect.objectContaining(details));
    // Pi keeps a thrown failure: the same fact, still thrown.
    const pi = toHarnessTool(definition, { services: {} as never });
    const piThrown = await pi
      .execute(
        "pi-call",
        {},
        () => undefined,
        { spaceId: "space", userId: "user", botId: "bot", threadId: "thread", sessionId: "session" } as never,
        { invocationId: "inv-2", operationId: "run-1", getMemo: async () => undefined, setMemo: async () => undefined } as never,
        { abortSignal: new AbortController().signal } as never,
      )
      .catch((error: unknown) => error);
    expect(piThrown).toBeInstanceOf(ConnectorFailure);
    expect((piThrown as ConnectorFailure).details).toEqual((thrown as ConnectorFailure).details);
  });
});

describe("the recruiter's own Gmail send", () => {
  it("takes one list of emails, each with the single send's fields", () => {
    const gmail = tool("mcp__gmail__send_message", {
      readOnly: false,
      inputSchema: z.toJSONSchema(
        z.strictObject({ to: z.array(z.email()).length(1), subject: z.string(), body: z.string() }),
        { io: "input" },
      ),
      route: { connectorId: "mcp", toolName: "send_message", resourceId: "gmail" },
    });
    const [definition] = connectorDefinitions(
      {} as never,
      [gmail],
      new Map([["gmail", GMAIL_MCP_ENDPOINT]]),
    );
    expect(definition?.effect).toBe("send");
    const schema = JSON.parse(JSON.stringify(definition?.parameters));
    expect(schema.required).toEqual(["emails"]);
    expect(schema.properties.emails.items.properties.to).toMatchObject({ type: "array" });
    expect(Object.keys(schema.properties.emails.items.properties)).toEqual([
      "to",
      "subject",
      "body",
      "recipientKind",
      "candidateKey",
    ]);
  });

  // An account that sends from an outreach mailbox: the batch carries the single send's route,
  // says where other email goes, and refuses a plain email before any card opens.
  it("states and applies the outreach-mailbox route before a card opens", async () => {
    const gmail = tool("mcp__gmail__send_message", {
      readOnly: false,
      inputSchema: withGmailOutreachRoute(
        z.toJSONSchema(
          z.strictObject({
            to: z.array(z.email()).length(1),
            subject: z.string(),
            body: z.string(),
          }),
          { io: "input" },
        ),
      ),
      route: { connectorId: "mcp", toolName: "send_message", resourceId: "gmail" },
    });
    const connector = { execute: vi.fn() };
    const prisma = {
      externalEffect: { findUnique: vi.fn(async () => null), count: vi.fn(async () => 0) },
      sendingMailboxAssignment: {
        findMany: vi.fn(async () => [{ email: "jo@send.example.test" }]),
      },
      recruitingSendingMailbox: { findMany: vi.fn(async () => []) },
    };
    const [definition] = connectorDefinitions(
      {
        prisma,
        connector,
        context: async () => ({ spaceId: "w1", userId: "u1", runId: "run-1" }),
      } as never,
      [gmail],
      new Map([["gmail", GMAIL_MCP_ENDPOINT]]),
    );
    expect(definition?.description).toContain("mail__ensure_role_campaign");
    const schema = JSON.parse(JSON.stringify(definition?.parameters));
    expect(schema.properties.emails.items.anyOf).toEqual([
      { required: ["attachmentArtifactId"] },
      { required: ["replyThreadId"] },
    ]);
    const call = {
      scope: { spaceId: "w1", userId: "u1", threadId: "t1", sessionId: "s1" },
      invocationId: "inv",
      operationId: "run-1",
    };
    await expect(
      (definition as { prepareSend: (a: unknown, c: unknown) => Promise<unknown> }).prepareSend(
        { emails: [{ to: ["ada@example.test"], subject: "Hi", body: "Hello" }] },
        call,
      ),
    ).rejects.toThrow(/no card was shown: .*outreach mailbox.*mail__activate_campaign/);
    expect(connector.execute).not.toHaveBeenCalled();
  });

  it("keeps an own-mailbox account's batch text free of the outreach route", () => {
    const [definition] = connectorDefinitions(
      {} as never,
      [
        tool("mcp__gmail__send_message", {
          readOnly: false,
          inputSchema: { type: "object", properties: { to: { type: "array" } } },
          route: { connectorId: "mcp", toolName: "send_message", resourceId: "gmail" },
        }),
      ],
      new Map([["gmail", GMAIL_MCP_ENDPOINT]]),
    );
    expect(definition?.description).not.toContain("outreach mailbox");
  });
});

// The runner host's adapter context carries the account's connected accounts, as the executor's
// run setup did, so discovery and calls see the recruiter's Gmail, Calendar and Instantly.
describe("connector discovery through the runner's adapter context", () => {
  it("sees the account's connected Gmail, Calendar and Instantly, never a revoked one", async () => {
    const row = (id: string, connectorId: string, provider: string, status = "connected") => ({
      id,
      connectorId,
      provider,
      providerRef: `ref-${id}`,
      displayName: provider,
      status,
    });
    const rows = [
      row("c1", "composio", "gmail"),
      row("c2", "composio", "googlecalendar"),
      row("c3", "mcp", "instantly"),
      row("c4", "composio", "slack", "revoked"),
    ];
    const prisma = {
      thread: { findFirst: async () => ({ groupId: "recruiting-role-1" }) },
      connection: {
        findMany: async ({ where }: { where: { spaceId: string; userId: string } }) =>
          where.spaceId === "space" && where.userId === "user" ? rows : [],
      },
    } as unknown as AdapterContextDeps["prisma"];
    const seen: AdapterContext[] = [];
    const connector = {
      async discoverTools(context: AdapterContext) {
        seen.push(context);
        return [];
      },
    } as unknown as ConnectorProvider;
    const catalog = connectorCatalog({
      prisma: prisma as never,
      connector,
      effects: {} as never,
      context: adapterContextFor({ prisma }),
    });
    const scope = {
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      sessionId: "session",
      hideVendors: true,
    };
    const discovered = await connector.discoverTools(await adapterContextFor({ prisma })(scope));
    await catalog.load(scope, discovered);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.connectedConnections?.map((connection) => connection.externalId)).toEqual([
      "gmail",
      "googlecalendar",
      "instantly",
    ]);
    expect(seen[0]).toMatchObject({ spaceId: "space", userId: "user", botId: "bot" });
  });
});

describe("session connector definitions", () => {
  it("uses the discovery for this assignment exactly once, including an empty snapshot", async () => {
    const connector = { discoverTools: vi.fn(async () => [tool("active_read")]) };
    const scope = {
      spaceId: "space",
      userId: "owner",
      botId: "bot",
      threadId: "thread",
      sessionId: "session",
      hideVendors: true,
    };
    const catalog = connectorCatalog({
      prisma: { mcpServer: { findMany: async () => [] } } as never,
      connector: connector as unknown as ConnectorProvider,
      effects: {} as never,
      context: async () => ({}) as AdapterContext,
    });
    const discovered = await connector.discoverTools();
    const definitions = await loadAssignedTools([catalog], scope, ["active_read"], discovered);
    expect(definitions.map((t) => t.name)).toEqual(["active_read"]);
    expect(await catalog.load(scope, [])).toEqual([]);
    expect(connector.discoverTools).toHaveBeenCalledTimes(1);
  });
});

// The model sees a platform service's tools under neutral names; the stored name (effects, events,
// open cards) stays as it was (plan step 14f).
describe("the names the model sees", () => {
  it("are neutral for a platform service and stored as they were", async () => {
    const connector = {
      async discoverTools() {
        return [
          tool("people-search__web_search_advanced_exa", {
            route: { connectorId: "mcp", toolName: "web_search_advanced_exa", resourceId: "exa" },
          }),
          tool("gmail__send_message", {
            route: { connectorId: "mcp", toolName: "send_message", resourceId: "gmail" },
          }),
        ];
      },
    } as unknown as ConnectorProvider;
    const prisma = {
      mcpServer: {
        findMany: async () => [
          { id: "exa", endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT },
          { id: "gmail", endpoint: "https://gmailmcp.googleapis.com/mcp/v1" },
        ],
      },
    };
    const catalog = connectorCatalog({
      prisma: prisma as never,
      connector,
      effects: {} as never,
      context: async () => ({}) as AdapterContext,
    });
    const definitions = await catalog.load(
      {
        spaceId: "space",
        userId: "user",
        botId: "bot",
        threadId: "thread",
        sessionId: "session",
        hideVendors: true,
      },
      await connector.discoverTools({} as AdapterContext),
    );
    expect(
      definitions.map(({ name, exposedName, exposedGroup }) => ({
        name,
        exposedName,
        exposedGroup,
      })),
    ).toEqual([
      {
        name: "people-search__web_search_advanced_exa",
        exposedName: "people_search__web_search_advanced",
        exposedGroup: "people_search",
      },
      { name: "gmail__send_message", exposedName: undefined, exposedGroup: undefined },
    ]);
  });
});

// Every connector call is stored in the form the readers of stored calls take (saved searches,
// looked-up profiles, creation receipts), so a read is paid for once and its result is found again.
describe("a connector read through the runner", () => {
  const route = {
    connectorId: "mcp",
    toolName: "agent_run",
    resourceId: "server",
    resourceRevision: 2,
  };
  const setup = () => {
    const rows = new Map<
      string,
      { id: string; status: string; request: unknown; result: unknown }
    >();
    let calls = 0;
    const effects = {
      async claim(input: { idempotencyKey: string; request: unknown }) {
        const existing = rows.get(input.idempotencyKey);
        if (existing)
          return {
            effectId: existing.id,
            duplicate: { status: existing.status, result: existing.result },
          };
        const id = `effect-${rows.size + 1}`;
        rows.set(input.idempotencyKey, {
          id,
          status: "intended",
          request: input.request,
          result: null,
        });
        return { effectId: id };
      },
      async begin(effectId: string, from: string) {
        const row = [...rows.values()].find((item) => item.id === effectId && item.status === from);
        if (!row) return false;
        row.status = "executing";
        return true;
      },
      async complete(effectId: string, status: string, result: unknown) {
        for (const row of rows.values())
          if (row.id === effectId)
            Object.assign(row, { status: status === "succeeded" ? "completed" : status, result });
      },
    };
    const connector = {
      async discoverTools() {
        return [tool("agent_run", { route })];
      },
      async *execute() {
        calls += 1;
        yield { type: "result", data: { people: [{ name: "A" }] } };
      },
    } as unknown as ConnectorProvider;
    const prisma = {
      mcpServer: {
        findMany: async () => [{ id: "server", endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT }],
      },
    };
    return { rows, effects, connector, prisma, calls: () => calls };
  };
  const scope = {
    spaceId: "space",
    userId: "user",
    botId: "bot",
    threadId: "thread",
    sessionId: "session",
    hideVendors: true,
  };
  const call = (afterRead?: unknown) => ({
    scope: { ...scope, roleId: null },
    invocationId: "invocation-1",
    operationId: "run-1",
    signal: new AbortController().signal,
    progress: () => undefined,
    memo: { getMemo: () => undefined, setMemo: () => undefined },
    services: {} as never,
    afterRead,
  });

  it.each([true, false])(
    "keeps the local decision to show a Gmail original out of the provider call (%s)",
    async (show) => {
      const world = setup();
      const afterRead = vi.fn(async () => ({ ok: true }));
      const [definition] = connectorDefinitions(
        {
          prisma: world.prisma as never,
          connector: world.connector,
          effects: world.effects as never,
          context: async () => ({}) as AdapterContext,
          afterRead,
        },
        [tool("get_message")],
        new Map([["server", GMAIL_MCP_ENDPOINT]]),
      );
      if (definition?.effect !== "read") throw Error("expected get_message");
      await definition.run({ messageId: "original", show }, call() as never);
      expect([...world.rows.values()][0]!.request).toMatchObject([
        "__rakazoCatalogTool",
        "direct",
        { args: { messageId: "original" } },
      ]);
      const request = JSON.stringify([...world.rows.values()][0]!.request);
      expect(request).not.toContain('"show"');
      expect(afterRead).toHaveBeenCalledTimes(1);
      const read = vi.mocked(afterRead).mock.calls[0] as unknown as [
        unknown,
        { showMessageId?: string },
      ];
      expect(read[1].showMessageId).toBe(show ? "original" : undefined);
    },
  );
  it("stores the call with its route, and a replay reads the stored result without a second call", async () => {
    const world = setup();
    const replaced: unknown[] = [];
    const catalog = connectorCatalog({
      prisma: world.prisma as never,
      connector: world.connector,
      effects: world.effects as never,
      context: async () => ({}) as AdapterContext,
      async afterRead(_call, read) {
        replaced.push({ endpoint: read.endpoint, effectId: read.effectId, result: read.result });
        return { saved: true };
      },
    });
    const [definition] = await catalog.load(
      scope,
      await world.connector.discoverTools({} as AdapterContext),
    );
    if (definition?.effect !== "read") throw new Error(`expected a read: ${definition?.effect}`);
    expect(await definition.run({ query: "x" }, call() as never)).toEqual({ saved: true });
    const [row] = [...world.rows.values()];
    expect(row).toMatchObject({
      status: "completed",
      request: ["__rakazoCatalogTool", "direct", { route, args: { query: "x" } }],
      result: { people: [{ name: "A" }] },
    });
    expect(replaced).toEqual([
      {
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
        effectId: row!.id,
        result: { people: [{ name: "A" }] },
      },
    ]);
    // A replay reads the stored result, and its steps see the same call again.
    expect(await definition.run({ query: "x" }, call() as never)).toEqual({ saved: true });
    expect(replaced).toHaveLength(2);
    expect(replaced[1]).toEqual(replaced[0]);
    expect(world.calls()).toBe(1);
  });

  // A paid POST whose answer may have been accepted stays unconfirmed, and the model reads that
  // as a field with the provider's actual status, on the call and on its replay.
  it.each([
    { event: { status: 503, outcome: "uncertain" as const }, details: { status: 503, uncertain: true } },
    { event: { outcome: "uncertain" as const }, details: { uncertain: true } },
  ])("keeps an unconfirmed paid search uncertain on the call and its replay: $details", async ({ event, details }) => {
    const world = setup();
    let calls = 0;
    world.connector.execute = async function* () {
      calls += 1;
      yield { type: "error" as const, message: "Search answer lost", ...event };
    };
    const definition = readDefinition(
      {
        prisma: {
          ...world.prisma,
          $queryRaw: async () => [{ status: "uncertain" }],
          externalEffect: { findUnique: async () => ({ status: "uncertain", result: { pendingRecruitingSearch: {} } }) },
        } as never,
        connector: world.connector,
        effects: world.effects as never,
        context: async () => ({}) as AdapterContext,
      },
      tool("agent_run", { route }),
      "agent_run",
      PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    );
    const first = await definition.run({ query: "x" }, call() as never).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ConnectorFailure);
    expect((first as ConnectorFailure).details).toEqual({
      error: expect.stringContaining("unconfirmed"),
      ...details,
    });
    const replay = await definition.run({ query: "x" }, call() as never).catch((e: unknown) => e);
    expect(replay).toBeInstanceOf(ConnectorFailure);
    expect((replay as ConnectorFailure).details).toMatchObject({ uncertain: true });
    expect(calls).toBe(1);
  });

  it("reads a refused paid search's stored status back on replay without a second call", async () => {
    const world = setup();
    let calls = 0;
    world.connector.execute = async function* () {
      calls += 1;
      yield { type: "error" as const, status: 422, message: "The people search returned HTTP 422." };
    };
    // failRecruitingSearch stores the failure it is given; the replay reads that stored row.
    let stored: unknown;
    const definition = readDefinition(
      {
        prisma: {
          ...world.prisma,
          $queryRaw: async (_sql: unknown, ...values: unknown[]) => {
            stored = JSON.parse(String(values.find((value) => String(value).startsWith("{"))));
            return [{ status: "failed" }];
          },
          externalEffect: { findUnique: async () => ({ status: "failed", result: stored }) },
        } as never,
        connector: world.connector,
        effects: world.effects as never,
        context: async () => ({}) as AdapterContext,
      },
      tool("agent_run", { route }),
      "agent_run",
      PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    );
    const first = await definition.run({ query: "x" }, call() as never).catch((e: unknown) => e);
    expect((first as ConnectorFailure).details).toEqual({
      error: "The people search returned HTTP 422.",
      status: 422,
    });
    expect(stored).toEqual({ error: "The people search returned HTTP 422.", status: 422 });
    const replay = await definition.run({ query: "x" }, call() as never).catch((e: unknown) => e);
    expect((replay as ConnectorFailure).details).toEqual((first as ConnectorFailure).details);
    expect(calls).toBe(1);
  });

  it.each([
    { args: { query: "more" }, status: 402 },
    { args: { runId: "agent_run_1" }, status: 402 },
    { args: { runId: "agent_run_1" }, status: 422 },
  ])("returns REST $status for $args without repeating the call", async ({ args, status }) => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const fetch = vi.fn(async () =>
      Response.json(
        { message: status === 402 ? "Payment Required" : "Invalid query with 402 profiles" },
        { status },
      ),
    );
    const world = setup();
    world.connector.execute = async function* (request) {
      yield {
        type: "result",
        data: await callPeopleSearchRun(request.args, { apiKey: "fixture", fetch }),
      };
    };
    const catalog = connectorCatalog({
      prisma: { ...world.prisma, $queryRaw: async () => [{ status: "failed" }] } as never,
      connector: world.connector,
      effects: world.effects as never,
      context: async () => ({}) as AdapterContext,
    });
    const [definition] = await catalog.load(
      scope,
      await world.connector.discoverTools({} as AdapterContext),
    );
    if (definition?.effect !== "read") throw new Error("Expected a read tool.");
    const outcome = definition
      .run(args, { ...call(), signal: abort.signal } as never)
      .then(
        () => "",
        (e) => String(e),
      );
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await outcome).toContain(status === 402 ? "Payment Required" : "Invalid query with 402 profiles");
    } finally {
      abort.abort();
      await outcome;
      vi.useRealTimers();
    }
  });
});

// A reply's card and stored request come from the reply steps (connector-reply.ts); a Gmail reply
// keeps the sending card of send-cards.ts.
describe("a reply's send through the runner", () => {
  const scope = {
    spaceId: "space",
    userId: "user",
    threadId: "thread",
    botId: "bot",
    roleId: null,
  };
  const call = { scope, invocationId: "inv-1" } as unknown as Parameters<
    ReturnType<typeof createReplySteps>["prepare"]
  >[0];
  const steps = (reads: Array<{ tool: string; args: unknown }>, original: unknown) =>
    createReplySteps({
      prisma: {
        thread: { findFirst: async () => ({ activeRecruitingRoleId: "role-1" }) },
      } as unknown as Parameters<typeof createReplySteps>[0]["prisma"],
      connector: {
        async *execute(request: { tool: string; args: unknown }) {
          reads.push({ tool: request.tool, args: request.args });
          yield { type: "result", data: { structuredContent: { result: original } } };
        },
      } as unknown as ConnectorProvider,
      context: async () => ({}) as AdapterContext,
    });

  it("refuses an Instantly reply its mailbox cannot send, before any card", async () => {
    const reads: Array<{ tool: string; args: unknown }> = [];
    const original = {
      id: "0193a5f0-0000-7000-8000-000000000001",
      subject: "Staff engineer",
      from_address_email: "candidate@example.test",
      replySenderCheck: { ready: false, error: "sender_unavailable" },
    };
    await expect(
      steps(reads, original).prepare(call, tool("native_instantly_reply_to_email"), {
        reply_to_uuid: "0193a5f0-0000-7000-8000-000000000001",
        eaccount: "recruiter@example.test",
        subject: "Re: Staff engineer",
        body: { text: "Thanks" },
        open_questions: ["What is the salary?"],
      }),
    ).rejects.toThrow("Nothing was sent.");
    expect(reads).toEqual([
      {
        tool: "native_instantly_get_email",
        args: { id: "0193a5f0-0000-7000-8000-000000000001", check_sender: true },
      },
    ]);
  });

  // A re-wake or retry that answers the same candidate email again (11-30): never a second send.
  it("returns the earlier reply's state when this candidate email already has one", async () => {
    const original = {
      id: "0193a5f0-0000-7000-8000-000000000002",
      thread_id: "mail-thread",
      subject: "Staff engineer",
      eaccount: "recruiter@example.test",
      from_address_email: "candidate@example.test",
      replySenderCheck: { ready: true },
    };
    const route = {
      connectorId: "mcp",
      resourceId: "server",
      resourceRevision: 1,
      toolName: "native_instantly_reply_to_email",
    };
    const earlier = {
      id: "earlier-effect",
      status: "completed",
      request: boundDirectApprovalRequest(
        route,
        { reply_to_uuid: original.id },
        "__rakazoCatalogTool",
      ),
      result: {
        status: "sent_recorded",
        mailReplyApproval: {
          from: "recruiter@example.test",
          to: ["candidate@example.test"],
          cc: [],
          bcc: [],
          subject: "Re: Staff engineer",
          body: "A first, different answer",
          inReplyTo: {
            emailId: original.id,
            sourceId: "server",
            threadId: "mail-thread",
            subject: "Staff engineer",
            sender: "candidate@example.test",
          },
          status: "sent",
          sentAt: "2026-11-30T01:00:00.000Z",
        },
      },
      updatedAt: new Date(),
      run: { status: "completed" },
    };
    const tx = {
      $queryRaw: async () => [],
      message: { findMany: async () => [] },
      externalEffect: { findMany: async () => [earlier] },
    };
    const replies = createReplySteps({
      prisma: {
        thread: { findFirst: async () => ({ activeRecruitingRoleId: "role-1" }) },
        $transaction: async (work: (client: typeof tx) => unknown) => work(tx),
      } as unknown as Parameters<typeof createReplySteps>[0]["prisma"],
      connector: {
        async *execute() {
          yield { type: "result", data: { structuredContent: { result: original } } };
        },
      } as unknown as ConnectorProvider,
      context: async () => ({}) as AdapterContext,
    });
    expect(
      await replies.prepare(call, tool("native_instantly_reply_to_email"), {
        reply_to_uuid: original.id,
        eaccount: "recruiter@example.test",
        subject: "Re: Staff engineer",
        body: { text: "Thanks, a second answer" },
        open_questions: [],
      }),
    ).toEqual({
      settled: {
        sent: false,
        reason: "this email already has a reply",
        inReplyTo: { emailId: original.id },
        earlierReply: { status: "sent" },
      },
    });
  });

  it("leaves a Gmail reply and any other send to the sending cards", async () => {
    const reads: Array<{ tool: string; args: unknown }> = [];
    for (const args of [{ to: "a@example.test" }, { to: "a@example.test", replyThreadId: "t-1" }])
      expect(await steps(reads, {}).prepare(call, tool("send_message"), args)).toBeUndefined();
    expect(reads).toEqual([]);
  });
});

describe("the one email send", () => {
  it("keeps missing contacts visible but out of the approved list, even after a later lookup", async () => {
    const { sendEmailDefinition } = await import("./send-email.js");
    const ready = { candidate_key: "a", first_name: "Ada", email: "ada@x.test" };
    const second = { candidate_key: "b", first_name: "Bea" };
    const missing = [{ candidate_key: "c", first_name: "Cy" }, { candidate_key: "d" }];
    const additions: unknown[] = [];
    const dispatched: unknown[] = [];
    const definition = sendEmailDefinition(
      {
        prisma: {
          recruitingCandidate: {
            findMany: async () => [{ candidateKey: "d", contactName: "Dan" }],
          },
        },
      } as never,
      {
        prepareSend: async (request: unknown) => ({ request }),
        dispatch: async (request: unknown) => dispatched.push(request),
      } as never,
      {
        activate: tool("native_instantly_activate_campaign"),
        addPeople: tool("native_instantly_add_shortlist_leads"),
      },
      async (_step, args) => {
        additions.push(args.candidates);
        return {};
      },
      async (_step, args) => ({
        dryRun: true,
        wouldAdd: (args.candidates as unknown[]).includes(ready)
          ? [
              { email: ready.email, first_name: "Ada" },
              { email: "bea@x.test", first_name: "Bea", emailType: "work" },
            ]
          : [],
        resolvedEmails: { b: "bea@x.test" },
        skippedMissingEmail: ["c", "d"],
      }),
    );
    const call = { invocationId: "inv", scope: { roleId: "role-1" } } as never;
    const people = [ready, second, ...missing];
    const card = await definition.prepareSend({ people }, call);
    expect(card).toMatchObject({
      request: {
        recipients: ["ada@x.test", "bea@x.test"],
        skippedMissingEmail: ["c", "d"],
        missingEmailNames: ["Cy", "Dan"],
      },
    });
    expect(additions).toEqual([]);
    if ("request" in card) await definition.dispatch(card.request, call, "effect-1");
    expect(additions).toEqual([[ready, { ...second, email: "bea@x.test", email_type: "work" }]]);
    expect(dispatched).toEqual([{ recipients: ["ada@x.test", "bea@x.test"] }]);
    const subset = await definition.prepareSend({ people, recipients: ["Ada"] }, call);
    if ("request" in subset) await definition.dispatch(subset.request, call, "effect-2");
    expect(additions[1]).toEqual([ready]);
    expect(await definition.prepareSend({ people: missing }, call)).toMatchObject({
      settled: { sent: false, skippedMissingEmail: ["c", "d"], missingEmailNames: ["Cy", "Dan"] },
    });
    const forged = await definition.prepareSend(
      {
        recipients: ["ada@x.test"],
        add_people: { candidates: missing },
        skippedMissingEmail: ["a"],
        missingEmailNames: ["Ada"],
        resend: true,
        adding: [{ email: "other@x.test" }],
      },
      call,
    );
    expect(forged).toEqual({ request: { recipients: ["ada@x.test"] } });
    expect(await definition.prepareSend({ people: [] }, call)).toMatchObject({
      settled: { sent: false },
    });
  });

  it("adds its people only when the recruiter confirms the card", async () => {
    // Stage f2551dea: a cancelled card's eleven people stayed in the role's sending and shortlist.
    const { sendEmailDefinition } = await import("./send-email.js");
    const ran: string[] = [];
    const prepared: Record<string, unknown>[] = [];
    const dispatched: unknown[] = [];
    const activate = {
      name: "send_email",
      description: "",
      parameters: {},
      effect: "send",
      prepareSend: async (args: Record<string, unknown>) => {
        prepared.push(args);
        return { request: args, card: { title: "", recipients: [], content: "" } };
      },
      dispatch: async (request: unknown) => {
        dispatched.push(request);
        return { result: { sent: true } };
      },
    } as never;
    const people = tool("native_instantly_add_shortlist_leads", {
      inputSchema: { type: "object", properties: { candidates: { type: "array" } } },
    });
    const definition = sendEmailDefinition(
      { prisma: { recruitingCandidate: { findMany: async () => [] } } } as never,
      activate,
      { activate: tool("native_instantly_activate_campaign"), addPeople: people },
      async (_step, args, call) => {
        ran.push(`${call.invocationId}:${JSON.stringify(args)}`);
        return {};
      },
      async (_step, args) =>
        args.dry_run ? { wouldAdd: [{ email: "cy@x.test", first_name: "Cy" }] } : undefined,
    );
    const call = { invocationId: "inv", scope: { roleId: "role-1" } } as never;
    const candidate = { candidate_key: "cy", email: "cy@x.test", first_name: "Cy" };
    await definition.prepareSend({ people: [candidate] }, call);
    expect(ran).toEqual([]);
    expect(prepared[0]).toMatchObject({
      recipients: ["cy@x.test"],
      adding: [{ email: "cy@x.test", first_name: "Cy" }],
    });
    await definition.dispatch(prepared[0] as never, call, "effect-1");
    expect(ran).toEqual([`inv:people:${JSON.stringify({ candidates: [candidate] })}`]);
    expect(dispatched).toEqual([{ recipients: ["cy@x.test"] }]);
  });
});

// A sending address is read without friction; creating one (a paid mailbox order) or selecting
// one (who sends) runs only through its card, and a declined card changes nothing.
describe("choosing a sending address", () => {
  function sender(decision: ConfirmationDecision) {
    const calls: { args: Record<string, unknown>; context: AdapterContext }[] = [];
    const connector = {
      execute: vi.fn(async function* (call: { args: Record<string, unknown> }, context: AdapterContext) {
        calls.push({ args: call.args, context });
        yield { type: "result" as const, data: { ok: true } };
      }),
    };
    const effects = {
      claim: vi.fn(async () => ({ effectId: "effect-1" })),
      begin: vi.fn(async () => true),
      complete: vi.fn(async () => undefined),
      outcome: vi.fn(),
    };
    const prisma = {
      recruitingSendingMailbox: {
        findMany: vi.fn(async () => [{ email: "jo@send.example.test", displayName: "Jo", domain: "send.example.test", attached: false, emailProvider: null }]),
      },
      externalEffect: {
        findUniqueOrThrow: vi.fn(async () => ({
          idempotencyKey: "key", spaceId: "space", status: "approved", result: null, createdAt: new Date(),
        })),
        findUnique: vi.fn(async () => null),
        count: vi.fn(async () => 0),
      },
    };
    const deps = {
      prisma,
      connector,
      effects,
      context: async () => ({ spaceId: "space", userId: "user", runId: "run-1", botId: "bot" }),
    };
    const [definition] = connectorDefinitions(
      deps as never,
      [
        tool("mcp__mail__ensure_sender", {
          readOnly: false,
          route: { connectorId: "mcp", toolName: "native_instantly_ensure_sender", resourceId: "mail" },
        }),
      ],
      new Map([["mail", INSTANTLY_MCP_ENDPOINT]]),
    );
    const decide = vi.fn(async (_input: unknown) => decision);
    const { tools } = buildOperations([definition!], {
      services: {
        effects: deps.effects,
        confirmation: { parameter: { type: "object" }, split: (args: Record<string, unknown>) => ({ args }), decide },
      } as never,
    });
    const run = (args: Record<string, unknown>) =>
      tools[0]!.execute(args, {
        scope: { spaceId: "space", userId: "user", botId: "bot", threadId: "thread", sessionId: "s", roleId: null, hideVendors: true },
        toolCallId: "call",
        invocationId: "inv",
        operationId: "run-1",
        signal: new AbortController().signal,
        progress: vi.fn(),
        memo: { getMemo: vi.fn(), setMemo: vi.fn() },
      });
    return { run, decide, calls };
  }

  it("reads and proposes with no card", async () => {
    const { run, decide, calls } = sender({ kind: "settled", result: {} });
    await run({ operation: "read" });
    expect(decide).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.context.senderConfirmationEffectId).toBeUndefined();
  });

  it("shows a card for a select and runs nothing until it is answered", async () => {
    const { run, decide, calls } = sender({
      kind: "card",
      effectId: "effect-1",
      result: { content: [{ type: "text", text: "Card shown." }], details: {} },
    });
    const result = await run({ operation: "select", email: "jo@send.example.test" });
    expect(decide).toHaveBeenCalledOnce();
    expect(decide.mock.calls[0]![0]).toMatchObject({
      send: { display: { instantlySender: { email: "jo@send.example.test", displayName: "Jo", select: true } } },
    });
    expect(result).toMatchObject({ terminate: true });
    expect(calls).toHaveLength(0);
  });

  it("changes nothing when the card is declined", async () => {
    const { run, calls } = sender({
      kind: "settled",
      result: { content: [{ type: "text", text: "Declined." }], details: { approved: false } },
    });
    await run({ operation: "select", email: "jo@send.example.test" });
    expect(calls).toHaveLength(0);
  });

  it("dispatches an approved select with the card's evidence for the sender check", async () => {
    const { run, calls } = sender({
      kind: "confirmed",
      effectId: "effect-1",
      request: { operation: "select", email: "jo@send.example.test" },
    });
    await run({ operation: "select", email: "jo@send.example.test" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toMatchObject({ operation: "select", email: "jo@send.example.test" });
    expect(calls[0]!.context.senderConfirmationEffectId).toBe("effect-1");
  });
});
