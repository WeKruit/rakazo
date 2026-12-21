import {
  McpConnector,
  PLATFORM_PEOPLE_SEARCH_ENDPOINT,
} from "@rakazo/adapters/modules/mcp-connector";
import {
  ASSIGNMENT,
  logicalHref,
  mcpFetch,
  TEST_NETWORK,
} from "@rakazo/adapters/modules/testing/mcp-connector-fixture";
import { FULLENRICH_MCP, INSTANTLY_MCP } from "@rakazo/adapters/modules/platform-mcp-credential";
import { RECRUITING_DEFAULT_SKILLS } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { connectorDefinitions } from "../tools/connector/catalog.js";
import * as claude from "./claude-driver.js";
import { claudeRecruitingSpecialists } from "./claude-tool-server.js";
import { createSessionDriver } from "./session-driver.js";
import type { ClaudeRecruitingConfig } from "./session-load.js";
import { assembleRunTools } from "./session-tools.js";

describe("provider setup for an empty role", () => {
  it("offers assigned search, contact and mail tools before a first round and keeps them out of Kruit", async () => {
    const endpoint = PLATFORM_PEOPLE_SEARCH_ENDPOINT;
    const server = { ...ASSIGNMENT.server, name: "People search", slug: "people-search", endpoint };
    const search = "web_search_advanced_exa";
    const tools = [search, "agent_run"].map((name) => ({
      name,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Exa query with the company and its industry" },
          category: { type: "string", enum: ["company", "people"] },
        },
        required: ["query"],
      },
    }));
    const assignment = (id: string, endpoint: string, allowedTools: string[]) => ({
      ...ASSIGNMENT,
      serverId: id,
      server: { ...server, id, slug: id, name: id, endpoint },
      bot: { spawnKey: "recruiting:u1:main" },
      allowAllTools: false,
      allowedTools,
    });
    const assignments = [
      assignment("people-search", endpoint, [search, "agent_run"]),
      assignment("instantly", INSTANTLY_MCP, ["get_email", "list_emails"]),
      assignment("fullenrich", FULLENRICH_MCP, ["enrich_bulk"]),
    ];
    const servers = assignments.map(({ server }) => server);
    const prisma = {
      deploymentSettings: { findUnique: async () => null },
      mcpServer: { findMany: async () => servers },
      botMcpServer: { findMany: async () => assignments },
    };
    vi.stubEnv("EXA_API_KEY", "test-only");
    vi.stubEnv("INSTANTLY_API_KEY", "test-only");
    vi.stubEnv("FULLENRICH_API_KEY", "test-only");
    const exa = mcpFetch({ failNext: false, initializations: 0, tools }, endpoint + ",agent_run");
    const mail = mcpFetch(
      {
        failNext: false,
        initializations: 0,
        tools: ["get_email", "list_emails"].map((name) => ({
          name,
          inputSchema: { type: "object" },
        })),
      },
      INSTANTLY_MCP,
    );
    const connector = new McpConnector(prisma as never, {} as never, {
      network: {
        ...TEST_NETWORK,
        fetch: (input, init) => {
          const url = logicalHref(input, init);
          if (url.startsWith(endpoint)) return exa(input, init);
          if (url === INSTANTLY_MCP) return mail(input, init);
          throw new Error("The contact lookup only uses REST");
        },
      },
    });
    try {
      const scope = { spaceId: ASSIGNMENT.spaceId, userId: ASSIGNMENT.userId };
      const load = async (account: boolean) => {
        const discovered = await connector.discoverTools({
          ...scope,
          accountWideConversation: account,
          botId: ASSIGNMENT.botId,
          signal: new AbortController().signal,
          operationId: "session",
          traceId: "test",
        });
        const assembled = await assembleRunTools({
          prisma: prisma as never,
          run: { trigger: "user", ...scope },
          bot: { spawnKey: "recruiting:u1:main", disabledBuiltinTools: [] },
          thread: {
            groupId: account ? "recruiting-global-abc" : "role-abc",
            activeRecruitingRoleId: account ? null : "abc",
          },
          acceptsImages: true,
          email: false,
          historyRetrievalEnabled: true,
          graphical: false,
          pageBrowser: false,
          heldForTakeover: false,
          cloudAgentEnabled: false,
          messagingChannelRun: false,
          voiceCall: false,
          loadOwnerToolRules: async () => [],
          connectedPlugins: [],
          discovered,
        });
        return [...assembled.connectorTools.values()];
      };
      const role = await load(false);
      expect(await load(true)).toEqual([]);
      const operations = role.map((tool) => tool.route?.toolName);
      expect(operations).toEqual(
        expect.arrayContaining([
          search,
          "agent_run",
          "native_find_emails",
          "native_instantly_ensure_sender",
          "native_instantly_ensure_role_campaign",
          "native_instantly_activate_campaign",
          "native_instantly_get_campaign_analytics",
        ]),
      );
      expect(role.some((tool) => tool.deferred)).toBe(true);
      const defs = connectorDefinitions(
        {} as never,
        role,
        new Map(servers.map((s) => [s.id, s.endpoint])),
      );
      const web = defs.find((d) => d.exposedName === "people_search__web_search_advanced");
      expect(web?.parameters).toMatchObject({
        properties: {
          query: { description: expect.stringContaining("company and its industry") },
          category: { enum: ["company"] },
        },
      });
      expect(JSON.stringify(web?.parameters)).not.toContain("Exa");
      expect(defs.find((d) => d.exposedName === "mail__activate_campaign")?.effect).toBe("send");
      const map = new Map(defs.map((d) => [d.exposedName ?? d.name, d]));
      // Check what the role can actually call against the shipped skills, including neutral names.
      for (const { name, body } of RECRUITING_DEFAULT_SKILLS) {
        for (const [operation] of body.matchAll(/\b(?:people_search|contacts|mail)__[a-z_]+\b/g))
          expect(map.has(operation), name + " refers to " + operation).toBe(true);
      }
      const agents = claudeRecruitingSpecialists({
        skills: [],
        toolSet: { tools: [...map.keys()].map((name) => ({ name })), byName: map },
        storedToolName: (name: string) => name,
      } as unknown as ClaudeRecruitingConfig);
      expect(agents.sourcer!.tools).toContain(
        "mcp__recruiting__people_search__web_search_advanced",
      );
      for (const [name, agent] of Object.entries(agents)) {
        expect(agent.tools?.includes("mcp__recruiting__people_search__agent_run"), name).toBe(
          name === "sourcer",
        );
      }
    } finally {
      await connector.close();
      vi.unstubAllEnvs();
    }
  });
});

it("waits for a returning role's grants before the first tool snapshot", async () => {
  const scope = { spaceId: "space", userId: "owner" };
  const row = { ...scope, threadId: "thread", botId: "main" };
  const bot = { name: "Main", spawnKey: "recruiting:owner:main", mcpServers: [] };
  const db = {
    conversationSession: { findUnique: async () => row },
    thread: { findUnique: async () => ({ activeRecruitingRoleId: "role" }) },
    bot: { findUnique: async () => bot },
  };
  const visible: string[][] = [];
  const grants: string[] = [];
  const run = vi.spyOn(claude, "driveClaudeRecruitingSession").mockImplementation(async () => {
    visible.push([...grants]);
    return "released";
  });
  try {
    const drive = createSessionDriver({
      prisma: db, load: { runtime: { describe: () => ({ capabilities: { scripted: false } }) } },
    } as never, async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      grants.push("people-search", "fullenrich", "instantly");
    });
    await drive("session", new AbortController().signal);
    expect(visible).toEqual([["people-search", "fullenrich", "instantly"]]);
  } finally {
    run.mockRestore();
  }
});
