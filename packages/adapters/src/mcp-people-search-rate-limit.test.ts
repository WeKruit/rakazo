import type { AdapterContext, ConnectorEvent } from "@rakazo/adapter-kit";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadMcpCredentialRecord,
  McpConnector,
  PATH_REFUSAL_NOTE,
  PLATFORM_PEOPLE_SEARCH_ENDPOINT,
} from "./mcp-connector.js";
import { peopleSearchRunFailure, platformToolFailure } from "./platform-tool-text.js";
import { PROVIDER_LIMIT_FIRST_PAUSE_MS, providerLimitMessage } from "./provider-limit.js";

const success = { content: [{ type: "text", text: '{"results":[]}' }] };
const context = {
  operationId: "search-test",
  traceId: "search-test",
  spaceId: "test-space",
  userId: "test-user",
  botId: "test-bot",
  signal: new AbortController().signal,
} satisfies AdapterContext;

function fixture(
  replies: Array<number | Record<string, unknown> | Error>,
  options: {
    endpoint?: string;
    toolName?: string;
    args?: Record<string, unknown>;
    prisma?: Record<string, unknown>;
  } = {},
) {
  const server = {
    id: "test-search-server",
    slug: "people-search",
    name: "People search",
    transport: "streamable_http",
    endpoint: options.endpoint ?? PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    secretId: null,
    revision: 1,
    args: [],
  };
  const assignment = {
    server,
    serverId: server.id,
    spaceId: context.spaceId,
    userId: context.userId,
    botId: context.botId,
    allowAllTools: true,
    allowedTools: [],
  };
  const findFirst = vi.fn(async () => assignment as typeof assignment | null);
  const calls: Array<{ at: number; name: string; args: unknown }> = [];
  const urls: string[] = [];
  const controller = new AbortController();
  const connector = new McpConnector({ botMcpServer: { findFirst }, ...options.prisma } as never, {} as never, {
    network: {
      resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        urls.push(request.url);
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const message = JSON.parse(await request.text());
        if (message.method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            },
          });
        if (message.method === "tools/call") {
          calls.push({
            at: Date.now(),
            name: message.params.name,
            args: message.params.arguments,
          });
          const reply = replies[calls.length - 1] ?? success;
          if (reply instanceof Error) throw reply;
          if (typeof reply === "number")
            return new Response("Request rejected; HTTP 429 mentioned in response text", {
              status: reply,
            });
          return Response.json({ jsonrpc: "2.0", id: message.id, result: reply });
        }
        return new Response(null, { status: 202 });
      },
    },
  });
  const toolName = options.toolName ?? "web_search_advanced_exa";
  const read = async () => {
    const events: ConnectorEvent[] = [];
    for await (const event of connector.execute(
      {
        tool: `mcp__people-search__${toolName}`,
        executionId: "search-call",
        route: {
          connectorId: "mcp",
          resourceId: server.id,
          resourceRevision: 1,
          toolName,
        },
        args:
          options.args ??
          (toolName === "get_enrichment_results"
            ? { enrichment_id: "lookup-1" }
            : { query: "test role", category: "people", numResults: 25 }),
      },
      { ...context, signal: controller.signal },
    ))
      events.push(event);
    return events;
  };
  return { calls, urls, read, connector, controller, findFirst };
}

beforeEach(() => {
  vi.stubEnv("EXA_API_KEY", "fake-search-key");
  vi.stubEnv("FULLENRICH_API_KEY", "fake-enrich-key");
  vi.useFakeTimers();
  vi.setSystemTime(0);
  // No jitter, so each wait is exactly the backoff step.
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("people search run refusals", () => {
  // Round BL 12-11: a continuation named a run still in progress and the model read only HTTP 400.
  // Development standard 11: the agent reads the provider's whole answer, brand-neutral.
  it("gives the agent the provider's whole answer", () => {
    const refused = {
      status: 400,
      error: { error: { type: "INVALID_REQUEST", code: "PREVIOUS_RUN_NOT_COMPLETED", message: "Run run_1 is still running on Exa" } },
    };
    expect(peopleSearchRunFailure(refused)).toBe(
      'The people search returned HTTP 400. Its answer: {"error":{"type":"INVALID_REQUEST","code":"PREVIOUS_RUN_NOT_COMPLETED","message":"Run run_1 is still running on people search"}}',
    );
    expect(peopleSearchRunFailure({ status: 502, error: "Bad gateway" })).toBe(
      "The people search returned HTTP 502. Its answer: Bad gateway",
    );
  });
});

describe("people search rate limits", () => {
  it("warns once per process for keyless connections, without logging credential material", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "people-search-test", sinks: [sink] }));
    const official = {
      secretId: null,
      transport: "streamable_http",
      endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    };
    try {
      const keyed = await loadMcpCredentialRecord({} as never, {} as never, official, context);
      expect(JSON.parse(keyed.plaintext!)).toEqual({ headers: { "x-api-key": "fake-search-key" } });
      vi.stubEnv("EXA_API_KEY", "");
      await loadMcpCredentialRecord(
        {
          secret: { findFirst: async () => ({ id: "test-secret", ciphertext: "fake-ref" }) },
        } as never,
        { load: async () => '{"headers":{"x-api-key":"fake-personal-key"}}' } as never,
        { ...official, secretId: "test-secret" },
        context,
      );
      expect(sink.events).toHaveLength(0);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const keyless = await loadMcpCredentialRecord({} as never, {} as never, official, context);
        expect(keyless.plaintext).toBeUndefined();
      }
      expect(sink.events).toHaveLength(1);
      expect(sink.events[0]).toMatchObject({
        message: "people_search.keyless",
        rateLimit: "shared free tier",
      });
      const log = JSON.stringify(sink.events);
      expect(log).not.toContain("fake-search-key");
      expect(log).not.toContain("fake-personal-key");
      expect(log).not.toContain("fake-ref");
    } finally {
      installLogger(previous);
    }
  });

  it("retries HTTP 429 after 1 s and 2 s, then returns the original successful result", async () => {
    const f = fixture([429, 429, success]);
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(f.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(f.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual([{ type: "result", data: success }]);
      expect(f.calls.map(({ at }) => at)).toEqual([0, 1_000, 3_000]);
      expect(
        f.calls.every(({ args }) => JSON.stringify(args) === JSON.stringify(f.calls[0]!.args)),
      ).toBe(true);
      expect(f.findFirst).toHaveBeenCalledTimes(3);
    } finally {
      await f.connector.close();
    }
  });

  it.each([
    { content: [{ type: "text", text: "429 Too Many Requests" }] },
    {
      content: [
        {
          type: "text",
          text: "web_search_advanced_exa error (429): Rate limit exceeded: 10 requests per second",
        },
      ],
    },
    { content: [{ type: "text", text: "You have hit the free MCP rate limit" }] },
    { content: [{ type: "text", text: '{"status":429,"message":"slow down"}' }] },
    { content: [], structuredContent: { statusCode: 429 } },
  ])("retries a failed tool result that explicitly reports a rate limit: %j", async (result) => {
    const f = fixture([{ ...result, isError: true }, success]);
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual([{ type: "result", data: success }]);
      expect(f.calls.map(({ at }) => at)).toEqual([0, 1_000]);
    } finally {
      await f.connector.close();
    }
  });

  it("reports exhausted rate limits as a definite error, with bounded retries and safe diagnostics", async () => {
    // 1, 2, 4 and 8 s, then 15 s steps, within two minutes: eleven retries, twelve calls.
    const waits = [1_000, 2_000, 4_000, 8_000, ...Array(7).fill(15_000)];
    const f = fixture(Array(waits.length + 1).fill(429));
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "people-search-test", sinks: [sink] }));
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toEqual([
        {
          type: "error",
          status: 429,
          message: "People search is rate-limited (HTTP 429); retry later.",
        },
      ]);
      expect(f.calls).toHaveLength(waits.length + 1);
      expect(
        sink.events.map(({ message, attempt, retryMs, exhausted }) => ({
          message,
          attempt,
          retryMs,
          exhausted,
        })),
      ).toEqual([
        ...waits.map((retryMs, index) => ({
          message: "people_search.rate_limited",
          attempt: index + 1,
          retryMs,
          exhausted: false,
        })),
        {
          message: "people_search.rate_limited",
          attempt: waits.length + 1,
          retryMs: 0,
          exhausted: true,
        },
        { message: "mcp.call.failed" },
      ]);
      expect(JSON.stringify(sink.events)).not.toContain("fake-search-key");
      expect(JSON.stringify(sink.events)).not.toContain("test role");
    } finally {
      await f.connector.close();
      installLogger(previous);
    }
  });

  it("stops during backoff as soon as the run is cancelled", async () => {
    const f = fixture([429]);
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toHaveLength(1);
      f.controller.abort(new Error("run cancelled"));
      expect(await pending).toEqual([{ type: "error", message: "run cancelled" }]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.connector.close();
    }
  });

  it("does not dispatch a retry after the assignment is revoked during backoff", async () => {
    const f = fixture([429]);
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(0);
      f.findFirst.mockResolvedValue(null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual([
        {
          type: "error",
          message: `MCP tool is not assigned to this bot. ${PATH_REFUSAL_NOTE}`,
        },
      ]);
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.connector.close();
    }
  });

  it.each([400, 401, 403, 500])(
    "does not retry HTTP %s even when its body mentions 429",
    async (status) => {
      const f = fixture([status]);
      try {
        const result = await f.read();
        expect(result).toEqual([expect.objectContaining({ type: "error" })]);
        expect(f.calls).toHaveLength(1);
      } finally {
        await f.connector.close();
      }
    },
  );

  // Staging 11-16: a dropped connection left searches "uncertain", so they were never run again.
  it("searches again once on a fresh connection after the connection drops", async () => {
    const f = fixture([new Error("socket disconnected")]);
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pending).toEqual([{ type: "result", data: success }]);
      expect(f.calls).toHaveLength(2);
    } finally {
      await f.connector.close();
    }
  });

  it("reports a search that drops twice as a plain failure the agent can retry", async () => {
    const f = fixture([new Error("socket disconnected"), new Error("socket disconnected")]);
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pending).toEqual([
        { type: "error", message: platformToolFailure("people_search", "Could not reach people search: socket disconnected") },
      ]);
      expect(f.calls).toHaveLength(2);
    } finally {
      await f.connector.close();
    }
  });

  it("keeps an unrelated service's transport failure uncertain and does not retry it", async () => {
    const f = fixture([new Error("socket disconnected")], {
      endpoint: "https://mcp.example.test/mcp",
      toolName: "send_email",
    });
    try {
      expect(await f.read()).toEqual([expect.objectContaining({ outcome: "uncertain" })]);
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.connector.close();
    }
  });

  it.each([{ toolName: "send_email" }, { endpoint: "https://mcp.example.test/mcp" }])(
    "does not retry another tool or service: %j",
    async (options) => {
      const f = fixture([429], options);
      try {
        expect(await f.read()).toEqual([
          expect.objectContaining({ type: "error", outcome: "uncertain" }),
        ]);
        expect(f.calls).toHaveLength(1);
      } finally {
        await f.connector.close();
      }
    },
  );

  // 12-06: Gmail's daily quota answered 429 and scheduled reads kept calling it every few minutes.
  it.each([
    429,
    {
      isError: true,
      content: [
        {
          type: "text",
          text: "Error calling tool 'list_emails': HTTP 429: Too Many Requests: Daily API limit exceeded.",
        },
      ],
    },
  ])("leaves a service that answered 429 alone until its window ends: %j", async (reply) => {
    const f = fixture([reply], { endpoint: "https://mcp.example.test/mcp" });
    try {
      await f.read();
      expect(await f.read()).toEqual([
        {
          type: "error",
          message: providerLimitMessage("People search", PROVIDER_LIMIT_FIRST_PAUSE_MS),
        },
      ]);
      expect(f.calls).toHaveLength(1);
      vi.setSystemTime(PROVIDER_LIMIT_FIRST_PAUSE_MS);
      expect(await f.read()).toEqual([{ type: "result", data: success }]);
      expect(f.calls).toHaveLength(2);
    } finally {
      await f.connector.close();
    }
  });

  it.each([
    { content: [{ type: "text", text: "A profile mentions HTTP 429 and free MCP rate limit" }] },
  ])("preserves successful search text: %j", async (result) => {
    const f = fixture([result]);
    try {
      expect(await f.read()).toEqual([{ type: "result", data: result }]);
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.connector.close();
    }
  });

  // The model reads the service's own answer (development standard 11).
  it.each([
    { content: [{ type: "text", text: "No results" }], isError: true },
    { content: [{ type: "text", text: "Request 429 was invalid" }], isError: true },
  ])("states a non-rate-limit tool error as a fact, not retried: %j", async (result) => {
    const f = fixture([result]);
    try {
      expect(await f.read()).toEqual([
        {
          type: "result",
          data: {
            content: [{ type: "text", text: platformToolFailure("people_search", result.content[0]!.text) }],
            isError: true,
          },
        },
      ]);
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.connector.close();
    }
  });
});

describe("people search agent runs", () => {
  it("offers the agent run only with a key and prevents an unreserved paid dispatch", async () => {
    const created: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      created.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return Response.json({ id: "agent_run_1", status: "queued" });
    });
    const f = fixture([], { toolName: "agent_run" });
    const reading = f.read();
    await vi.advanceTimersByTimeAsync(1_000);
    const events = await reading;
    vi.unstubAllGlobals();
    expect(events.at(-1)).toMatchObject({ type: "error" });
    expect(JSON.stringify(events.at(-1))).toContain("role");
    // The native paid run has no dependency on MCP discovery. Ordinary reads still use MCP.
    expect(f.urls).toEqual([]);
    expect(f.calls).toEqual([]);
    const keyedRead = fixture([]);
    await keyedRead.read();
    expect(new URL(keyedRead.urls[0]!).searchParams.get("tools")).toBe(
      "web_search_exa,web_search_advanced_exa,agent_run",
    );
    expect(created).toEqual([]);
    vi.stubEnv("EXA_API_KEY", "");
    const keyless = fixture([]);
    await keyless.read();
    expect(new URL(keyless.urls[0]!).searchParams.get("tools")).toBe(
      "web_search_exa,web_search_advanced_exa",
    );
  });
});

describe("people search run statuses", () => {
  // The status a GET of an existing run actually answered, carried as its own field.
  const owned = {
    $queryRaw: async () => [
      {
        id: "receipt-1",
        createdAt: new Date(0),
        request: [
          "__rakazoCatalogTool",
          "direct",
          {
            route: {
              connectorId: "mcp",
              resourceId: "test-search-server",
              resourceRevision: 1,
              toolName: "agent_run",
            },
            args: {},
          },
        ],
        result: { content: [{ type: "text", text: '{"id":"agent_run_1","status":"running"}' }] },
      },
    ],
  };
  const reading = (fetch: (url: string, init?: RequestInit) => Promise<Response>) => {
    const requests: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method });
      return fetch(String(input), init);
    });
    const f = fixture([], {
      toolName: "agent_run",
      args: { runId: "agent_run_1" },
      prisma: owned,
    });
    return { f, requests };
  };
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { status: 422, body: { message: "Invalid run id mentioning HTTP 402" } },
    { status: 402, body: { message: "Payment Required" } },
    { status: 404, body: { message: "Not found" } },
    { status: 503, body: "Service unavailable with 429 too many requests" },
  ])("returns GET HTTP $status as the run's own status", async ({ status, body }) => {
    const { f, requests } = reading(async () =>
      typeof body === "string"
        ? new Response(body, { status })
        : Response.json(body, { status }),
    );
    try {
      const events = await f.read();
      expect(events).toEqual([
        {
          type: "error",
          status,
          message: peopleSearchRunFailure({ status, error: body }),
        },
      ]);
      expect(requests).toEqual([
        { url: "https://api.exa.ai/agent/runs/agent_run_1", method: "GET" },
      ]);
      expect(f.calls).toEqual([]);
    } finally {
      await f.connector.close();
    }
  });

  it("returns an exhausted GET rate limit with its actual 429, on the same backoff", async () => {
    const { f, requests } = reading(async () =>
      Response.json({ message: "slow down" }, { status: 429 }),
    );
    try {
      const pending = f.read();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toEqual([
        {
          type: "error",
          status: 429,
          message: "People search is rate-limited (HTTP 429); retry later.",
        },
      ]);
      expect(requests).toHaveLength(12);
    } finally {
      await f.connector.close();
    }
  });
});
