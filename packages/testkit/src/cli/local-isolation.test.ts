import { describe, expect, it } from "vitest";
import {
  actorRoleSql,
  executionScope,
  isolatedDatabaseName,
  isolatePaths,
  offlineEnv,
  requireFixture,
} from "./local-isolation.js";

describe("local isolation", () => {
  it("names each execution unit without colliding or exceeding 63 characters", () => {
    const runId = "abc123";
    const a = isolatedDatabaseName(executionScope(runId, "0", "steer", 0, 1), "product_role");
    const b = isolatedDatabaseName(executionScope(runId, "0", "queued-stop", 0, 1), "product_role");
    const c = isolatedDatabaseName(executionScope(runId, "1", "steer", 1, 2), "product_role");
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith("product_role_")).toBe(true);
    expect(a.length).toBeLessThanOrEqual(63);
    expect(a).not.toMatch(/^integration_\d+$/);
    const paths = isolatePaths("/tmp/run", executionScope(runId, "0", "steer", 0, 1));
    expect(paths.reportDir).toContain("steer");
    expect(paths.dataDir).not.toBe(paths.home);
  });

  it("clears external keys and refuses a host with no fixture", () => {
    const env = offlineEnv({ OPENROUTER_API_KEY: "live", SIGNUP_ALLOWLIST: "a@b.test" });
    expect(env.OPENROUTER_API_KEY).toBe("");
    expect(env.RAKAZO_OFFLINE).toBe("1");
    expect(env.SIGNUP_ALLOWLIST).toBe("a@b.test");
    expect(() => requireFixture("https://api.example.test/v1", [])).toThrow(/missing fixture/);
    expect(requireFixture("https://127.0.0.1/v1", ["127.0.0.1"])).toBeUndefined();
  });

  it("does not rotate the shared actor password once the role exists", () => {
    const shared = actorRoleSql("secret", true);
    expect(shared).not.toContain("ALTER ROLE");
    expect(actorRoleSql("secret", false)).toContain("ALTER ROLE rakazo_actor LOGIN PASSWORD");
  });
});
