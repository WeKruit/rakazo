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
  it("matches the #2651 tool contract", () => {
    const saved = JSON.parse(readFileSync(snapshotPath, "utf8")) as unknown;
    expect(surface()).toEqual(saved);
  });
});
