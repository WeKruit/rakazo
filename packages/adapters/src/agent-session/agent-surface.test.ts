import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
  RECRUITING_SHARED_INSTRUCTIONS,
} from "@rakazo/core";
import { expect, it } from "vitest";
import { builtinAgentTools } from "../builtin-tools.js";
import { nativeInstantlyWrites } from "../instantly-native-writes.js";
import { createClaudeToolServer } from "./claude-tool-server.js";
import type { ClaudeRecruitingConfig } from "./session-load.js";
import {
  LONG_WORK_PROGRESS_GUIDANCE,
  ROUTINE_SILENT_REPLY_GUIDANCE,
  TICKET_SILENT_REPLY_GUIDANCE,
} from "./system-prompt.js";
import { recruitingToolText } from "./tools/recruiting/definition.js";

// The text the agent reads, from the places it is written today: tool names, descriptions and
// input schemas, the tools the recruiting MCP server defines itself, the agents' instructions and
// skills. A restructure moves files and must leave this file byte for byte the same
// (docs/superpowers/plans/2026-12-20-interface-layers.md). A deliberate text change updates it with
// `vitest -u` in the same PR, where the reviewer sees the diff.

const RECRUITING_TOOLS = builtinAgentTools
  .map((tool) => tool.name)
  .filter((name) => name.startsWith("recruiting_"));

async function serverTools(title: string) {
  const config = {
    skills: [],
    currentSkills: async () => [],
    toolSet: { activeTools: [], tools: [], byName: new Map() },
    storedToolName: (name: string) => name,
    checkTool: async () => undefined,
    afterTool: async () => undefined,
    requiresApproval: () => false,
    toolContext: async () => ({ sessionId: "snapshot" }),
  } as unknown as ClaudeRecruitingConfig;
  const peer = { recruiting: true, title, nativeSessionId: "snapshot", addresses: async () => [] };
  const endpoint = createClaudeToolServer(
    config,
    {} as never,
    1,
    async () => ({}) as never,
    peer as never,
    () => undefined,
  );
  const [host, worker] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "snapshot", version: "1" });
  await Promise.all([endpoint.server.instance.connect(host), client.connect(worker)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

it("keeps the text the agent reads unchanged", async () => {
  const surface = {
    builtinAgentTools: builtinAgentTools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    })),
    recruitingTools: Object.fromEntries(
      RECRUITING_TOOLS.map((name) => [name, recruitingToolText(name)]),
    ),
    nativeInstantlyTools: nativeInstantlyWrites.map(
      ({ name, toolName, description, inputSchema, readOnly }) => ({
        name,
        toolName,
        readOnly,
        description,
        inputSchema,
      }),
    ),
    recruitingServerTools: {
      kruit: await serverTools("kruit"),
      role: await serverTools("role-snapshot"),
    },
    agents: RECRUITING_DEFAULT_BOTS,
    sharedInstructions: RECRUITING_SHARED_INSTRUCTIONS,
    skills: RECRUITING_DEFAULT_SKILLS,
    replyGuidance: {
      longWork: LONG_WORK_PROGRESS_GUIDANCE,
      routineSilent: ROUTINE_SILENT_REPLY_GUIDANCE,
      ticketSilent: TICKET_SILENT_REPLY_GUIDANCE,
    },
  };
  await expect(`${JSON.stringify(surface, null, 2)}\n`).toMatchFileSnapshot(
    "../../../../docs/agent-surface.json",
  );
});
