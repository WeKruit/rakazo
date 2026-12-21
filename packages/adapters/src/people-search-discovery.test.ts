import { afterEach, describe, expect, it, vi } from "vitest";
import { McpConnector, PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "./mcp-connector.js";
import { ASSIGNMENT, mcpFetch, SERVER, TEST_NETWORK } from "./testing/mcp-connector-fixture.js";

afterEach(() => vi.unstubAllGlobals());

describe("people search discovery", () => {
  it.each([
    { saved: false, deployed: false },
    { saved: true, deployed: false },
    { saved: false, deployed: true },
    { saved: true, deployed: true },
  ])("offers native people runs only with REST access (saved=$saved, deployed=$deployed)", async ({ saved, deployed }) => {
    vi.stubEnv("EXA_API_KEY", deployed ? "fixture-platform" : " ");
    const endpoint = PLATFORM_PEOPLE_SEARCH_ENDPOINT;
    const server = { ...SERVER, endpoint, secretId: saved ? "account" : null };
    const names = ["web_search_advanced_exa", "agent_run"];
    // The remote catalog can include more than requested, or remain cached after a key change.
    vi.stubGlobal("fetch", mcpFetch({
      failNext: false,
      initializations: 0,
      tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
    }, deployed ? `${endpoint},agent_run` : endpoint));
    const connector = new McpConnector(
      {
        botMcpServer: { findMany: async () => [{ ...ASSIGNMENT, server }] },
        secret: { findFirst: async () => ({ id: "account", ciphertext: "fixture-ref" }) },
      } as never,
      { load: async () => JSON.stringify({ secret: "fixture-account" }) } as never,
      { network: TEST_NETWORK },
    );
    const discover = async () => (await connector.discoverTools({
      spaceId: "w1", userId: "u1", botId: "bot-1", signal: new AbortController().signal,
    } as never)).map((tool) => tool.route?.toolName);
    try {
      expect(await discover()).toEqual(deployed ? names : [names[0]]);
      vi.stubEnv("EXA_API_KEY", "");
      expect(await discover()).toEqual([names[0]]);
    } finally {
      await connector.close();
      vi.unstubAllEnvs();
    }
  });
});
