import { readFileSync } from "node:fs";
import { RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { runSystemPrompt } from "../../prompts/index.js";

const saved = JSON.parse(
  readFileSync(new URL("../../prompts/rendered.snapshot.json", import.meta.url), "utf8"),
) as { kruit: string; role: string; kruitLength: number; roleLength: number };

const base = {
  groupContext: undefined,
  messagingContext: undefined,
  hasHistoricalContext: false,
  computerInstruction: "",
  pageBrowserAllowed: false,
  workspaceInstruction: "",
  agentEnvironmentInstruction: undefined,
  botDirectory: undefined,
  pluginLine: undefined,
  agentSkillsLine: undefined,
  replyGuidance: "Reply in everyday words.",
};

describe("rendered system prompts", () => {
  it("keeps the Kruit and role prompts byte-identical and no longer than today", () => {
    const kruit = runSystemPrompt({
      ...base,
      botInstructions: "You are Kruit, the recruiter's assistant.",
    });
    const role = runSystemPrompt({
      ...base,
      botInstructions: "You are the role assistant.",
      recruitingSharedInstructions: RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
    });
    expect(kruit).toBe(saved.kruit);
    expect(role).toBe(saved.role);
    expect(kruit.length).toBeLessThanOrEqual(saved.kruitLength);
    expect(role.length).toBeLessThanOrEqual(saved.roleLength);
  });
});
