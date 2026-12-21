import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, vi } from "vitest";
import {
  journeyModelResponse,
  type JourneyBlock,
} from "@rakazo/adapters/modules/testing/journey-model";
import {
  createClaudeToolServer,
  listenClaudeTools,
} from "./claude-tool-server.js";
import { recruitingToolText } from "../tools/recruiting/definition.js";

it("delivers the nested résumé contract and repair instructions through the native Claude SDK", async () => {
  const home = await mkdtemp(join(tmpdir(), "resume-contract-"));
  const sessionId = randomUUID();
  const name = "mcp__recruiting__recruiting_notes";
  const execute = vi.fn(async () => ({
    content: [{ type: "text", text: "review receipt saved" }],
  }));
  const note = {
    name: "recruiting_notes",
    ...recruitingToolText("recruiting_notes"),
    execute,
  };
  const run = {
    id: "run",
    signal: AbortSignal.timeout(30_000),
    started: vi.fn(),
    ended: vi.fn(),
  };
  const server = createClaudeToolServer(
    {
      toolSet: { activeTools: [note.name], tools: [note], byName: new Map() },
      storedToolName: (key: string) => key,
      checkTool: vi.fn(),
      afterTool: vi.fn(),
      requiresApproval: () => false,
      toolContext: async () => ({ sessionId }),
    } as never,
    {} as never,
    1,
    async () => run as never,
    {
      recruiting: true,
      title: "role-test",
      nativeSessionId: sessionId,
    } as never,
    async () => () => undefined,
  );
  const endpoint = await listenClaudeTools(server.server);
  const request = {
    operation: "archive_material",
    sourceId: "mail",
    providerMessageId: "message",
    ownerEmail: "test@example.test",
    category: "resume",
    source: { kind: "attachment", artifactId: "file" },
  };
  const messages: string[] = [];
  let advertised: unknown;
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url?.includes("count_tokens")) {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end('{"input_tokens":12}');
      return;
    }
    advertised ??= body.tools.find(
      (tool: { name: string }) => tool.name === name,
    )?.input_schema;
    messages.push(JSON.stringify(body.messages));
    let reply: JourneyBlock = { type: "text", text: "Finished." };
    if (messages.length <= 2) {
      const section =
        messages.length === 1
          ? { kind: "education", quote: "Example University" }
          : { kind: "education", quotes: ["Example University"] };
      reply = {
        type: "tool_use",
        name,
        id: "toolu_" + messages.length,
        input: {
          ...request,
          resumeProfile: { identity: "unconfirmed", sections: [section] },
        },
      };
    }
    const response = journeyModelResponse(body.model, body.stream, reply);
    res
      .writeHead(response.status, Object.fromEntries(response.headers))
      .end(Buffer.from(await response.arrayBuffer()));
  });
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const stream = query({
      prompt: "Review the résumé.",
      options: {
        cwd: home,
        sessionId,
        settingSources: [],
        model: "claude-sonnet-5-5",
        systemPrompt: "Review the original.",
        permissionMode: "dontAsk",
        tools: [],
        allowedTools: [name],
        mcpServers: { recruiting: endpoint.config },
        hooks: { PreToolUse: [{ matcher: name, hooks: [server.before] }] },
        persistSession: false,
        maxTurns: 4,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_API_KEY: "local-protocol-fixture",
          ANTHROPIC_BASE_URL:
            "http://127.0.0.1:" + (provider.address() as AddressInfo).port,
          HTTP_PROXY: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1",
          NO_PROXY: "localhost,127.0.0.1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
          ENABLE_TOOL_SEARCH: "false",
        },
      },
    });
    for await (const event of stream) {
      if (event.type === "result") expect(event.is_error).toBe(false);
    }
    expect(advertised).toMatchObject({
      properties: {
        resumeProfile: {
          properties: {
            sections: {
              items: {
                oneOf: expect.arrayContaining([
                  expect.objectContaining({ required: ["kind", "quotes"] }),
                ]),
              },
            },
          },
        },
      },
    });
    expect(messages[1]).toContain("Expected JSON Schema");
    expect(messages[1]).toContain("quotes");
    expect(messages[2]).toContain("review receipt saved");
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await endpoint.close();
    provider.closeAllConnections();
    provider.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);
