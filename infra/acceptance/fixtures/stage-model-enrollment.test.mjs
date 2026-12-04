import assert from "node:assert/strict";
import test from "node:test";
import { restrictReleaseIntegrations } from "./stage-model-enrollment.mjs";

test("official synthetic accounts disable and recheck each enabled integration through normal account settings", async () => {
  const key = "RAKAZO_STAGE_MODEL_ENROLL_COMMAND";
  const previous = process.env[key];
  try {
    const services = [{ id: "search", slug: "search", enabled: true }, { id: "mail", slug: "mail", enabled: true }];
    let calls = 0;
    const account = { userId: "test-user" };
    const rpc = async (route) => {
      calls++;
      if (route === "mcp/servers/list") return services;
      if (route === "me") return { ...account, spaceId: "test-space" };
      assert.equal(route, "onboarding/ensureRecruiting");
    };
    delete process.env[key];
    await restrictReleaseIntegrations(rpc, account, "test");
    assert.equal(calls, 0);
    process.env[key] = "private-test-enroller";
    const operator = (action, email, userId, spaceId) => {
      assert.deepEqual([action, email, userId, spaceId], ["restrict", "test", "test-user", "test-space"]);
      for (const service of services) service.enabled = false;
    };
    await restrictReleaseIntegrations(rpc, account, "test", operator);
    assert.deepEqual(services.map((s) => s.enabled), [false, false]);
    services[0].enabled = true;
    await assert.rejects(restrictReleaseIntegrations(rpc, account, "test", () => {}), /still has an external integration/);
    await assert.rejects(restrictReleaseIntegrations(rpc, {userId: "mismatch"}, "test", operator), /identity/);
  } finally {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  }
});
