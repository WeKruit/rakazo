import { expect, vi } from "vitest";
import { McpConnector } from "../mcp-connector.js";

export const SERVER = {
  id: "server-1",
  slug: "demo",
  transport: "streamable_http",
  endpoint: "https://mcp.example.test/mcp",
  secretId: null,
  args: [],
  revision: 1,
};

export const ASSIGNMENT = {
  botId: "bot-1",
  serverId: "server-1",
  spaceId: "w1",
  userId: "u1",
  allowAllTools: true,
  allowedTools: [],
  server: SERVER,
};

export const TEST_NETWORK = {
  // Read the global per call so a fetch stubbed after construction still wins.
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

export function logicalHref(input: string | URL | Request, init?: RequestInit): string {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? String(input) : input.url,
  );
  const host = new Headers(input instanceof Request ? input.headers : init?.headers).get("host");
  if (host) url.host = host;
  return url.href;
}

export function mcpFetch(
  state: {
    failNext: boolean;
    initializations: number;
    headers?: Record<string, string>[];
    tools?: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>;
    calls?: string[];
    callError?: Error;
    callResult?: Record<string, unknown>;
    /** tools/call never answers until the request is aborted. */
    hang?: boolean;
  },
  expectedUrl = "https://mcp.example.test/mcp",
) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    state.headers?.push(Object.fromEntries(request.headers.entries()));
    if (logicalHref(input, init) !== expectedUrl)
      throw new Error(`Unexpected request: ${logicalHref(input, init)}`);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (state.failNext) return new Response("boom", { status: 500 });
    const message = JSON.parse(await request.text()) as {
      id?: number;
      method?: string;
      params?: { name?: string };
    };
    if (message.method === "initialize") {
      state.initializations += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" },
        },
      });
    }
    if (message.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: state.tools ?? [{ name: "echo", inputSchema: { type: "object" } }],
        },
      });
    }
    if (message.method === "tools/call") {
      if (message.params?.name) state.calls?.push(message.params.name);
      if (state.callError) throw state.callError;
      if (state.hang)
        return new Promise<Response>((_, reject) =>
          request.signal.addEventListener("abort", () => reject(request.signal.reason)),
        );
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: state.callResult ?? { content: [{ type: "text", text: "ok" }] },
      });
    }
    return new Response(null, { status: 202 });
  });
}

export const threadHistoryRoute = {
  connectorId: "mcp",
  resourceId: SERVER.id,
  resourceRevision: 1,
  toolName: "native_instantly_get_thread_history",
};
export const threadHistoryAnchor = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  organization_id: "123e4567-e89b-42d3-a456-426614174001",
  campaign_id: "123e4567-e89b-42d3-a456-426614174002",
  timestamp_created: "2026-10-22T10:00:00Z",
  timestamp_email: "2026-10-22T10:00:00Z",
  message_id: "<original@example.test>",
  thread_id: "opaque:thread + original",
  eaccount: "team@example.test",
  from_address_email: "person@example.test",
  to_address_email_list: "team@example.test",
  subject: "Original reply",
  body: { text: "Full original reply" },
  ue_type: 2,
};
export function mailboxResponse(encodedEmail: string, accounts: string[], pending = false) {
  const email = decodeURIComponent(encodedEmail);
  return accounts.includes(email)
    ? Response.json({ email, status: 1, setup_pending: pending })
    : new Response("{}", { status: 404 });
}

export function createInstantlyMailboxFixture(endpoint = "https://mcp.instantly.ai/mcp") {
  const context = {
    userId: "u1",
    spaceId: "w1",
    botId: "bot-1",
    signal: new AbortController().signal,
  };
  const server = {
    ...SERVER,
    userId: context.userId,
    spaceId: context.spaceId,
    enabled: true,
    endpoint,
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
    material: undefined as Record<string, unknown> | undefined,
    available: true,
    failNext: false,
    initializations: 0,
    calls: [] as string[],
    tools: ["get_email", "list_emails"].map((name) => ({
      name,
      inputSchema: { type: "object" },
    })),
    callResult: { content: [], structuredContent: structuredClone(threadHistoryAnchor) },
    page: { items: [structuredClone(threadHistoryAnchor)] } as Record<string, unknown>,
    status: 200,
    accounts: [] as string[],
    mailboxes: [] as string[],
    campaigns: {} as Record<string, unknown>,
    afterAnchor: () => {},
    afterRest: () => {},
  };
  const prisma = {
    recruitingInboxMessage: { findFirst: vi.fn(async () => null) },
    recruitingRole: { findFirst: vi.fn(async () => null) },
    // The conversation's recent human messages and handed-over briefs.
    message: { findMany: vi.fn(async (_args?: unknown) => [] as unknown[]) },
    botMcpServer: {
      findMany: vi.fn(async () => (state.available ? [assignment] : [])),
      findFirst: vi.fn(async ({ where }) =>
        state.available &&
        where.userId === context.userId &&
        where.spaceId === context.spaceId &&
        where.botId === context.botId &&
        where.serverId === server.id &&
        server.enabled !== false
          ? assignment
          : null,
      ),
    },
    secret: {
      findFirst: vi.fn(async ({ where }) =>
        where.id === server.secretId &&
        where.userId === context.userId &&
        where.spaceId === context.spaceId
          ? { id: server.secretId, ciphertext: "encrypted-record" }
          : null,
      ),
    },
    mcpServer: {
      findFirst: vi.fn(async ({ where }) =>
        where.id === server.id &&
        where.userId === context.userId &&
        where.spaceId === context.spaceId &&
        where.endpoint === server.endpoint &&
        where.transport === server.transport
          ? server
          : null,
      ),
    },
  };
  const secrets = {
    load: vi.fn(async () => JSON.stringify(state.material ?? { secret: state.key })),
  };
  const native = mcpFetch(state, server.endpoint);
  const rest = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.method).toBe("GET");
    expect(new URL(request.url).origin).toBe("https://api.instantly.ai");
    expect(request.headers.get("authorization")).toBe(`Bearer ${state.key}`);
    if (new URL(request.url).pathname === "/api/v2/accounts")
      return Response.json({ items: state.mailboxes.map((email) => ({ email })) });
    const account = new URL(request.url).pathname.match(/^\/api\/v2\/accounts\/(.+)$/);
    if (account) return mailboxResponse(account[1]!, state.accounts);
    const campaign = new URL(request.url).pathname.match(/^\/api\/v2\/campaigns\/(.+)$/);
    if (campaign) {
      const body = state.campaigns[decodeURIComponent(campaign[1]!)];
      return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
    }
    if (new URL(request.url).pathname === `/api/v2/emails/${threadHistoryAnchor.id}`)
      return Response.json(state.callResult.structuredContent);
    expect(new URL(request.url).pathname).toBe("/api/v2/emails");
    state.afterRest();
    return new Response(JSON.stringify(state.page), { status: state.status });
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(logicalHref(input, init)).origin === "https://api.instantly.ai")
        return rest(input, init);
      const response = await native(input, init);
      const request = new Request(input, init);
      if (request.method === "POST") {
        const rpc = await request.json();
        if (rpc.method === "tools/call") state.afterAnchor();
      }
      return response;
    }),
  );
  const connector = new McpConnector(prisma as never, secrets as never, {
    network: TEST_NETWORK,
  });
  const collect = async (
    args: Record<string, unknown> = { anchor_id: threadHistoryAnchor.id },
    callRoute = threadHistoryRoute,
    actor = context,
  ) => {
    const events = [];
    for await (const event of connector.execute(
      {
        tool: "instantly__demo__get_thread_history",
        route: callRoute,
        args,
        executionId: "thread-read",
      },
      actor as never,
    ))
      events.push(event);
    return events;
  };
  const discover = async (toolName: string, args: Record<string, unknown> = {}) => {
    const tools = await connector.discoverTools(context as never);
    const direct = tools.find((tool) => tool.route?.toolName === toolName);
    if (direct) return direct;
    const execute = tools.find((tool) => tool.route?.toolName === "__catalog_execute");
    if (!execute) return undefined;
    return (
      await connector.resolveCall(
        {
          tool: execute.name,
          route: execute.route,
          executionId: "fixture-discovery",
          args: { id: `${server.id}:${toolName}`, arguments: args },
        },
        context as never,
      )
    )?.tool;
  };
  return {
    connector,
    context,
    state,
    server,
    assignment,
    prisma,
    secrets,
    rest,
    collect,
    discover,
  };
}
