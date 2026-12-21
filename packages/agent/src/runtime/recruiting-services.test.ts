import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeClaudeSkills } from "./claude-skills.js";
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
import type { AgentSessionRuntime } from "./contract.js";
import { createSessionDriver } from "./session-driver.js";
import { type NativeRecruitingConfig, withForcedSkill } from "./session-load.js";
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
      } as unknown as NativeRecruitingConfig);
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
  const run = vi.spyOn(claude, "driveClaudeRecruitingSession").mockResolvedValue("released");
  const signal = new AbortController().signal;
  const query = vi.fn(async (_deps: unknown, _key: unknown, received: AbortSignal) => {
    expect(received).toBe(signal);
    visible.push([...grants]);
    return "released" as const;
  });
  try {
    const drive = createSessionDriver({
      prisma: db, load: { runtime: { describe: () => ({ capabilities: { scripted: false } }) } },
    } as never, async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      grants.push("people-search", "fullenrich", "instantly");
    }, { drive: query, approvalContext: vi.fn() } satisfies AgentSessionRuntime<never>);
    expect(await drive("session", signal)).toBe("released");
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prisma: db }), { ...row, sessionId: "session" }, signal);
    expect(run).not.toHaveBeenCalled();
    expect(visible).toEqual([["people-search", "fullenrich", "instantly"]]);
  } finally {
    run.mockRestore();
  }
});

it.each([true, false])("keeps the ordinary session lease path for scripted=%s without a live recruiting query", async (scripted) => {
  const prisma = {
    conversationSession: { findUnique: async () => ({ userId: "owner", spaceId: "space", threadId: "thread", botId: "bot" }) },
    thread: { findUnique: async () => ({ activeRecruitingRoleId: scripted ? "role" : null }) },
    bot: { findUnique: async () => null },
    $queryRaw: vi.fn(async () => []),
  };
  const recruiting = { drive: vi.fn(), approvalContext: vi.fn() };
  const drive = createSessionDriver({
    prisma, load: { runtime: { describe: () => ({ capabilities: { scripted } }) } },
  } as never, vi.fn(), recruiting);
  expect(await drive("session", new AbortController().signal)).toBe("not_owner");
  expect(prisma.$queryRaw).toHaveBeenCalledOnce();
  expect(recruiting.drive).not.toHaveBeenCalled();
});

it("loads the bound approval context only for the worker that reserved the deferred dispatch", async () => {
  const row = { userId: "owner", spaceId: "space", threadId: "thread", botId: "bot" };
  const prisma = {
    conversationSession: { findUnique: async () => row },
    externalEffect: {
      findFirst: async () => ({
        id: "watch", status: "running", createdAt: new Date(),
        request: { sessionId: "session", effectId: "effect" },
        result: { attempt: 0, next: new Date(0).toISOString() },
      }),
      findFirstOrThrow: async () => ({ status: "approved", runId: "run" }),
      updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }),
    },
  };
  const recruiting = { drive: vi.fn(), approvalContext: vi.fn().mockRejectedValue(new Error("context unavailable")) };
  const drive = createSessionDriver({ prisma, projection: {} } as never, vi.fn(), recruiting);
  const signal = new AbortController().signal;
  expect(await drive("session", signal, "effect")).toBe("released");
  expect(recruiting.approvalContext).not.toHaveBeenCalled();
  await expect(drive("session", signal, "effect")).rejects.toThrow("context unavailable");
  expect(recruiting.approvalContext).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prisma }), { ...row, sessionId: "session" });
  expect(recruiting.drive).not.toHaveBeenCalled();
});

it("keeps the selected procedure on compaction and never substitutes its namesake after revocation", async () => {
  const personal = { name: "Daily", description: "Review", content: "My process", source: "user" as const,
    id: "mine", revision: 2, readOnly: false };
  const product = { ...personal, id: "product", source: "builtin" as const, content: "Product process", readOnly: true, revision: 1 };
  const skills = vi.fn(async () => [personal, product]);
  const facts = withForcedSkill(skills, async () => undefined);
  const text = "/Daily\nthe notes";
  const read = (afterCompaction: boolean) => facts(
    [{ role: "user", content: text, timestamp: 1 }], new AbortController().signal, async () => false,
    { id: "input", kind: "message", messageId: "message", trigger: "user", afterCompaction,
      payload: { text, skillSelection: { id: product.id, revision: product.revision } } },
  );
  for (const compacted of [false, true]) {
    const context = JSON.stringify(await read(compacted));
    expect(context).toContain(product.content);
    expect(context).not.toContain(personal.content);
  }
  skills.mockResolvedValue([personal]);
  expect(await read(true)).toEqual([]);
});

it("installs same-title personal and product skills separately without changing the product command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skills-"));
  try {
    const product = {
      name: "Sourcing map",
      description: "Map",
      content: "released",
      source: "builtin" as const,
      readOnly: true,
    };
    const personal = {
      ...product,
      source: "user" as const,
      id: "private",
      content: "mine",
      readOnly: false,
    };
    const names = await writeClaudeSkills(dir, [
      product,
      personal,
      { ...personal, id: "other", name: "Sourcing-map" },
    ]);
    expect(names[0]).toBe("kruit-recruiting:sourcing-map");
    expect(names[1]).toMatch(/^kruit-recruiting:personal-/);
    expect(new Set(names).size).toBe(3);
    const agents = claudeRecruitingSpecialists({
      skills: [product, personal],
      toolSet: { tools: [], byName: new Map() },
    } as unknown as NativeRecruitingConfig);
    expect(agents.sourcer!.prompt).toContain("skills/Sourcing map/SKILL.md");
    expect(agents.outreach!.prompt).not.toContain(
      "skills/Sourcing map/SKILL.md",
    );
    expect(agents.outreach!.prompt).toContain(
      "skills/personal/private/1/SKILL.md",
    );
    for (const [index, body] of ["released", "mine"].entries()) {
      const file = join(
        dir,
        "skills",
        names[index]!.split(":")[1]!,
        "SKILL.md",
      );
      expect(await readFile(file, "utf8")).toContain(body);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
