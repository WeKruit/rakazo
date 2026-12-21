import { builtinAgentTools } from "@rakazo/agent/tools/registry";
import { CORE_TOOLS, nativeInstantlyWrites } from "@rakazo/adapters";
import { appContract } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { AGENT_PARITY, PARITY_NAMESPACES } from "./agent-parity.js";

// Tools the chat session adds itself (claude-tool-server.ts: new_role, restore_role;
// completion-email.ts: email_when_done).
const SESSION_TOOLS = ["new_role", "restore_role", "email_when_done"];

/** Gaps still open (K14 debt). Closing one lowers this; adding one is refused. */
const OPEN_GAPS = 0;

function procedures(node: unknown, prefix: string): string[] {
  if (node && typeof node === "object" && "~orpc" in node) return [prefix];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, child]) =>
    procedures(child, `${prefix}.${key}`),
  );
}

const schemas = new Map<string, string>([
  ...builtinAgentTools.map((tool) => [tool.name, JSON.stringify(tool.inputSchema)] as const),
  ...nativeInstantlyWrites.map((tool) => [tool.name, JSON.stringify(tool.inputSchema)] as const),
  ...Object.values(CORE_TOOLS)
    .flat()
    .map((name) => [name, ""] as const),
  ...SESSION_TOOLS.map((name) => [name, ""] as const),
]);

describe("page and chat share each operation (K14)", () => {
  const all = PARITY_NAMESPACES.flatMap((namespace) =>
    procedures((appContract as Record<string, unknown>)[namespace], namespace),
  );

  it("classifies every procedure a page can call", () => {
    expect(all.filter((path) => !(path in AGENT_PARITY))).toEqual([]);
    expect(Object.keys(AGENT_PARITY).filter((path) => !all.includes(path))).toEqual([]);
  });

  it("names only agent tools and operations that exist", () => {
    const wrong = Object.entries(AGENT_PARITY).flatMap(([path, entry]) => {
      if (typeof entry !== "object" || !("tool" in entry)) return [];
      const schema = schemas.get(entry.tool);
      if (schema === undefined) return [`${path}: no tool ${entry.tool}`];
      if (entry.operation && !schema.includes(`"${entry.operation}"`))
        return [`${path}: ${entry.tool} has no operation ${entry.operation}`];
      return [];
    });
    expect(wrong).toEqual([]);
  });

  it("only shrinks the list of page writes the agent cannot make", () => {
    const gaps = Object.values(AGENT_PARITY).filter(
      (entry) => typeof entry === "object" && "gap" in entry,
    );
    expect(gaps.length).toBeLessThanOrEqual(OPEN_GAPS);
  });
});
