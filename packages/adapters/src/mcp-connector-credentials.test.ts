import { IsolationError } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasPlatformMcpCredential,
  loadMcpCredentialRecord,
  McpConnector,
  requireMcpToolAssignment,
  sharedInstantlyAccount,
} from "./mcp-connector.js";
import { ASSIGNMENT, mcpFetch, SERVER, TEST_NETWORK } from "./testing/mcp-connector-fixture.js";

afterEach(() => vi.unstubAllGlobals());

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

describe("MCP assignment denial identity", () => {
  it.each(["context", "assignment", "revision"])(
    "classifies %s denial without changing its message",
    async (failure) => {
      const findFirst = vi.fn(async () => (failure === "assignment" ? null : ASSIGNMENT));
      const context = {
        spaceId: "w1",
        userId: "u1",
        ...(failure === "context" ? {} : { botId: "bot-1" }),
      };
      await expect(
        requireMcpToolAssignment(
          { botMcpServer: { findFirst } } as never,
          context as never,
          { resourceId: SERVER.id, resourceRevision: failure === "revision" ? 2 : 1 },
          "tool",
        ),
      ).rejects.toMatchObject({
        name: "IsolationError",
        message:
          failure === "context"
            ? "MCP tools require a bot context"
            : failure === "assignment"
              ? "MCP tool is not assigned to this bot"
              : "MCP server changed; rediscover the tool before trying again",
      });
    },
  );
  it("maps local Instantly tools to the assigned get_email + list_emails gate on the official server", async () => {
    const check = (allowedTools: string[], endpoint = "https://mcp.instantly.ai/mcp") =>
      requireMcpToolAssignment(
        {
          botMcpServer: {
            findFirst: vi.fn(async () => ({
              ...ASSIGNMENT,
              allowAllTools: false,
              allowedTools,
              server: { ...SERVER, endpoint },
            })),
          },
        } as never,
        { spaceId: "w1", userId: "u1", botId: "bot-1" } as never,
        { resourceId: SERVER.id, resourceRevision: 1 },
        "native_instantly_ensure_role_campaign",
      );
    await expect(check(["get_email", "list_emails"])).resolves.toMatchObject({ botId: "bot-1" });
    for (const denied of [
      check([]),
      check(["get_email"]),
      check(["get_email", "list_emails"], SERVER.endpoint),
    ])
      await expect(denied).rejects.toMatchObject({
        name: "IsolationError",
        message: "MCP tool is not assigned to this bot",
      });
  });
  it("preserves an unexpected lookup failure by identity", async () => {
    const error = new Error("Database unavailable");
    const failure = requireMcpToolAssignment(
      { botMcpServer: { findFirst: vi.fn().mockRejectedValue(error) } } as never,
      { botId: "bot-1" } as never,
      { resourceId: SERVER.id, resourceRevision: 1 },
      "tool",
    );
    await expect(failure).rejects.toBe(error);
    expect(error).not.toBeInstanceOf(IsolationError);
  });
});

describe("deployment Instantly credentials", () => {
  afterEach(() => vi.unstubAllEnvs());
  const context = {
    userId: "new-user",
    spaceId: "private-space",
    signal: new AbortController().signal,
  };
  const server = {
    secretId: "saved-secret",
    transport: "streamable_http",
    endpoint: "https://mcp.instantly.ai/mcp",
  };

  it("uses the product's account for every user, even one holding an old saved key", async () => {
    vi.stubEnv("INSTANTLY_API_KEY", "platform-mail-key");
    const findFirst = vi.fn();
    const load = vi.fn();
    const result = await loadMcpCredentialRecord(
      { secret: { findFirst } } as never,
      { load } as never,
      server,
      context as never,
    );
    expect(JSON.parse(result.plaintext!)).toEqual({ secret: "platform-mail-key" });
    expect(result.secret).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(hasPlatformMcpCredential(server)).toBe(true);
    expect(sharedInstantlyAccount(server)).toBe(true);
  });

  it("keeps the user's own key when the deployment has no account", async () => {
    vi.stubEnv("INSTANTLY_API_KEY", " ");
    const row = { id: "saved-secret", ciphertext: "encrypted-reference" };
    const load = vi.fn().mockResolvedValue('{"secret":"own-key"}');
    const result = await loadMcpCredentialRecord(
      { secret: { findFirst: vi.fn().mockResolvedValue(row) } } as never,
      { load } as never,
      server,
      context as never,
    );
    expect(JSON.parse(result.plaintext!)).toEqual({ secret: "own-key" });
    expect(hasPlatformMcpCredential({ ...server, secretId: null })).toBe(false);
    expect(sharedInstantlyAccount(server)).toBe(false);
  });
});

it("refuses a direct contact-lookup service call before connecting or loading credentials", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const load = vi.fn();
  const connector = new McpConnector(
    {
      botMcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          ...ASSIGNMENT,
          server: { ...SERVER, endpoint: "https://mcp.fullenrich.com/mcp" },
        }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    } as never,
    { load } as never,
    { network: TEST_NETWORK },
  );
  try {
    const events = [];
    for await (const event of connector.execute(
      {
        tool: "mcp__fullenrich__get_enrichment_results",
        executionId: "unowned-job",
        route: {
          connectorId: "mcp",
          resourceId: SERVER.id,
          resourceRevision: 1,
          toolName: "get_enrichment_results",
        },
        args: { enrichment_id: "foreign-job" },
      },
      {
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never,
    ))
      events.push(event);
    expect(events).toEqual([
      expect.objectContaining({
        type: "error",
        message: expect.stringMatching(/go through find_emails/),
      }),
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  } finally {
    await connector.close();
  }
});

describe("deployment contact enrichment", () => {
  afterEach(() => vi.unstubAllEnvs());
  const context = { userId: "user", spaceId: "space", signal: new AbortController().signal };
  const saved = {
    secretId: "saved-secret",
    transport: "streamable_http",
    endpoint: "https://mcp.fullenrich.com/mcp",
  };

  it.each(["unassigned", "unconfigured", "request_connection diagnostic"])(
    "reports contact lookup setup before any provider call (%s)",
    async (cause) => {
      vi.stubEnv("FULLENRICH_API_KEY", "");
      const fetch = vi.fn();
      const diagnostic = "Invalid request_connection field in lookup metadata";
      const findFirst = cause === "request_connection diagnostic"
        ? vi.fn().mockRejectedValue(new Error(diagnostic))
        : vi.fn().mockResolvedValue(cause === "unassigned" ? null : {
            ...ASSIGNMENT, server: { ...SERVER, endpoint: saved.endpoint },
          });
      const connector = new McpConnector({
        botMcpServer: { findFirst },
        $queryRaw: vi.fn(async (query) =>
          JSON.stringify(query).includes("rakazo_account_plan") ? [UNLIMITED_PLAN] : [],
        ),
        recruitingCandidateOccurrence: { findMany: vi.fn().mockResolvedValue([]) },
      } as never, {} as never, { network: { ...TEST_NETWORK, fetch } });
      try {
        const events = [];
        for await (const event of connector.execute({
          tool: "mcp__contacts__find_emails",
          executionId: "lookup",
          route: { connectorId: "mcp", resourceId: SERVER.id, resourceRevision: SERVER.revision, toolName: "native_find_emails" },
          args: { people: [{ name: "Test", linkedin_url: "https://www.linkedin.com/in/test" }] },
        }, { ...context, botId: ASSIGNMENT.botId } as never)) events.push(event);
        expect(fetch).not.toHaveBeenCalled();
        if (cause === "request_connection diagnostic") {
          expect(events).toEqual([{ type: "error", message: "Contact lookup failed. " + diagnostic }]);
        } else {
          expect(events).toMatchObject([{ type: "error", code: "not_configured", nextStep: expect.stringContaining("platform administrator") }]);
          expect(JSON.stringify(events)).not.toMatch(/request_connection|receipt|API_KEY/);
        }
      } finally {
        await connector.close();
      }
    },
  );

  it("uses the product's key even for an account holding an old or undecryptable saved key", async () => {
    vi.stubEnv("FULLENRICH_API_KEY", "platform-enrich-key");
    const findFirst = vi.fn();
    const load = vi
      .fn()
      .mockRejectedValue(new Error("Unsupported state or unable to authenticate data"));
    const result = await loadMcpCredentialRecord(
      { secret: { findFirst } } as never,
      { load } as never,
      saved,
      context as never,
    );
    expect(JSON.parse(result.plaintext!)).toEqual({ secret: "platform-enrich-key" });
    expect(result.secret).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(hasPlatformMcpCredential(saved)).toBe(true);
  });
});

describe.each([
  ["FullEnrich", "https://mcp.fullenrich.com/mcp", "FULLENRICH_API_KEY", "Contact enrichment"],
])("deployment %s credentials", (name, endpoint, env, label) => {
  afterEach(() => vi.unstubAllEnvs());
  const context = {
    userId: "new-user",
    spaceId: "private-space",
    signal: new AbortController().signal,
  };
  const official = {
    secretId: null,
    transport: "streamable_http",
    endpoint,
  };

  it("supplies the platform key in memory without loading or copying another account's secret", async () => {
    vi.stubEnv(env, "platform-service-key");
    const findFirst = vi.fn();
    const load = vi.fn();
    const result = await loadMcpCredentialRecord(
      { secret: { findFirst } } as never,
      { load } as never,
      official,
      context as never,
    );
    expect(JSON.parse(result.plaintext!)).toEqual({ secret: "platform-service-key" });
    expect(result.secret).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    "https://other.example.test/mcp",
    "https://mcp.fullenrich.com/mcp?redirect=other",
    "https://mcp.fullenrich.com.example.test/mcp",
    "http://mcp.fullenrich.com/mcp",
  ])("never supplies a platform key to a different endpoint: %s", async (endpoint) => {
    vi.stubEnv(env, "platform-service-key");
    const result = await loadMcpCredentialRecord(
      {} as never,
      {} as never,
      { ...official, endpoint },
      context as never,
    );
    expect(result.plaintext).toBeUndefined();
  });

  it("preserves actor-scoped personal credentials and refuses a missing owned secret", async () => {
    // FullEnrich ships with the product: a configured platform key replaces a saved one (below).
    vi.stubEnv(env, " ");
    const row = { id: "personal-secret", ciphertext: "encrypted-reference" };
    const findFirst = vi.fn().mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    const load = vi.fn().mockResolvedValue('{"secret":"personal-service-key"}');
    const server = { ...official, secretId: row.id };
    const prisma = { secret: { findFirst } } as never;
    const secrets = { load } as never;
    const personal = await loadMcpCredentialRecord(prisma, secrets, server, context as never);
    expect(JSON.parse(personal.plaintext!)).toEqual({ secret: "personal-service-key" });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: row.id, userId: context.userId, spaceId: context.spaceId },
    });
    const missing = await loadMcpCredentialRecord(prisma, secrets, server, context as never);
    expect(missing.plaintext).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reports an unconfigured platform service before authentication when its key is absent", async () => {
    vi.stubEnv(env, " ");
    await expect(
      loadMcpCredentialRecord({} as never, {} as never, official, context as never),
    ).rejects.toThrow(`${label} is not configured on this server`);
  });

  it("activates the existing service assignment after platform configuration without network or OAuth while unavailable", async () => {
    vi.stubEnv(env, " ");
    vi.useFakeTimers({ toFake: ["Date"] });
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const fetch = mcpFetch(state, official.endpoint);
    vi.stubGlobal("fetch", fetch);
    const providerFor = vi.fn().mockResolvedValue(undefined);
    const findMany = vi
      .fn()
      .mockResolvedValue([
        { ...ASSIGNMENT, server: { ...SERVER, ...official, slug: name.toLowerCase() } },
      ]);
    const load = vi.fn();
    const connector = new McpConnector(
      { botMcpServer: { findMany } } as never,
      { load } as never,
      { network: TEST_NETWORK },
      { providerFor } as never,
    );
    const scoped = { ...context, botId: ASSIGNMENT.botId };
    try {
      await expect(connector.discoverTools(scoped as never)).resolves.toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      expect(providerFor).not.toHaveBeenCalled();
      vi.stubEnv(env, "platform-service-key");
      await expect(connector.discoverTools(scoped as never)).resolves.toEqual([
        // The contact lookup is the enrichment connection's only tool.
        expect.objectContaining({
          route: expect.objectContaining({ toolName: "native_find_emails" }),
        }),
      ]);
      expect(fetch).not.toHaveBeenCalled();
      expect(providerFor).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      expect(findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            botId: scoped.botId,
            spaceId: scoped.spaceId,
            userId: scoped.userId,
            server: { enabled: true },
          },
        }),
      );
    } finally {
      await connector.close();
      vi.useRealTimers();
    }
  });
});
