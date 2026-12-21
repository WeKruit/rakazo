import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { builtinAgentTools } from "./registry.js";
import { exposedRoleTools, ROLE_CAPABILITIES, roleCapabilityDoc } from "./role-capabilities.js";

const skills = readdirSync(new URL("../skills", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) =>
    readFileSync(new URL(`../skills/${entry.name}/SKILL.md`, import.meta.url), "utf8"),
  );

describe("role capability contract", () => {
  it("names one recovery for every failure on the five role paths", () => {
    expect(ROLE_CAPABILITIES.map((item) => item.id)).toEqual([
      "candidate_list_files",
      "company_links",
      "long_running_tasks",
      "email_lookup",
      "email_sending",
    ]);
    for (const capability of ROLE_CAPABILITIES) {
      expect(capability.selfFill.trim().length).toBeGreaterThan(20);
      expect(capability.onPartial.trim().length).toBeGreaterThan(20);
      expect(capability.receipt.trim().length).toBeGreaterThan(10);
      expect(capability.card.trim().length).toBeGreaterThan(10);
      expect(capability.failures.length).toBeGreaterThan(0);
      for (const failure of capability.failures) {
        expect(failure.nextStep.trim().length).toBeGreaterThan(20);
      }
    }
  });

  it("keeps each exposed tool on one path, and a built-in name in the registry", () => {
    const seen = new Map<string, string>();
    const registry = new Set(builtinAgentTools.map((tool) => tool.name));
    for (const capability of ROLE_CAPABILITIES) {
      for (const name of capability.exposed) {
        expect(seen.has(name), name).toBe(false);
        seen.set(name, capability.id);
        if (!name.includes("__") && name !== "read_send_receipts")
          expect(registry.has(name), name).toBe(true);
      }
    }
    const names = builtinAgentTools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("lets skills name only tools the role contract exposes", () => {
    const allowed = new Set(exposedRoleTools());
    const mentioned = skills.flatMap((text) => text.match(/\b[a-z][a-z0-9]*__[a-z0-9_]+\b/g) ?? []);
    expect(mentioned.length).toBeGreaterThan(0);
    for (const name of mentioned) expect(allowed.has(name), name).toBe(true);
  });

  it("renders the generated capability doc from the same definition", () => {
    expect(readFileSync(new URL("./ROLE-CAPABILITIES.md", import.meta.url), "utf8")).toBe(
      roleCapabilityDoc(),
    );
  });
});
