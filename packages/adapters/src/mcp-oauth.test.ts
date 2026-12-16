import { AsyncLocalStorage } from "node:async_hooks";
import { ZOOM_MCP_ENDPOINT, ZOOM_MEETING_TOOLS } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OAuthMaterial } from "./mcp-oauth.js";
import {
  deploymentOAuthClient,
  McpOAuthBroker,
  McpReauthorizationRequiredError,
  oauthMaterialSecrets,
  StoredMcpOAuthProvider,
} from "./mcp-oauth.js";
import { afterSecretCommit } from "./secrets/secret-changes.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const TEST_NETWORK = {
  // Read the global per call so a fetch stubbed after construction still wins.
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

function logicalHref(input: string | URL | Request, init?: RequestInit): string {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? String(input) : input.url,
  );
  const host = new Headers(input instanceof Request ? input.headers : init?.headers).get("host");
  if (host) url.host = host;
  return url.href;
}

function deploymentOwner(ownerUserId: string) {
  return { findUnique: vi.fn(async () => ({ ownerUserId })) };
}

function oauthSessionStore() {
  return {
    count: vi.fn().mockResolvedValue(0),
    findFirst: vi.fn(),
    create: vi.fn().mockResolvedValue({}),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
}

function trackedClone(response: Response): { response: Response; bytesRead: () => number } {
  let bytes = 0;
  const clone = response.clone.bind(response);
  response.clone = () => {
    const cloned = clone();
    const reader = cloned.body?.getReader();
    if (!reader) return cloned;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        bytes += next.value.byteLength;
        controller.enqueue(next.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: cloned.status,
      statusText: cloned.statusText,
      headers: cloned.headers,
    });
  };
  return { response, bytesRead: () => bytes };
}

function chunkedBody(totalBytes: number, chunkBytes: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
  });
}

async function rejectedOAuthBegin(
  register: () => Response | Promise<Response>,
  secret?: string,
): Promise<Error> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = logicalHref(input, init);
      if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
        return new Response("missing bearer token", {
          status: 401,
          headers: {
            "content-type": "text/plain",
            "WWW-Authenticate":
              'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
          },
        });
      }
      if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: "https://mcp.example.test/mcp",
          authorization_servers: ["https://auth.example.test"],
        });
      }
      if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://auth.example.test",
          authorization_endpoint: "https://auth.example.test/authorize",
          token_endpoint: "https://auth.example.test/token",
          registration_endpoint: "https://auth.example.test/register",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url === "https://auth.example.test/register" && request.method === "POST") {
        return register();
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    }),
  );
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    mcpServer: {
      findFirst: vi.fn().mockResolvedValue({
        endpoint: "https://mcp.example.test/mcp",
        revision: 1,
        secretId: secret ? "secret-1" : null,
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    secret: {
      findFirst: vi
        .fn()
        .mockResolvedValue(secret ? { id: "secret-1", ciphertext: "encrypted" } : undefined),
      create: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    mcpServer: {
      findFirst: vi.fn().mockResolvedValue({
        id: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        revision: 1,
        secretId: secret ? "secret-1" : null,
      }),
    },
    secret: {
      findFirst: vi
        .fn()
        .mockResolvedValue(secret ? { id: "secret-1", ciphertext: "encrypted" } : undefined),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    mcpOAuthSession: oauthSessionStore(),
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  };
  const broker = new McpOAuthBroker(
    prisma as never,
    {
      load: vi.fn(() => JSON.stringify(secret ? { secret } : {})),
      put: vi.fn(async () => ({ id: "secret-1", ciphertext: "encrypted" })),
    } as never,
    TEST_NETWORK,
  );
  const error = await broker
    .begin({
      serverId: "server-1",
      spaceId: "workspace-1",
      userId: "user-1",
      redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
    })
    .then(
      () => null,
      (caught: unknown) => caught,
    );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

describe("MCP OAuth", () => {
  function expiringMaterial(obtainedAt: number) {
    return {
      oauth: {
        tokens: {
          access_token: "old-access",
          refresh_token: "old-refresh",
          token_type: "Bearer",
          expires_in: 7200,
        },
        obtainedAt,
        clientInformation: { client_id: "client-1" },
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          },
          resourceMetadata: {
            resource: "https://mcp.example.test",
            authorization_servers: ["https://auth.example.test"],
          },
        },
      },
    };
  }

  describe("stored MCP refresh concurrency", () => {
    async function brokers(expired = false, endpoint = "https://mcp.example.test/mcp") {
      const original = expiringMaterial(Date.now() - (expired ? 3 * 60 * 60_000 : 0));
      const material = {
        oauth: {
          ...original.oauth,
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          tokens: { ...original.oauth.tokens, issuer: "https://auth.example.test" },
          clientInformation: {
            ...original.oauth.clientInformation,
            issuer: "https://auth.example.test",
          },
        },
      };
      const records = new Map([["initial", JSON.stringify(material)]]);
      const server = {
        id: "server-1",
        endpoint,
        revision: 1,
        secretId: "initial",
        enabled: true,
      };
      const actor = { userId: "owner", spaceId: "private-space" };
      let serial = Promise.resolve();
      let nextId = 0;
      const checkout = new AsyncLocalStorage<boolean>();
      const timeline: string[] = [];
      const tx = {
        $executeRaw: vi.fn(async (_sql: TemplateStringsArray) => 1),
        $queryRaw: vi.fn(async () => [{ id: server.id }]),
        mcpServer: {
          findFirst: vi.fn(async ({ where }) =>
            where.userId === actor.userId && where.spaceId === actor.spaceId ? { ...server } : null,
          ),
          update: vi.fn(async ({ data }) => Object.assign(server, data)),
        },
        secret: {
          findFirst: vi.fn(async ({ where }) =>
            records.has(where.id) &&
            where.userId === actor.userId &&
            where.spaceId === actor.spaceId
              ? { id: where.id, ciphertext: where.id }
              : null,
          ),
          create: vi.fn(async ({ data }) => data),
          deleteMany: vi.fn(async () => ({ count: 1 })),
        },
      };
      const prisma = {
        ...tx,
        secret: {
          ...tx.secret,
          findFirst: vi.fn(async (args) => {
            expect(checkout.getStore()).not.toBe(true); // A second pool checkout would deadlock a one-connection deployment.
            return tx.secret.findFirst(args);
          }),
        },
        $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => {
          const before = serial;
          let release!: () => void;
          serial = new Promise<void>((resolve) => {
            release = resolve;
          });
          await before;
          try {
            return await checkout.run(true, () => run(tx));
          } finally {
            release();
          }
        }),
      };
      const secrets = {
        load: vi.fn(async (ref: string) => records.get(ref)!),
        put: vi.fn(async (value: string) => {
          const id = `next-${++nextId}`;
          records.set(id, value);
          await afterSecretCommit(() => {
            expect(checkout.getStore()).not.toBe(true);
            timeline.push("notified");
          });
          return { id, ciphertext: id };
        }),
      };
      const rotate = vi.fn(async () => {
        expect(checkout.getStore()).toBe(true);
        return Response.json({
          access_token: "fresh-access",
          refresh_token: "fresh-refresh",
          token_type: "bearer",
          expires_in: 3600,
        });
      });
      vi.stubGlobal("fetch", rotate);
      const providers = await Promise.all(
        [0, 1].map(() =>
          new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK).providerFor(
            server,
            actor,
            undefined,
            () => {
              expect(checkout.getStore()).not.toBe(true);
              timeline.push("adopted");
            },
          ),
        ),
      );
      async function rejected(index: number, signal?: AbortSignal) {
        const provider = providers[index]!;
        const response = await provider.runtimeAuth.wrapFetch(async () => {
          expect(checkout.getStore()).not.toBe(true);
          return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
        })(server.endpoint, { headers: { authorization: "Bearer old-access" }, signal });
        return () =>
          provider.runtimeAuth.provider.onUnauthorized!({
            response,
            serverUrl: new URL(server.endpoint),
            fetchFn: TEST_NETWORK.fetch,
          });
      }
      return { providers, rotate, secrets, server, tx, prisma, records, rejected, actor, timeline };
    }
    it("reloads the committed grant for a second broker instead of rotating twice", async () => {
      const f = await brokers(true);
      const tokens = await Promise.all(f.providers.map((provider) => provider!.tokens()));
      expect(tokens).toEqual([
        expect.objectContaining({ access_token: "fresh-access" }),
        expect.objectContaining({ access_token: "fresh-access" }),
      ]);
      expect(f.rotate).toHaveBeenCalledOnce();
      expect(f.secrets.put).toHaveBeenCalledOnce();
      expect(f.tx.$executeRaw.mock.calls[0]![0].join("")).toContain("lock_timeout");
      expect(f.tx.secret.findFirst).toHaveBeenCalledWith({
        where: {
          id: "initial",
          ...f.actor,
          kind: "mcp",
        },
      });
    });
    it.each(["one session", "two brokers", "expiry plus 401"])(
      "adopts the committed generation for concurrent %s failures",
      async (mode) => {
        const f = await brokers(mode === "expiry plus 401");
        const first = await f.rejected(0);
        const second = await f.rejected(mode === "one session" ? 0 : 1);
        await Promise.all([
          mode === "expiry plus 401" ? f.providers[0]!.tokens() : first(),
          second(),
        ]);
        expect(f.rotate).toHaveBeenCalledOnce();
        expect(f.secrets.put).toHaveBeenCalledOnce();
        expect(await f.providers[mode === "one session" ? 0 : 1]!.tokens()).toMatchObject({
          access_token: "fresh-access",
          refresh_token: "fresh-refresh",
        });
      },
    );
    it("adopts after the single checkout commits and before secret notifications", async () => {
      const f = await brokers();
      await (await f.rejected(0))();
      expect(f.timeline).toEqual(["adopted", "notified"]);
      expect(f.prisma.$transaction).toHaveBeenCalledOnce();
    });
    it("keeps the previous refresh token when the provider omits its replacement", async () => {
      const f = await brokers();
      f.rotate.mockImplementation(async () =>
        Response.json({ access_token: "fresh-access", token_type: "bearer", expires_in: 3600 }),
      );
      await (await f.rejected(0))();
      expect(await f.providers[0]!.tokens()).toMatchObject({
        access_token: "fresh-access",
        refresh_token: "old-refresh",
      });
      expect(f.rotate).toHaveBeenCalledOnce();
    });
    it("persists a successful rotation when the originating request is canceled before commit", async () => {
      const f = await brokers();
      const canceled = new AbortController();
      const persist = f.secrets.put.getMockImplementation()!;
      f.secrets.put.mockImplementation(async (value) => {
        canceled.abort();
        return persist(value);
      });
      await (await f.rejected(0, canceled.signal))();
      expect(canceled.signal.aborted).toBe(true);
      expect(await f.providers[0]!.tokens()).toMatchObject({ access_token: "fresh-access" });
      expect(JSON.parse(f.records.get(f.server.secretId)!).oauth.tokens.access_token).toBe(
        "fresh-access",
      );
      expect(f.rotate).toHaveBeenCalledOnce();
    });
    it("does not publish a rotated token when encrypted persistence fails", async () => {
      const f = await brokers();
      f.tx.secret.create.mockRejectedValueOnce(new Error("write failed") as never);
      const fail = await f.rejected(0);
      await expect(fail()).rejects.toThrow("write failed");
      expect(await f.providers[0]!.tokens()).toMatchObject({ access_token: "old-access" });
      expect(f.server.secretId).toBe("initial");
      expect(f.rotate).toHaveBeenCalledOnce();
    });
    it("captures the actual rejected Authorization from a Request input", async () => {
      const f = await brokers();
      const response = await f.providers[0]!.runtimeAuth.wrapFetch(
        async () => new Response(null, { status: 401 }),
      )(
        new Request("https://mcp.example.test/mcp", {
          headers: { authorization: "Bearer old-access" },
        }) as unknown as URL,
      );
      await f.providers[0]!.runtimeAuth.provider.onUnauthorized!({
        response,
        serverUrl: new URL("https://mcp.example.test/mcp"),
        fetchFn: TEST_NETWORK.fetch,
      });
      expect(f.rotate).toHaveBeenCalledOnce();
      expect(await f.providers[0]!.tokens()).toMatchObject({ access_token: "fresh-access" });
    });
    it.each(["500", "network", "canceled"])(
      "preserves the current grant after a transient %s refresh failure",
      async (mode) => {
        const f = await brokers();
        const canceled = new AbortController();
        const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        f.rotate.mockImplementation(async () => {
          if (mode === "500")
            return Response.json(
              { error: "server_error", error_description: "Temporary outage" },
              { status: 500 },
            );
          if (mode === "canceled") {
            canceled.abort();
            canceled.signal.throwIfAborted();
          }
          throw new TypeError("Network could not refresh old-refresh");
        });
        await expect((await f.rejected(0, canceled.signal))()).rejects.toThrow();
        expect(f.server.secretId).toBe("initial");
        expect(f.secrets.put).not.toHaveBeenCalled();
        expect(await f.providers[0]!.tokens()).toMatchObject({
          access_token: "old-access",
          refresh_token: "old-refresh",
        });
        expect(JSON.stringify(warning.mock.calls)).not.toContain("old-refresh");
        expect(f.rotate).toHaveBeenCalledOnce();
      },
    );
    it("commits native terminal retirement without logging provider-echoed credentials", async () => {
      const f = await brokers();
      const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      f.rotate.mockImplementation(async () =>
        Response.json(
          { error: "invalid_grant", error_description: "Rejected old-access and old-refresh" },
          { status: 400 },
        ),
      );
      const fail = await f.rejected(0);
      await expect(fail()).rejects.toThrow(McpReauthorizationRequiredError);
      expect(await f.providers[0]!.tokens()).toBeUndefined();
      expect(JSON.parse(f.records.get(f.server.secretId)!).oauth.tokens).toBeUndefined();
      expect(f.rotate).toHaveBeenCalledOnce();
      expect(JSON.stringify(warning.mock.calls)).not.toContain("old-access");
      expect(JSON.stringify(warning.mock.calls)).not.toContain("old-refresh");
    });
    it.each(["401", "expiry"])("makes a revoked Zoom login reconnectable after %s", async (trigger) => {
      const f = await brokers(trigger === "expiry", ZOOM_MCP_ENDPOINT);
      f.rotate.mockImplementation(async () =>
        Response.json({ error: "invalid_grant" }, { status: 400 }),
      );
      const refresh = trigger === "expiry" ? () => f.providers[0]!.tokens() : await f.rejected(0);
      await expect(refresh()).rejects.toThrow(McpReauthorizationRequiredError);
      // Both Settings and request_connection check the server's credential pointer.
      expect(f.server.secretId).toBeNull();
      expect(f.tx.secret.deleteMany).toHaveBeenCalledWith({ where: { id: "initial" } });
      expect(f.secrets.put).not.toHaveBeenCalled();
      expect(f.timeline).toEqual([]);
      expect(await f.providers[0]!.tokens()).toBeUndefined();
      await expect((await f.rejected(1))()).rejects.toThrow(McpReauthorizationRequiredError);
      expect(f.rotate).toHaveBeenCalledOnce();
    });
    it("keeps Zoom connected after a transient refresh failure and a later successful rotation", async () => {
      const f = await brokers(false, ZOOM_MCP_ENDPOINT);
      f.rotate.mockResolvedValueOnce(Response.json({ error: "server_error" }, { status: 500 }));
      await expect((await f.rejected(0))()).rejects.toThrow();
      expect(f.server.secretId).toBe("initial");
      await (await f.rejected(0))();
      expect(f.server.secretId).toBe("next-1");
      expect(await f.providers[0]!.tokens()).toMatchObject({ access_token: "fresh-access" });
    });
    it.each(["revision", "endpoint", "disabled", "secret"])(
      "rejects a changed %s before refreshing the provider",
      async (kind) => {
        const f = await brokers();
        const fail = await f.rejected(0);
        if (kind === "revision") f.server.revision++;
        if (kind === "endpoint") f.server.endpoint = "https://other.example.test/mcp";
        if (kind === "disabled") f.tx.mcpServer.findFirst.mockResolvedValueOnce(null);
        if (kind === "secret") f.records.delete("initial");
        await expect(fail()).rejects.toThrow(McpReauthorizationRequiredError);
        expect(f.rotate).not.toHaveBeenCalled();
      },
    );
  });

  it("renews an expired token once before handing it out", async () => {
    const persisted: { oauth?: { tokens?: { access_token?: string } } }[] = [];
    const tokenRequests: URLSearchParams[] = [];
    const close = vi.fn(async () => undefined);
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      expiringMaterial(Date.now() - 3 * 60 * 60 * 1000),
      async (material) => {
        persisted.push(structuredClone(material));
      },
      {
        refreshNetwork: async () => ({
          fetch: async (_input: string | URL | Request, init?: RequestInit) => {
            tokenRequests.push(new URLSearchParams(String(init?.body)));
            return new Response(
              JSON.stringify({
                access_token: "new-access",
                refresh_token: "new-refresh",
                token_type: "Bearer",
                expires_in: 7200,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
          close,
        }),
      },
    );

    const [first, second] = await Promise.all([provider.tokens(), provider.tokens()]);

    expect(first).toMatchObject({ access_token: "new-access", refresh_token: "new-refresh" });
    expect(second).toMatchObject({ access_token: "new-access" });
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]?.get("grant_type")).toBe("refresh_token");
    expect(tokenRequests[0]?.get("refresh_token")).toBe("old-refresh");
    expect(tokenRequests[0]?.get("client_id")).toBe("client-1");
    expect(tokenRequests[0]?.get("resource")).toBe("https://mcp.example.test/");
    expect(persisted.at(-1)?.oauth?.tokens?.access_token).toBe("new-access");
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not renew a token that is still inside its lifetime", async () => {
    const refreshNetwork = vi.fn(async () => ({
      fetch: async () => new Response(),
      close: async () => undefined,
    }));
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      expiringMaterial(Date.now() - 10 * 60 * 1000),
      async () => undefined,
      { refreshNetwork },
    );

    expect(await provider.tokens()).toMatchObject({ access_token: "old-access" });
    expect(refreshNetwork).not.toHaveBeenCalled();
  });

  it("keeps the current token when refresh-network setup fails", async () => {
    const persist = vi.fn(async () => undefined);
    const refreshNetwork = vi.fn(async () => {
      throw new Error("permission lookup temporarily unavailable");
    });
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      expiringMaterial(Date.now() - (7200 - 30) * 1000),
      persist,
      { refreshNetwork },
    );

    await expect(provider.tokens()).resolves.toMatchObject({ access_token: "old-access" });
    expect(persist).not.toHaveBeenCalled();
    expect(refreshNetwork).toHaveBeenCalledOnce();
  });

  it("keeps the current token when renewal has a transient failure", async () => {
    const persist = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      expiringMaterial(Date.now() - 3 * 60 * 60 * 1000),
      persist,
      {
        refreshNetwork: async () => ({
          fetch: async () => {
            throw new TypeError("network unavailable");
          },
          close,
        }),
      },
    );

    expect(await provider.tokens()).toMatchObject({ access_token: "old-access" });
    expect(persist).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("invalidates only tokens after invalid_grant and does not retry a revoked grant", async () => {
    const persist = vi.fn(async (_material: OAuthMaterial) => undefined);
    const close = vi.fn(async () => undefined);
    const fetchToken = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      expiringMaterial(Date.now() - 3 * 60 * 60 * 1000),
      persist,
      { refreshNetwork: async () => ({ fetch: fetchToken, close }) },
    );

    const [first, second] = await Promise.all([provider.tokens(), provider.tokens()]);
    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(await provider.tokens()).toBeUndefined();
    expect(fetchToken).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledOnce();
    const persisted = persist.mock.calls[0]?.[0] as OAuthMaterial | undefined;
    expect(persisted?.oauth?.tokens).toBeUndefined();
    expect(persisted?.oauth?.obtainedAt).toBeUndefined();
    expect(provider.clientInformation()).toEqual({ client_id: "client-1" });
    expect(provider.discoveryState()).toBeDefined();
  });

  it("rejects unsafe browser authorization URLs", async () => {
    const onAuthorization = vi.fn();
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      { oauth: { tokens: { access_token: "working", token_type: "bearer" } } },
      async () => undefined,
      { onAuthorization },
    );

    await expect(
      provider.redirectToAuthorization(new URL("http://auth.example.test/authorize")),
    ).rejects.toThrow(/HTTPS/i);

    expect(provider.authorizationUrl).toBeUndefined();
    expect(onAuthorization).not.toHaveBeenCalled();
    expect(await provider.tokens()).toMatchObject({ access_token: "working" });
  });

  it("allows localhost HTTP browser authorization URLs", async () => {
    const onAuthorization = vi.fn();
    const provider = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
      onAuthorization,
    });
    const authorizationUrl = new URL("http://127.0.0.1:5173/authorize");

    await provider.redirectToAuthorization(authorizationUrl);

    expect(provider.authorizationUrl).toEqual(authorizationUrl);
    expect(onAuthorization).toHaveBeenCalledWith(authorizationUrl);
  });

  it("clears stale tokens when runtime authorization URL validation fails", async () => {
    const persisted: { oauth?: { tokens?: unknown } }[] = [];
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      { oauth: { tokens: { access_token: "revoked", token_type: "bearer" } } },
      async (material) => {
        persisted.push(structuredClone(material));
      },
    );

    await expect(
      provider.redirectToAuthorization(new URL("http://auth.example.test/authorize")),
    ).rejects.toThrow(/HTTPS/i);

    expect(await provider.tokens()).toBeUndefined();
    expect(persisted.at(-1)?.oauth?.tokens).toBeUndefined();
  });

  it("persists SDK credentials and invalidates only the requested scope", async () => {
    const persisted: unknown[] = [];
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      {
        oauth: {
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          tokens: { access_token: "old", refresh_token: "refresh", token_type: "bearer" },
          clientInformation: { client_id: "client-1" },
          discoveryState: { authorizationServerUrl: "https://auth.example.test" },
        },
      },
      async (material) => {
        persisted.push(structuredClone(material));
      },
    );

    await provider.saveTokens({
      access_token: "new",
      refresh_token: "rotated",
      token_type: "bearer",
    });
    await provider.invalidateCredentials("tokens");

    expect(await provider.tokens()).toBeUndefined();
    expect(provider.clientInformation()).toEqual({ client_id: "client-1" });
    expect(provider.discoveryState()).toMatchObject({
      authorizationServerUrl: "https://auth.example.test",
    });
    expect(persisted).toHaveLength(2);
    await expect(
      provider.redirectToAuthorization(new URL("https://auth.example.test/authorize")),
    ).rejects.toThrow(McpReauthorizationRequiredError);
  });

  it("clears stale tokens when runtime re-authorization is required so status flips to reconnect", async () => {
    const persisted: { oauth?: { tokens?: unknown } }[] = [];
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      {
        oauth: {
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          tokens: { access_token: "revoked-server-side", token_type: "bearer" },
          clientInformation: { client_id: "client-1" },
        },
      },
      async (material) => {
        persisted.push(structuredClone(material));
      },
    );

    await expect(
      provider.redirectToAuthorization(new URL("https://auth.example.test/authorize")),
    ).rejects.toThrow(McpReauthorizationRequiredError);

    expect(await provider.tokens()).toBeUndefined();
    expect(persisted.at(-1)?.oauth?.tokens).toBeUndefined();
  });

  it.each([true, false])(
    "persists only this begin's OAuth refresh: %s",
    async (refreshThisBegin) => {
      let material = expiringMaterial(Date.now() - (refreshThisBegin ? 3 * 60 * 60_000 : 0));
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = logicalHref(input, init);
          if (url === "https://auth.example.test/token" && refreshThisBegin)
            return Response.json({
              access_token: "quiet-access",
              refresh_token: "quiet-refresh",
              token_type: "bearer",
              expires_in: 7200,
            });
          if (url === "https://mcp.example.test/mcp") {
            if (request.method === "GET") return new Response(null, { status: 405 });
            const message = await request.json();
            if (message.method === "initialize") {
              if (!refreshThisBegin) {
                server.secretId = "secret-other-refresh";
                material = expiringMaterial(Date.now());
                material.oauth.tokens.access_token = "other-access";
                material.oauth.tokens.refresh_token = "other-refresh";
              }
              return Response.json({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  serverInfo: { name: "fixture", version: "1" },
                },
              });
            }
            return new Response(null, { status: 202 });
          }
          throw new Error(`Unexpected fixture request: ${request.method} ${url}`);
        }),
      );
      const server = {
        id: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        secretId: "secret-current",
        revision: 1,
      };
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        mcpServer: {
          findFirst: vi.fn(async () => ({ ...server })),
          update: vi.fn().mockResolvedValue({}),
        },
        secret: {
          findFirst: vi.fn(async () => ({ id: server.secretId, ciphertext: server.secretId })),
          create: vi.fn().mockResolvedValue({}),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const prisma = {
        ...tx,
        mcpOAuthSession: oauthSessionStore(),
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      };
      const secrets = {
        load: vi.fn(async () => JSON.stringify(material)),
        put: vi.fn(async (_plaintext: string) => ({ id: "secret-next", ciphertext: "next" })),
      };
      const broker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);
      await expect(
        broker.begin({
          serverId: server.id,
          spaceId: "workspace-1",
          userId: "user-1",
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        }),
      ).resolves.toEqual({ status: "already_connected" });
      if (!refreshThisBegin) {
        expect(secrets.put).not.toHaveBeenCalled();
        expect(tx.secret.create).not.toHaveBeenCalled();
        expect(tx.mcpServer.update).not.toHaveBeenCalled();
        expect(server.secretId).toBe("secret-other-refresh");
        expect(material.oauth.tokens.refresh_token).toBe("other-refresh");
        return;
      }
      expect(tx.mcpServer.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: server.id },
        data: { secretId: "secret-next" },
      });
      expect(JSON.parse(secrets.put.mock.calls[0]![0] as string).oauth.tokens).toMatchObject({
        access_token: "quiet-access",
        refresh_token: "quiet-refresh",
      });
      expect(prisma.mcpOAuthSession.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mcpOrigin: "https://mcp.example.test", preRegistered: false },
    { mcpOrigin: "http://127.0.0.1:8080", preRegistered: false },
    { mcpOrigin: "https://mcp.example.test", preRegistered: true },
    { mcpOrigin: "https://mcp.example.test", preRegistered: true, publicInitialize: true },
    { mcpOrigin: "https://mcp.example.test", preRegistered: true, existingGrant: true },
    {
      mcpOrigin: "https://mcp.example.test",
      preRegistered: true,
      publicInitialize: true,
      existingGrant: true,
    },
    {
      mcpOrigin: "https://mcp.example.test",
      preRegistered: true,
      existingGrant: true,
      tokenRejected: true,
    },
    {
      mcpOrigin: "https://mcp.example.test",
      preRegistered: true,
      publicInitialize: true,
      existingGrant: true,
      tokenRejected: true,
    },
    {
      mcpOrigin: "https://mcp.example.test",
      preRegistered: true,
      publicInitialize: true,
      existingGrant: true,
      abortDiscovery: true,
    },
    { mcpOrigin: "https://mcp.example.test", preRegistered: true, deploymentClient: true },
    { mcpOrigin: "https://mcp.zoom.us", preRegistered: true, deploymentClient: true, zoom: true },
  ])(
    "drives discovery, registration, PKCE, redirect, and token exchange for %j",
    async ({
      mcpOrigin,
      preRegistered,
      publicInitialize,
      existingGrant,
      tokenRejected,
      abortDiscovery,
      deploymentClient,
      zoom,
    }) => {
      const endpoint = zoom ? ZOOM_MCP_ENDPOINT : `${mcpOrigin}/mcp`;
      const scopes = zoom
        ? ["meeting:write:meeting", "meeting:update:meeting", "meeting:delete:meeting"]
        : ["mail.readonly"];
      const redirects = vi.spyOn(StoredMcpOAuthProvider.prototype, "redirectToAuthorization");
      const verifiers = vi.spyOn(StoredMcpOAuthProvider.prototype, "saveCodeVerifier");
      const requests: string[] = [];
      const discoverySignals: AbortSignal[] = [];
      const deadline = abortDiscovery ? new AbortController() : undefined;
      if (deadline) {
        const timeout = AbortSignal.timeout;
        vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) =>
          milliseconds === 15_000 ? deadline.signal : timeout(milliseconds),
        );
      }
      let registration: Record<string, unknown> | undefined;
      const existingMaterial = existingGrant
        ? {
            oauth: {
              clientInformation: { client_id: "old-client", client_secret: "old-secret" },
              tokens: { access_token: "old-working-token", token_type: "bearer" },
            },
          }
        : undefined;
      const existingSecret = existingGrant
        ? { id: "secret-existing", ciphertext: "encrypted-existing" }
        : null;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(logicalHref(input, init));
          requests.push(`${request.method} ${url.toString()}`);

          if (url.href === endpoint && request.method === "POST") {
            if (publicInitialize) {
              const body = (await request.json()) as { id?: number; method: string };
              return body.method === "initialize"
                ? Response.json({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: {
                      protocolVersion: "2025-03-26",
                      capabilities: { tools: {} },
                      serverInfo: { name: "public-initialize", version: "1" },
                    },
                  })
                : new Response(null, { status: 202 });
            }
            return new Response(null, {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource/mcp"`,
              },
            });
          }
          if (url.href === `${mcpOrigin}/.well-known/oauth-protected-resource/mcp`) {
            if (deadline) {
              discoverySignals.push(request.signal);
              return new Promise<Response>((_resolve, reject) => {
                request.signal.addEventListener("abort", () => reject(request.signal.reason), {
                  once: true,
                });
                queueMicrotask(() => {
                  deadline.abort(new DOMException("OAuth deadline elapsed", "TimeoutError"));
                  if (!request.signal.aborted) reject(new Error("Discovery lost its deadline"));
                });
              });
            }
            return Response.json({
              resource: endpoint,
              authorization_servers: ["https://auth.example.test"],
              ...(preRegistered ? { scopes_supported: ["mail.readonly", "mail.write"] } : {}),
            });
          }
          if (url.href === "https://auth.example.test/.well-known/oauth-authorization-server") {
            return Response.json({
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              ...(!preRegistered
                ? { registration_endpoint: "https://auth.example.test/register" }
                : {}),
              ...(preRegistered
                ? { token_endpoint_auth_methods_supported: [zoom ? "client_secret_basic" : "client_secret_post"] }
                : {}),
              response_types_supported: ["code"],
              grant_types_supported: ["authorization_code", "refresh_token"],
              code_challenge_methods_supported: ["S256"],
            });
          }
          if (url.href === "https://auth.example.test/register" && request.method === "POST") {
            registration = (await request.json()) as Record<string, unknown>;
            return Response.json(
              {
                client_id: "registered-client-id",
                redirect_uris: ["http://127.0.0.1:5173/mcp/oauth/callback"],
                token_endpoint_auth_method: "none",
              },
              { status: 201 },
            );
          }
          if (url.href === "https://auth.example.test/token" && request.method === "POST") {
            if (zoom) {
              const expected = Buffer.from("registered-client-id:private-client-secret").toString("base64");
              expect(request.headers.get("authorization")).toBe(`Basic ${expected}`);
              expect(new URLSearchParams(await request.text()).has("code_verifier")).toBe(true);
            } else if (preRegistered) {
              const body = new URLSearchParams(await request.text());
              expect(body.get("client_id")).toBe("registered-client-id");
              expect(body.get("client_secret")).toBe("private-client-secret");
            }
            if (tokenRejected)
              return Response.json(
                { error: "invalid_client", error_description: "Rejected private-client-secret" },
                { status: 401 },
              );
            return Response.json({
              access_token: "access-token",
              refresh_token: "refresh-token",
              token_type: "bearer",
              expires_in: 3600,
            });
          }
          throw new Error(`Unexpected request: ${request.method} ${url}`);
        }),
      );
      let secretCounter = 0;
      const storedPayloads: string[] = [];
      const put = vi.fn(async (plaintext: string) => {
        storedPayloads.push(plaintext);
        secretCounter += 1;
        return { id: `secret-${secretCounter}`, ciphertext: `encrypted-${secretCounter}` };
      });
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        bot: { findMany: vi.fn().mockResolvedValue([{ id: "main" }, { id: "scheduling" }]) },
        botMcpServer: { findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn() },
        mcpServer: {
          findFirst: vi.fn().mockResolvedValue({
            endpoint,
            revision: 1,
            secretId: existingSecret?.id ?? null,
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        secret: {
          findFirst: vi.fn().mockResolvedValue(existingSecret),
          create: vi.fn().mockResolvedValue({}),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const prisma = {
        mcpServer: {
          findFirst: vi.fn().mockResolvedValue({
            id: "server-1",
            endpoint,
            revision: 1,
            secretId: existingSecret?.id ?? null,
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        secret: {
          findFirst: vi.fn().mockResolvedValue(existingSecret),
          create: vi.fn().mockResolvedValue({}),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        mcpOAuthSession: oauthSessionStore(),
        deploymentSettings: deploymentOwner("user-1"),
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      };
      const broker = new McpOAuthBroker(
        prisma as never,
        { put, load: async () => JSON.stringify(existingMaterial) } as never,
        TEST_NETWORK,
      );
      const client = {
        clientId: "registered-client-id",
        clientSecret: "private-client-secret",
        scopes,
        ...(!zoom && { authorizationParams: { access_type: "offline", prompt: "consent" } }),
      };
      // A deployment client reaches begin() from the environment, not from the request.
      if (deploymentClient)
        vi.stubEnv("MCP_OAUTH_CLIENTS", JSON.stringify({ [`${endpoint}/`]: client }));
      const oauth = preRegistered && !deploymentClient ? client : undefined;

      const beginning = broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        ...(oauth ? { oauth } : {}),
      });
      if (deadline) {
        await expect(beginning).rejects.toThrow();
        expect(discoverySignals).toHaveLength(1);
        expect(discoverySignals[0]!.aborted).toBe(true);
        expect(put).not.toHaveBeenCalled();
        expect(prisma.mcpOAuthSession.create).not.toHaveBeenCalled();
        expect(tx.secret.create).not.toHaveBeenCalled();
        expect(tx.mcpServer.update).not.toHaveBeenCalled();
        expect(existingMaterial?.oauth.tokens.access_token).toBe("old-working-token");
        return;
      }
      const started = await beginning;
      expect(started.status).toBe("authorization_required");
      expect(redirects).toHaveBeenCalledOnce();
      expect(verifiers).toHaveBeenCalledOnce();
      if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
      const authorizationUrl = new URL(started.authorizationUrl);

      if (preRegistered) {
        expect(registration).toBeUndefined();
        expect(authorizationUrl.searchParams.get("scope")).toBe(scopes.join(" "));
        if (!zoom) {
          expect(authorizationUrl.searchParams.get("access_type")).toBe("offline");
          expect(authorizationUrl.searchParams.get("prompt")).toBe("consent");
        }
        expect(JSON.stringify(started)).not.toContain("private-client-secret");
      } else
        expect(registration).toMatchObject({ client_name: "Rakazo", application_type: "native" });
      expect(authorizationUrl.origin).toBe("https://auth.example.test");
      expect(authorizationUrl.searchParams.get("client_id")).toBe("registered-client-id");
      expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authorizationUrl.searchParams.get("state")).toBe(started.sessionId);

      const second = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        ...(oauth ? { oauth } : {}),
      });
      expect(second.status).toBe("authorization_required");
      if (second.status !== "authorization_required") throw new Error("OAuth was not requested");
      expect(second.sessionId).not.toBe(started.sessionId);
      expect(tx.secret.create).not.toHaveBeenCalled();
      expect(tx.mcpServer.update).not.toHaveBeenCalled();
      if (existingMaterial)
        expect(existingMaterial.oauth.tokens.access_token).toBe("old-working-token");

      const warnings = tokenRejected
        ? vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined)
        : undefined;
      const complete = broker.complete({
        sessionId: started.sessionId,
        code: "authorization-code",
        state: started.sessionId,
        spaceId: "workspace-1",
        userId: "user-1",
      });
      if (tokenRejected) {
        const failure = await complete.catch((error: Error) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).not.toContain("private-client-secret");
        expect(warnings).toHaveBeenCalled();
        expect(JSON.stringify(warnings!.mock.calls)).not.toContain("private-client-secret");
        expect(tx.secret.create).not.toHaveBeenCalled();
        expect(tx.mcpServer.update).not.toHaveBeenCalled();
        expect(existingMaterial?.oauth.tokens.access_token).toBe("old-working-token");
        return;
      }
      await complete;
      if (zoom)
        expect(tx.botMcpServer.createMany).toHaveBeenCalledExactlyOnceWith({
          data: ["main", "scheduling"].map((botId) => ({
            botId, spaceId: "workspace-1", userId: "user-1", serverId: "server-1",
            allowAllTools: false, allowedTools: ZOOM_MEETING_TOOLS,
          })),
          skipDuplicates: true,
        });
      else expect(tx.botMcpServer.createMany).not.toHaveBeenCalled();

      expect(requests).toContain("POST https://auth.example.test/token");
      expect(
        storedPayloads
          .map((value) => JSON.parse(value))
          .some((value) => value.oauth?.tokens?.access_token === "access-token"),
      ).toBe(true);
      expect(tx.mcpServer.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: "server-1" },
        data: { secretId: expect.any(String), revision: { increment: 1 } },
      });
      expect(prisma.mcpServer.update).not.toHaveBeenCalled();
      if (preRegistered) {
        expect(storedPayloads.map((value) => JSON.parse(value)).at(-1).oauth).toMatchObject({
          clientInformation: {
            client_id: "registered-client-id",
            client_secret: "private-client-secret",
          },
          scope: scopes.join(" "),
          ...(!zoom && { authorizationParams: { access_type: "offline", prompt: "consent" } }),
          tokens: { access_token: "access-token" },
        });
      }
    },
  );

  it("preserves a configured client and authorization settings when invalidating its grant", async () => {
    const material: OAuthMaterial = {
      oauth: {
        preRegistered: true,
        clientInformation: { client_id: "client", client_secret: "private-secret" },
        scope: "mail.readonly",
        authorizationParams: { access_type: "offline" },
        tokens: { access_token: "token", token_type: "bearer" },
      },
    };
    const provider = new StoredMcpOAuthProvider("server", material, async () => undefined, {
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    await provider.invalidateCredentials("client");
    expect(provider.clientInformation()).toEqual({
      client_id: "client",
      client_secret: "private-secret",
    });
    await provider.invalidateCredentials("all");
    expect(material.oauth).toMatchObject({
      preRegistered: true,
      clientInformation: { client_id: "client", client_secret: "private-secret" },
      scope: "mail.readonly",
      authorizationParams: { access_type: "offline" },
    });
    expect(await provider.tokens()).toBeUndefined();
    expect(oauthMaterialSecrets(material)).toContain("private-secret");
    await expect(
      provider.redirectToAuthorization(
        new URL("https://auth.example.test/authorize?ref=private-secret"),
      ),
    ).rejects.toThrow("credential");
  });

  it("applies the transport URL policy to OAuth traffic: no plain-HTTP endpoints, no redirects", async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        fetchCalls.push(`${request.method} ${url}`);
        if (url === "http://insecure.example.test/mcp") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="http://insecure.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "http://insecure.example.test/mcp",
          revision: 1,
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: { findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(/HTTPS/i);
    expect(fetchCalls).toEqual([]);
  });

  it.each([
    ["http://localhost:3100/api/auth/get-session", /HTTPS/],
    ["http://127.0.0.1:3100/mcp", /HTTPS/],
    ["https://localhost:3100/mcp", /private/],
  ])("refuses loopback %s for a user who is not the deployment owner", async (endpoint, reason) => {
    const fetch = vi.fn(async () => new Response("internal handler body", { status: 405 }));
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({ id: "server-1", endpoint, secretId: null }),
      },
      secret: { findFirst: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      deploymentSettings: deploymentOwner("owner"),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, {
      fetch,
      resolveHostname: async () => [{ address: "127.0.0.1", family: 4 }],
    });

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not reflect upstream response text when starting OAuth fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("UPSTREAM_BODY_MARKER internal detail", { status: 500 })),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          revision: 1,
          secretId: null,
        }),
      },
      secret: { findFirst: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    const error = await broker
      .begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Could not start MCP OAuth");
    expect((error as Error).message).not.toContain("UPSTREAM_BODY_MARKER");
  });

  it("reports the HTTP status and OAuth error when registration is rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
          return new Response("missing bearer token", {
            status: 401,
            headers: {
              "content-type": "text/plain",
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          });
        }
        if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            registration_endpoint: "https://auth.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url === "https://auth.example.test/register" && request.method === "POST") {
          return Response.json(
            {
              error: "registration_not_supported",
              error_description:
                "Dynamic client registration is not supported. Only pre-registered partners are allowed.",
            },
            { status: 403 },
          );
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          endpoint: "https://mcp.example.test/mcp",
          revision: 1,
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn(),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          revision: 1,
          secretId: null,
        }),
      },
      secret: { findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const broker = new McpOAuthBroker(
      prisma as never,
      { put: vi.fn(async () => ({ id: "secret-1", ciphertext: "encrypted" })) } as never,
      TEST_NETWORK,
    );

    const error = await broker
      .begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Could not start MCP OAuth: HTTP 403 registration_not_supported: Dynamic client registration is not supported. Only pre-registered partners are allowed.",
    );
    expect((error as Error).message).not.toContain("[object Response]");
  });

  it("reports the OAuth status and code when the description is redacted", async () => {
    const error = await rejectedOAuthBegin(
      () =>
        Response.json(
          {
            error: "registration_not_supported",
            error_description:
              "Use Bearer access-token-value or quote static-credential-value to continue.",
          },
          { status: 403 },
        ),
      "static-credential-value",
    );

    expect(error.message).toBe(
      "Could not start MCP OAuth: HTTP 403 registration_not_supported: Use Bearer [redacted] or quote [redacted] to continue.",
    );
    expect(error.message).not.toContain("access-token-value");
    expect(error.message).not.toContain("static-credential-value");
  });

  it("reports the OAuth status and code when the description exceeds the sanitized message", async () => {
    const description = `${"a".repeat(2_500)} tail-marker`;
    const error = await rejectedOAuthBegin(() =>
      Response.json(
        { error: "registration_not_supported", error_description: description },
        { status: 403 },
      ),
    );

    expect(error.message).toBe(
      `Could not start MCP OAuth: HTTP 403 registration_not_supported: ${"a".repeat(300)}`,
    );
    expect(error.message).not.toContain("tail-marker");
  });

  it("redacts a secret that crosses the caller-facing description cut", async () => {
    const secret = "cross-boundary-secret-value";
    const error = await rejectedOAuthBegin(
      () =>
        Response.json(
          {
            error: "registration_not_supported",
            error_description: `${"a".repeat(290)}${secret}`,
          },
          { status: 403 },
        ),
      secret,
    );

    expect(error.message).toBe(
      `Could not start MCP OAuth: HTTP 403 registration_not_supported: ${"a".repeat(290)}[redacted]`,
    );
    expect(error.message).not.toContain(secret.slice(0, 10));
  });

  it("stops reading an oversized OAuth error body", async () => {
    const totalBytes = 128 * 1_024;
    const chunkBytes = 1_024;
    const tracked = trackedClone(
      new Response(chunkedBody(totalBytes, chunkBytes), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );

    const error = await rejectedOAuthBegin(() => tracked.response);

    expect(tracked.bytesRead()).toBeGreaterThan(0);
    expect(tracked.bytesRead()).toBeLessThanOrEqual(8_000 * 3 + chunkBytes);
    expect(tracked.bytesRead()).toBeLessThan(totalBytes);
    expect(error.message).toBe("Could not start MCP OAuth");
    expect(error.message).not.toContain("a".repeat(300));
  });

  it("does not read an OAuth error body whose declared length exceeds the cap", async () => {
    const tracked = trackedClone(
      new Response(chunkedBody(64 * 1_024, 1_024), {
        status: 403,
        headers: {
          "content-type": "application/json",
          "content-length": String(1024 * 1024),
        },
      }),
    );

    const error = await rejectedOAuthBegin(() => tracked.response);

    expect(tracked.bytesRead()).toBe(0);
    expect(error.message).toBe("Could not start MCP OAuth");
  });

  it.each([
    ["same generation", 1, undefined, false],
    ["missing generation", undefined, undefined, false],
    ["changed generation", 2, undefined, false],
    ["matching issuer", 1, "https://auth.example.test", true],
    ["wrong issuer", 1, "https://other.example.test", true],
    ["required missing issuer", 1, undefined, true],
  ] as const)(
    "restores a persisted OAuth session from the %s",
    async (_label, authorizationRevision, iss, issuerRequired) => {
      const sessionId = "5d259fd9-b9fa-478e-a268-cc778816a043";
      let tokenRequestBody = "";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = logicalHref(input, init);
          if (url !== "https://auth.example.test/token") {
            throw new Error(`Unexpected request: ${request.method} ${url}`);
          }
          tokenRequestBody = await request.text();
          return Response.json({ access_token: "fresh", token_type: "bearer" });
        }),
      );
      const material = {
        authorizationRevision,
        oauth: {
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          codeVerifier: "persisted-verifier",
          clientInformation: { client_id: "persisted-client" },
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            resourceMetadata: {
              resource: "https://mcp.example.test/mcp",
              authorization_servers: ["https://auth.example.test"],
            },
            authorizationServerMetadata: {
              issuer: "https://auth.example.test",
              authorization_response_iss_parameter_supported: issuerRequired,
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              response_types_supported: ["code"],
              grant_types_supported: ["authorization_code"],
            },
          },
        },
      };
      const sessions = oauthSessionStore();
      sessions.findFirst.mockResolvedValue({
        id: sessionId,
        serverId: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        redirectUri: material.oauth.redirectUri,
        oauthCiphertext: "session-first",
        createdAt: new Date(),
      });
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        mcpServer: {
          findFirst: vi.fn().mockResolvedValue({
            id: "server-1",
            endpoint: "https://mcp.example.test/mcp",
            revision: 1,
            secretId: "secret-1",
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        secret: {
          findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }),
          create: vi.fn().mockResolvedValue({}),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const prisma = {
        ...tx,
        mcpOAuthSession: sessions,
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      };
      const secrets = {
        load: vi.fn((ciphertext: string) =>
          JSON.stringify(
            ciphertext === "session-first"
              ? material
              : { oauth: { ...material.oauth, codeVerifier: "wrong-later-verifier" } },
          ),
        ),
        put: vi.fn(async () => ({ id: "secret-2", ciphertext: "encrypted-2" })),
      };
      const restartedBroker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);

      if (authorizationRevision !== 1) {
        await expect(
          restartedBroker.complete({
            sessionId,
            code: "authorization-code",
            state: sessionId,
            spaceId: "workspace-1",
            userId: "user-1",
          }),
        ).rejects.toThrow(/invalid or expired/i);
        expect(tokenRequestBody).toBe("");
        expect(tx.secret.create).not.toHaveBeenCalled();
        expect(tx.mcpServer.update).not.toHaveBeenCalled();
        return;
      }

      if (issuerRequired && iss !== "https://auth.example.test") {
        await expect(
          restartedBroker.complete({
            sessionId,
            code: "authorization-code",
            state: sessionId,
            iss,
            spaceId: "workspace-1",
            userId: "user-1",
          }),
        ).rejects.toThrow();
        expect(tokenRequestBody).toBe("");
        expect(tx.secret.create).not.toHaveBeenCalled();
        expect(sessions.deleteMany).toHaveBeenCalledWith({
          where: {
            id: sessionId,
            spaceId: "workspace-1",
            userId: "user-1",
          },
        });
        return;
      }
      await restartedBroker.complete({
        iss,
        sessionId,
        code: "authorization-code",
        state: sessionId,
        spaceId: "workspace-1",
        userId: "user-1",
      });

      expect(sessions.deleteMany).toHaveBeenCalledWith({
        where: { id: sessionId, spaceId: "workspace-1", userId: "user-1" },
      });
      expect(new URLSearchParams(tokenRequestBody).get("code_verifier")).toBe("persisted-verifier");
      expect(tx.mcpServer.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: "server-1" },
        data: { secretId: "secret-2", revision: { increment: 1 } },
      });
      sessions.deleteMany.mockResolvedValue({ count: 0 });
      const redeemed = tokenRequestBody;
      await expect(
        restartedBroker.complete({
          sessionId,
          code: "replayed-code",
          state: sessionId,
          iss,
          spaceId: "workspace-1",
          userId: "user-1",
        }),
      ).rejects.toThrow(/invalid or expired/i);
      expect(tokenRequestBody).toBe(redeemed);
    },
  );

  it.each([
    { endpoint: "https://mcp.example.test/mcp", secret: "static-token", nextId: "secret-next" },
    { endpoint: ZOOM_MCP_ENDPOINT, secret: undefined, nextId: null },
  ])("disconnects $endpoint inside a serialized database transaction", async ({ endpoint, secret, nextId }) => {
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          endpoint,
          revision: 1,
          secretId: "secret-current",
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({
          id: "secret-current",
          ciphertext: "encrypted-current",
        }),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint,
          revision: 1,
          secretId: "secret-current",
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({
          id: "secret-current",
          ciphertext: "encrypted-current",
        }),
      },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const secrets = {
      load: vi.fn(() =>
        JSON.stringify({
          secret,
          oauth: { tokens: { access_token: "oauth-token", token_type: "bearer" } },
        }),
      ),
      put: vi.fn(async () => ({ id: "secret-next", ciphertext: "encrypted-next" })),
    };
    const broker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);

    await broker.disconnect({
      serverId: "server-1",
      spaceId: "workspace-1",
      userId: "user-1",
    });

    expect(prisma.mcpServer.findFirst).toHaveBeenCalledWith({
      where: { id: "server-1", spaceId: "workspace-1", userId: "user-1" },
    });
    expect(secrets.put).toHaveBeenCalledTimes(nextId ? 1 : 0);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.mcpServer.update).toHaveBeenCalledWith({
      where: { id: "server-1" },
      data: { secretId: nextId, revision: { increment: 1 } },
    });
    expect(tx.secret.deleteMany).toHaveBeenCalledWith({ where: { id: "secret-current" } });
  });

  it.each([
    ["same generation", 1, false],
    ["changed generation", 2, false],
    ["generation changed while preparing", 2, true],
  ])("fences quiet OAuth persistence against the %s", async (_label, revision, raced) => {
    const storedPayloads: string[] = [];
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          endpoint: "https://mcp.example.test/mcp",
          secretId: "secret-current",
          revision,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({
          id: "secret-current",
          ciphertext: "encrypted-current",
        }),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    if (raced)
      tx.mcpServer.findFirst.mockResolvedValueOnce({
        endpoint: "https://mcp.example.test/mcp",
        secretId: "secret-current",
        revision: 1,
      });
    const secrets = {
      load: vi.fn(() =>
        JSON.stringify({
          secret: "fresh-static-token",
          headers: { Authorization: "fresh-static-header" },
          oauth: { tokens: { access_token: "previous-oauth", token_type: "bearer" } },
        }),
      ),
      put: vi.fn(async (plaintext: string) => {
        storedPayloads.push(plaintext);
        return { id: "secret-next", ciphertext: "encrypted-next" };
      }),
    };
    const broker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);
    const provider = await broker.providerFor(
      {
        id: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        secretId: "secret-before-edit",
        revision: 1,
      },
      { spaceId: "workspace-1", userId: "user-1" },
      {
        material: {
          secret: "stale-static-token",
          oauth: { tokens: { access_token: "stale-oauth", token_type: "bearer" } },
        },
        secretId: "secret-before-edit",
      },
    );
    if (!provider) throw new Error("expected an OAuth provider");

    if (revision !== 1) {
      await expect(
        provider.saveTokens({ access_token: "stale-account-token", token_type: "bearer" }),
      ).rejects.toThrow(/server changed/i);
      expect(secrets.put).toHaveBeenCalledTimes(raced ? 1 : 0);
      expect(tx.secret.create).not.toHaveBeenCalled();
      expect(tx.mcpServer.update).not.toHaveBeenCalled();
      return;
    }

    await provider.saveTokens({ access_token: "fresh-oauth", token_type: "bearer" });
    expect(tx.mcpServer.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "server-1" },
      data: { secretId: "secret-next" },
    });

    expect(JSON.parse(storedPayloads.at(-1)!)).toMatchObject({
      secret: "fresh-static-token",
      headers: { Authorization: "fresh-static-header" },
      oauth: { tokens: { access_token: "fresh-oauth", token_type: "bearer" } },
    });
    expect(JSON.parse(storedPayloads.at(-1)!)).not.toMatchObject({
      secret: "stale-static-token",
    });

    tx.mcpServer.findFirst.mockResolvedValue({
      endpoint: "https://replacement.example.test/mcp",
      revision: 1,
      secretId: "secret-next",
    });
    await expect(
      provider.saveTokens({ access_token: "must-not-cross-origins", token_type: "bearer" }),
    ).rejects.toThrow(/endpoint changed/i);
    expect(secrets.put).toHaveBeenCalledTimes(1);
  });

  it("rejects redirects during OAuth discovery instead of following them", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        requestedUrls.push(url);
        if (url === "https://mcp.example.test/mcp") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url.startsWith("https://mcp.example.test/.well-known/")) {
          return new Response(null, {
            status: 302,
            headers: {
              Location: "https://attacker.example.test/.well-known/oauth-protected-resource/mcp",
            },
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          revision: 1,
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: { findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(/redirect/i);
    expect(requestedUrls.every((url) => !url.includes("attacker.example.test"))).toBe(true);
  });

  it("retries safe OAuth discovery reads without replaying DCR writes", async () => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(logicalHref(input, init));
        requests.push(`${request.method} ${url.toString()}`);

        if (url.href === "https://mcp.example.test/mcp" && request.method === "POST") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://private-auth.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url.origin === "https://private-auth.example.test") throw new TypeError("fetch failed");
        if (url.href === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          // Like Brex: the advertised canonical resource is the private alias.
          return Response.json({
            resource: "https://private-auth.example.test",
            authorization_servers: ["https://private-auth.example.test"],
          });
        }
        if (url.href === "https://mcp.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://private-auth.example.test",
            authorization_endpoint: "https://login.example.test/authorize",
            token_endpoint: "https://login.example.test/token",
            registration_endpoint: "https://private-auth.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    let secretCounter = 0;
    const put = vi.fn(async () => {
      secretCounter += 1;
      return { id: `secret-${secretCounter}`, ciphertext: `encrypted-${secretCounter}` };
    });
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          revision: 1,
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn(),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const broker = new McpOAuthBroker(prisma as never, { put } as never, TEST_NETWORK);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(/Could not reach private-auth\.example\.test|Unexpected request/);

    expect(requests).toContain(
      "GET https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
    );
    expect(requests).not.toContain("POST https://mcp.example.test/register");
  });
});

describe("MCP setup with an existing access token", () => {
  it.each(["https://mcp.example.test/mcp", "http://127.0.0.1:8080/mcp"])(
    "verifies %s using the stored token without starting OAuth",
    async (endpoint) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const request = new Request(input, init);
        expect(logicalHref(input, init)).toBe(endpoint);
        expect(request.headers.get("authorization")).toBe("Bearer fake-executor-token");
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const body = (await request.json()) as { id?: number; method: string };
        if (body.method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "test", version: "1" },
            },
          });
        return new Response(null, { status: 202 });
      });
      const prisma = {
        mcpServer: {
          findFirst: vi.fn(async () => ({ id: "server", endpoint, secretId: "secret" })),
        },
        secret: { findFirst: vi.fn(async () => ({ id: "secret", ciphertext: "encrypted" })) },
        mcpOAuthSession: oauthSessionStore(),
        deploymentSettings: deploymentOwner("user"),
      };
      const secrets = {
        load: vi.fn(() => JSON.stringify({ secret: "fake-executor-token" })),
        put: vi.fn(),
      };
      const broker = new McpOAuthBroker(prisma as never, secrets as never, {
        ...TEST_NETWORK,
        fetch,
      });
      await expect(
        broker.begin({
          serverId: "server",
          userId: "user",
          spaceId: "space",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        }),
      ).resolves.toEqual({ status: "authorization_not_requested" });
      expect(fetch).toHaveBeenCalled();
      expect(secrets.put).not.toHaveBeenCalled();
    },
  );
});

describe("deploymentOAuthClient", () => {
  const raw = JSON.stringify({
    "https://mail.example.test/mcp/v1": { clientId: "deployment-client", clientSecret: "s" },
  });
  it("matches the MCP endpoint, ignoring a trailing slash", () => {
    expect(deploymentOAuthClient("https://mail.example.test/mcp/v1/", undefined, raw)).toEqual({
      clientId: "deployment-client",
      clientSecret: "s",
    });
    expect(deploymentOAuthClient("https://other.example.test/mcp", undefined, raw)).toBeUndefined();
  });
  it("keeps a client the user configured themselves", () => {
    const own = { preRegistered: true, clientInformation: { client_id: "own-client" } };
    expect(deploymentOAuthClient("https://mail.example.test/mcp/v1", own, raw)).toBeUndefined();
    const same = { preRegistered: true, clientInformation: { client_id: "deployment-client" } };
    expect(deploymentOAuthClient("https://mail.example.test/mcp/v1", same, raw)?.clientId).toBe(
      "deployment-client",
    );
  });
  it("ignores missing or malformed configuration", () => {
    for (const value of [
      undefined,
      "",
      "not json",
      "[]",
      '{"https://mail.example.test/mcp/v1":{}}',
    ])
      expect(
        deploymentOAuthClient("https://mail.example.test/mcp/v1", undefined, value),
      ).toBeUndefined();
  });
});
