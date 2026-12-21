import { describe, expect, it } from "vitest";
import {
  PRODUCT_LOOKUP_CREDENTIALS,
  PROVISIONING_LIFECYCLE,
  platformGrantDecision,
} from "./platform-providers.js";
import { recruitingMcpServiceSlugs } from "./recruiting-bootstrap.js";

describe("product provisioning lifecycle", () => {
  it("provisions lookup providers as deployment credentials, never customer connections", () => {
    const slugs = recruitingMcpServiceSlugs();
    expect(slugs).toEqual(["fullenrich", "people-search", "instantly"]);
    for (const provider of PRODUCT_LOOKUP_CREDENTIALS) {
      expect(slugs).not.toContain(provider.id);
      expect(provider.customerConfigured).toBe(false);
      expect(provider.consumedBy).toBe("contacts__find_emails");
    }
    expect(recruitingMcpServiceSlugs("https://crm.example/mcp")).toContain("recruiting-crm");
  });

  it("covers first entry, restart, revocation, catalog update, timeout, and retry", () => {
    expect(PROVISIONING_LIFECYCLE.map((item) => item.state)).toEqual([
      "first_entry",
      "restart",
      "revocation",
      "catalog_update",
      "timeout",
      "retry",
    ]);
    for (const item of PROVISIONING_LIFECYCLE) {
      expect(item.action.length).toBeGreaterThan(0);
      expect(item.when.length).toBeGreaterThan(20);
    }
  });

  it("grants on first entry, skips a restart, and keeps a revocation", () => {
    const open = {
      hasCrew: true,
      hasLead: true,
      mismatched: false,
      revoked: false,
      missingBotCount: 1,
    };
    expect(platformGrantDecision(open)).toBe("grant");
    expect(platformGrantDecision({ ...open, missingBotCount: 0 })).toBe("skip");
    expect(platformGrantDecision({ ...open, revoked: true })).toBe("skip");
  });

  it("leaves a customized catalog endpoint alone and does not grant without a crew", () => {
    const open = {
      hasCrew: true,
      hasLead: true,
      mismatched: false,
      revoked: false,
      missingBotCount: 1,
    };
    expect(platformGrantDecision({ ...open, mismatched: true })).toBe("skip");
    expect(platformGrantDecision({ ...open, hasCrew: false })).toBe("skip");
    expect(platformGrantDecision({ ...open, hasLead: false })).toBe("skip");
  });
});
