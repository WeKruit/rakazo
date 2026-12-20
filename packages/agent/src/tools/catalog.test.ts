import { Type } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { loadAssignedTools } from "./catalog.js";
import type { ActionToolDefinition, ToolCatalog, ToolFamily } from "../../tools/_kit/contract.js";

const scope = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  sessionId: "session",
  hideVendors: false,
};

function definition(name: string, family: ToolFamily): ActionToolDefinition {
  return {
    name,
    description: name,
    parameters: Type.Object({}),
    family,
    effect: "read",
    run: async () => ({ ok: true }),
  };
}

function catalog(family: ToolFamily, ...names: string[]): ToolCatalog {
  return { family, load: async () => names.map((name) => definition(name, family)) };
}

describe("session tool catalog", () => {
  it("offers exactly the agent's assigned tools, in their order, from every family", async () => {
    const tools = await loadAssignedTools(
      [
        catalog("builtin", "read_file", "memory", "shell"),
        catalog("recruiting", "recruiting_role"),
      ],
      scope,
      ["recruiting_role", "memory"],
      [],
    );
    expect(tools.map((tool) => [tool.name, tool.family])).toEqual([
      ["recruiting_role", "recruiting"],
      ["memory", "builtin"],
    ]);
  });

  it("refuses an assigned tool no catalog defines", async () => {
    await expect(
      loadAssignedTools([catalog("builtin", "memory")], scope, ["memory", "web_search"], []),
    ).rejects.toThrow("No definition for assigned tools: web_search");
  });

  it("refuses a name two catalogs both define", async () => {
    await expect(
      loadAssignedTools(
        [catalog("builtin", "memory"), catalog("coordination", "memory")],
        scope,
        ["memory"],
        [],
      ),
    ).rejects.toThrow("Tool memory is defined by two catalogs");
  });
});
