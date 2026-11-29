import type { AdapterContext, ConnectorProvider, ConnectorTool } from "@rakazo/adapter-kit";
import { INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import type { AdapterContextDeps } from "../adapter-context.js";
import { adapterContextFor } from "../adapter-context.js";
import { connectorCatalog, connectorToolEffect } from "./catalog.js";

const tool = (toolName: string, extra: Partial<ConnectorTool> = {}): ConnectorTool => ({
  name: toolName,
  description: toolName,
  inputSchema: { type: "object" },
  route: { connectorId: "mcp", toolName, resourceId: "server" },
  ...extra,
});

// The effect class comes from the structured lists in core/action-approval.ts; a write no list
// classifies is a send (plan step 6).
describe("connectorToolEffect", () => {
  it.each([
    ["a read by name", tool("list_campaigns"), undefined, "read"],
    ["a declared write", tool("list_campaigns", { readOnly: false }), undefined, "send"],
    ["a name no list covers", tool("frobnicate_widget"), undefined, "send"],
    [
      "a draft campaign at its official endpoint",
      tool("native_instantly_create_campaign"),
      INSTANTLY_MCP_ENDPOINT,
      "internal",
    ],
    [
      "the same tool on another server",
      tool("native_instantly_create_campaign"),
      "https://example.test/mcp",
      "send",
    ],
    [
      "choosing a sending address",
      tool("native_instantly_ensure_sender"),
      INSTANTLY_MCP_ENDPOINT,
      "send",
    ],
    ["a Gmail send", tool("send_message"), "https://gmailmcp.googleapis.com/mcp/v1", "send"],
  ] as const)("%s", (_, connectorTool, endpoint, effect) => {
    expect(connectorToolEffect(connectorTool, endpoint)).toBe(effect);
  });
});

// The runner host's adapter context carries the account's connected accounts, as the executor's
// run setup did, so discovery and calls see the recruiter's Gmail, Calendar and Instantly.
describe("connector discovery through the runner's adapter context", () => {
  it("sees the account's connected Gmail, Calendar and Instantly, never a revoked one", async () => {
    const row = (id: string, connectorId: string, provider: string, status = "connected") => ({
      id,
      connectorId,
      provider,
      providerRef: `ref-${id}`,
      displayName: provider,
      status,
    });
    const rows = [
      row("c1", "composio", "gmail"),
      row("c2", "composio", "googlecalendar"),
      row("c3", "mcp", "instantly"),
      row("c4", "composio", "slack", "revoked"),
    ];
    const prisma = {
      thread: { findFirst: async () => ({ groupId: "recruiting-role-1" }) },
      connection: {
        findMany: async ({ where }: { where: { spaceId: string; userId: string } }) =>
          where.spaceId === "space" && where.userId === "user" ? rows : [],
      },
    } as unknown as AdapterContextDeps["prisma"];
    const seen: AdapterContext[] = [];
    const connector = {
      async discoverTools(context: AdapterContext) {
        seen.push(context);
        return [];
      },
    } as unknown as ConnectorProvider;
    const catalog = connectorCatalog({
      prisma: prisma as never,
      connector,
      effects: {} as never,
      context: adapterContextFor({ prisma }),
    });
    await catalog.load({
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      sessionId: "session",
      hideVendors: true,
    });
    expect(seen[0]?.connectedConnections?.map((connection) => connection.externalId)).toEqual([
      "gmail",
      "googlecalendar",
      "instantly",
    ]);
    expect(seen[0]).toMatchObject({ spaceId: "space", userId: "user", botId: "bot" });
  });
});
