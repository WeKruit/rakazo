import { describe, expect, it } from "vitest";
import { effortThinkingLevel, resolveEffortMode } from "./turn-model.js";

describe("effort mode", () => {
  it("runs fast turns at low thinking, never without it", () => {
    expect(effortThinkingLevel("fast", "medium")).toBe("medium");
    expect(effortThinkingLevel("fast", null)).toBe("medium");
    expect(effortThinkingLevel("fast", "off")).toBe("medium");
    expect(effortThinkingLevel("fast", "minimal")).toBe("medium");
  });

  it("keeps the configured level when balanced and thinks high when deep", () => {
    expect(effortThinkingLevel("balanced", "medium")).toBe("medium");
    expect(effortThinkingLevel("balanced", "off")).toBe("off");
    expect(effortThinkingLevel("deep", "off")).toBe("high");
  });

  it("runs fast unless the account may choose", () => {
    expect(resolveEffortMode("deep", false)).toBe("fast");
    expect(resolveEffortMode("deep", true)).toBe("deep");
    expect(resolveEffortMode(null, true)).toBe("fast");
    expect(resolveEffortMode("bogus", true)).toBe("fast");
  });

  it("keeps a thinking level set in the bot's settings instead of capping it", () => {
    expect(resolveEffortMode(null, false, true)).toBe("balanced");
    expect(effortThinkingLevel(resolveEffortMode(null, false, true), "high")).toBe("high");
    expect(resolveEffortMode("deep", true, true)).toBe("deep");
  });
});
