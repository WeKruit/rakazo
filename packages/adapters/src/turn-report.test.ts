import { describe, expect, it } from "vitest";
import { readsOnly } from "./turn-report.js";

describe("readsOnly", () => {
  it("tells reads from work, so a read after a handoff leaves the request with the teammate", () => {
    expect(readsOnly("recruiting_candidates", { operation: "list" })).toBe(true);
    expect(readsOnly("recruiting_role", { operation: "update" })).toBe(false);
    expect(readsOnly("mcp__instantly__list_campaigns", {})).toBe(true);
    expect(readsOnly("mcp__instantly__activate_campaign", {})).toBe(false);
  });
});
