import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { builtinAgentTools } from "./registry.js";

const snapshotPath = new URL("./tools.snapshot.json", import.meta.url);

function surface() {
  return builtinAgentTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.readOnly ? { readOnly: true } : {}),
  }));
}

describe("tool snapshot", () => {
  it("exposes a distinct name and instructions for each tool", () => {
    const tools = surface();
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const { name, description } of tools) {
      expect(name.trim()).not.toBe("");
      expect(description?.trim(), name).toBeTruthy();
    }
  });

  it("matches the reviewed tool contract", () => {
    const saved = JSON.parse(readFileSync(snapshotPath, "utf8")) as unknown;
    expect(surface()).toEqual(saved);
  });
});
