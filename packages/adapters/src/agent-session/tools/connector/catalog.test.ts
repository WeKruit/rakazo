import type { ConnectorTool } from "@rakazo/adapter-kit";
import { GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { connectorDefinitions, connectorToolEffect } from "./catalog.js";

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

describe("the recruiter's own Gmail send", () => {
  it("takes one list of emails, each with the single send's fields", () => {
    const gmail = tool("mcp__gmail__send_message", {
      readOnly: false,
      inputSchema: z.toJSONSchema(
        z.strictObject({ to: z.array(z.email()).length(1), subject: z.string(), body: z.string() }),
        { io: "input" },
      ),
      route: { connectorId: "mcp", toolName: "send_message", resourceId: "gmail" },
    });
    const [definition] = connectorDefinitions(
      {} as never,
      [gmail],
      new Map([["gmail", GMAIL_MCP_ENDPOINT]]),
    );
    expect(definition?.effect).toBe("send");
    const schema = JSON.parse(JSON.stringify(definition?.parameters));
    expect(schema.required).toEqual(["emails"]);
    expect(schema.properties.emails.items.properties.to).toMatchObject({ type: "array" });
    expect(Object.keys(schema.properties.emails.items.properties)).toEqual([
      "to",
      "subject",
      "body",
    ]);
  });
});
