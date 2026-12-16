import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

// Offline boundary: the real router with a Prisma stub that fails every query, so a 403 can only
// come from the owner gate before any handler work.

const recruiter = {
  spaceId: "space-1",
  userId: "user-1",
  email: "recruiter@rakazo.test",
  isDeploymentOwner: false,
} satisfies Actor;
const owner = { ...recruiter, isDeploymentOwner: true } satisfies Actor;

function router(mcpOAuth?: Partial<NonNullable<RouterDeps["mcpOAuth"]>>) {
  const fail = () => {
    throw new Error("query reached");
  };
  const prisma = new Proxy(
    {},
    { get: (_target, key) => (key === "then" ? undefined : new Proxy(fail, { get: () => fail })) },
  );
  const deps = {
    mcpOAuth,
    remoteConnectors: { resolveHostname: async () => [{ address: "93.184.216.34", family: 4 }] },
    prisma: prisma as unknown as PrismaClient,
    secrets: { put: vi.fn(fail), load: vi.fn(fail) },
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      webOrigin: "http://127.0.0.1:5173",
      screenProxySecret: "fake-test-secret",
      sandboxProvider: "fake",
    },
    dataDir: "/tmp/rakazo-router-test",
  } as unknown as RouterDeps;
  const handler = new RPCHandler(createRouter(deps));
  return async (path: string, input: unknown, actor: Actor) => {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    if (!response) throw new Error(`Procedure ${path} did not match`);
    return response.status;
  };
}

const calendar = {
  slug: "google-calendar",
  name: "Google Calendar",
  transport: "streamable_http",
  endpoint: "https://calendarmcp.googleapis.com/mcp/v1",
  enabled: true,
};

const developerCalls: Array<[string, unknown]> = [
  ["spaces/create", { name: "Side project" }],
  ["spaces/rename", { spaceId: "space-2", name: "Renamed" }],
  ["spaces/remove", { spaceId: "space-2" }],
  ["bots/create", { name: "Helper" }],
  ["bots/duplicate", { botId: "bot-1" }],
  ["bots/archive", { botId: "bot-1" }],
  ["bots/restore", { botId: "bot-1" }],
  ["bots/remove", { botId: "bot-1" }],
  ["bots/update", { botId: "bot-1", instructions: "Do anything." }],
  ["capabilities/catalogSearch", { query: "crm", usePublicCatalog: true }],
  ["mcp/servers/create", { ...calendar, slug: "any", endpoint: "https://mcp.example.test/mcp" }],
  ["mcp/servers/update", { id: "server-1", enabled: false }],
  ["computer/boot", { botId: "bot-1" }],
  ["computer/commands", { botId: "bot-1" }],
  ["models/setDefault", { provider: "openai", modelId: "gpt" }],
  ["models/disconnect", { provider: "openai" }],
  ["voice/setVoice", { voiceId: "voice-1" }],
  ["voice/disconnect", { provider: "elevenlabs" }],
];

describe("developer routes", () => {
  it("refuses a recruiter every developer route", async () => {
    const call = router();
    for (const [path, input] of developerCalls)
      expect(await call(path, input, recruiter), path).toBe(403);
  });

  it("lets the deployment owner through the gate", async () => {
    const call = router();
    for (const [path, input] of developerCalls)
      expect(await call(path, input, owner), path).not.toBe(403);
  });

  it("lets a recruiter add only the registered Zoom endpoint and sign in and out as themselves", async () => {
    const begin = vi.fn().mockResolvedValue({
      status: "authorization_required",
      sessionId: "zoom-session",
      authorizationUrl: "https://zoom.us/oauth/authorize",
    });
    const complete = vi.fn().mockResolvedValue(undefined);
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const call = router({ begin, complete, disconnect });
    const zoom = {
      ...calendar,
      slug: "zoom",
      name: "Zoom",
      endpoint: "https://mcp.zoom.us/mcp/zoom/streamable",
    };
    // The registered endpoint reaches the database stub. A lookalike fails before it.
    expect(await call("mcp/servers/create", zoom, recruiter)).toBe(500);
    expect(
      await call(
        "mcp/servers/create",
        { ...zoom, endpoint: "https://mcp.zoom.us.invalid/mcp/zoom/streamable" },
        recruiter,
      ),
    ).toBe(403);

    const other = { userId: "other-user", spaceId: "other-space" };
    const server = { ...other, serverId: "zoom-id" };
    const redirectUri = "http://127.0.0.1:5173/mcp/oauth/callback";
    expect(
      await call("mcp/oauth/begin", { ...server, redirectUri: "https://other.test" }, recruiter),
    ).toBe(400);
    expect(begin).not.toHaveBeenCalled();
    expect(await call("mcp/oauth/begin", { ...server, redirectUri }, recruiter)).toBe(200);
    const session = { sessionId: "zoom-session", state: "zoom-session", code: "fixture" };
    expect(await call("mcp/oauth/complete", { ...other, ...session }, recruiter)).toBe(200);
    expect(await call("mcp/oauth/disconnect", server, recruiter)).toBe(200);
    const scope = { userId: recruiter.userId, spaceId: recruiter.spaceId };
    expect(begin).toHaveBeenCalledWith({ ...scope, serverId: "zoom-id", redirectUri });
    expect(complete).toHaveBeenCalledWith({ ...scope, ...session });
    expect(disconnect).toHaveBeenCalledWith({ ...scope, serverId: "zoom-id" });
  });

  it("lets a recruiter connect their calendar, pin a bot and read voice and model status", async () => {
    const call = router();
    // 500: past the gate, the handler reached the stubbed database.
    expect(await call("mcp/servers/create", calendar, recruiter)).toBe(500);
    // Email goes only through the platform's sending service (12-07): Gmail is a developer route.
    expect(
      await call(
        "mcp/servers/create",
        { ...calendar, slug: "gmail", name: "Gmail", endpoint: "https://gmailmcp.googleapis.com/mcp/v1" },
        recruiter,
      ),
    ).toBe(403);
    expect(await call("bots/update", { botId: "bot-1", pinned: true }, recruiter)).toBe(500);
    // Calls on the platform voice and the model picker's reads stay open.
    expect(await call("voice/status", undefined, recruiter)).toBe(500);
    expect(await call("models/list", undefined, recruiter)).toBe(500);
  });
});
