import { readFileSync } from "node:fs";
import { parseConnectorToolArgs } from "@rakazo/adapters/modules/lazy-tool-catalog";
import { RECRUITING_PERSON_TABS, RECRUITING_ROLE_PAGES } from "@rakazo/contracts";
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
  it("publishes nonblank IDs and text even inside operation variants and arrays", () => {
    const cases: Record<string, Record<string, unknown>> = {
      candidates: { operation: "resolve", nameOrEmail: " " },
      crm_import: { roleId: " ", candidateKey: "x", bindingEffectId: "x", sourceEffectId: "x", rowIndex: 1 },
      crm_target: { operation: "read", roleId: " " },
      export_people: { roleId: " " },
      feedback: { target: "role", operation: "revise", intent: { basis: "direct", quote: " " } },
      notes: { operation: "create", candidateKey: "crm:1", body: " " },
      personal_skills: { operation: "list", sourceQuote: " " },
      profiles: { operation: "list", candidateKeys: [" "] },
      reminders: { operation: "create", title: " " },
      research: { operation: "calibration_round", expectedRoleRevision: 1, candidateKeys: [" "] },
      role: { operation: "archive", roleId: "x", expectedRevision: 1, intent: { basis: "direct", quote: " " } },
      scheduling: { operation: "confirm", planId: "x", subject: " ", body: { text: "x" } },
      shortlist: { roleId: "x", expectedRoleRevision: 1, candidateKey: " ", expectedRevision: 1, shortlisted: true },
    };
    for (const [suffix, args] of Object.entries(cases)) {
      const schema = builtinAgentTools.find(tool => tool.name === `recruiting_${suffix}`)!.inputSchema;
      const valid = JSON.parse(JSON.stringify(args, (_, value) => value === " " ? "x" : value));
      expect.soft(() => parseConnectorToolArgs(schema, valid), suffix).not.toThrow();
      expect.soft(() => parseConnectorToolArgs(schema, args), suffix).toThrow();
    }
  });

  it("rejects a removal paired with the wrong operation before dispatch", () => {
    const schema = builtinAgentTools.find(tool => tool.name === "recruiting_feedback")!.inputSchema;
    const args = {
      target: "candidate", candidateKeys: ["candidate-1"], removeFromRole: true,
      intent: { basis: "direct", quote: "Take them off" },
    };
    expect(() => parseConnectorToolArgs(schema, args)).toThrow();
    expect(parseConnectorToolArgs(schema, { ...args, operation: "pass" })).toMatchObject(args);
    for (const operation of ["review", "hold", "resume"]) {
      expect.soft(() => parseConnectorToolArgs(schema, { ...args, operation }), operation).toThrow();
    }
  });

  it("exposes a distinct name and instructions for each tool", () => {
    const tools = surface();
    expect(tools.find(t => t.name === "recruiting_role")?.description).toContain("summary");
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const { name, description } of tools) {
      expect(name.trim()).not.toBe("");
      expect(description?.trim(), name).toBeTruthy();
    }
  });

  it("advertises every destination accepted by the navigation cards", () => {
    const text = surface().find((tool) => tool.name === "recruiting_candidates")!.description!;
    for (const [operation, destinations] of [["open", RECRUITING_PERSON_TABS], ["open_page", RECRUITING_ROLE_PAGES]] as const) {
      const line = text.split("\n").find((item) => item.startsWith(`- ${operation} `));
      for (const destination of destinations) expect(line).toContain(destination);
    }
  });

  it("matches the reviewed tool contract", () => {
    const saved = JSON.parse(readFileSync(snapshotPath, "utf8")) as unknown;
    expect(surface()).toEqual(saved);
  });
});
