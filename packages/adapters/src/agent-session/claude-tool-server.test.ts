import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { PreToolUseHookInput, SyncHookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import type { ClaudeRecruitingConfig } from "./session-load.js";
import { createClaudeToolServer, type ClaudeCardAnswer } from "./claude-tool-server.js";

async function fixture(answer?: ClaudeCardAnswer) {
  const id = "toolu_original";
  const execute = vi.fn(async () => ({
    content: [{ type: "text", text: "first draft" }],
    details: { approval: "paused" },
    terminate: true,
  }));
  const config = {
    toolSet: {
      activeTools: ["send_mail"],
      tools: [
        {
          name: "send_mail",
          description: "Send",
          parameters: {
            type: "object",
            properties: { body: { type: "string" } },
            required: ["body"],
          },
          execute,
        },
      ],
      byName: new Map([["send_mail", { name: "send_mail", effect: "send" }]]),
    },
    storedToolName: (name: string) => name,
    checkTool: async () => undefined,
    afterTool: async () => undefined,
    requiresApproval: () => false,
    toolContext: async () => ({ sessionId: "rk:role" }),
  } as unknown as ClaudeRecruitingConfig;
  const runApproved = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "mailbox id" }],
    isError: false,
  }));
  const run = {
    id: "run",
    signal: AbortSignal.timeout(10_000),
    answer,
    started: vi.fn(),
    ended: vi.fn(),
    showRole: vi.fn(),
    runApproved,
  };
  const endpoint = createClaudeToolServer(
    config,
    {} as never,
    1,
    async () => run,
    { title: "role-test" } as never,
    () => undefined,
  );
  const [host, worker] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([endpoint.server.instance.connect(host), client.connect(worker)]);
  const before = async (toolId: string) => {
    const event = {
      hook_event_name: "PreToolUse",
      tool_name: "mcp__recruiting__send_mail",
      tool_use_id: toolId,
      tool_input: { body: "draft" },
    } as PreToolUseHookInput;
    const out = (await endpoint.before(event, toolId, {
      signal: run.signal,
    })) as SyncHookJSONOutput;
    return out.hookSpecificOutput;
  };
  const send = (toolId: string) =>
    client.callTool({
      name: "send_mail",
      arguments: { body: "draft" },
      _meta: { "claudecode/toolUseId": toolId },
    });
  return { client, execute, runApproved, before, send, id };
}

describe("product tools on the Claude SDK", () => {
  it("offers the assigned schema and parks the first native call on its product approval card", async () => {
    const f = await fixture();
    try {
      expect((await f.client.listTools()).tools[0]?.inputSchema.required).toEqual(["body"]);
      expect(await f.before(f.id)).toMatchObject({ permissionDecision: "defer" });
      await expect(f.send(f.id)).rejects.toThrow("no matching permitted call");
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("executes an original approved card only inside its matching SDK tool request", async () => {
    const f = await fixture({
      toolCallId: "toolu_original",
      effectId: "approved-effect",
      approved: true,
    });
    try {
      expect(await f.before(f.id)).toMatchObject({ permissionDecision: "allow" });
      expect(f.runApproved).not.toHaveBeenCalled();
      await expect(f.send("toolu_other")).rejects.toThrow("no matching permitted call");
      expect(await f.send(f.id)).toMatchObject({ content: [{ type: "text", text: "mailbox id" }] });
      await expect(f.send(f.id)).rejects.toThrow("no matching permitted call");
      expect(f.runApproved).toHaveBeenCalledExactlyOnceWith("approved-effect");
    } finally {
      await f.client.close();
    }
  });

  it("carries a denied card's exact edit back to the model", async () => {
    const f = await fixture({
      toolCallId: "toolu_original",
      effectId: "declined-effect",
      approved: false,
      text: "Change the time to Friday.",
    });
    try {
      expect(await f.before(f.id)).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: "Change the time to Friday.",
      });
      await expect(f.send(f.id)).rejects.toThrow("no matching permitted call");
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });
});
