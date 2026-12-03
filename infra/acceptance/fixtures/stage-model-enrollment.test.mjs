import assert from "node:assert/strict";
import test from "node:test";
import { restrictReleaseIntegrations } from "./stage-model-enrollment.mjs";

test("official synthetic accounts disable and recheck each enabled integration through normal account settings", async () => {
  const key = "RAKAZO_STAGE_MODEL_ENROLL_COMMAND";
  const previous = process.env[key];
  try {
    const services = [{ id: "search", slug: "search", enabled: true }, { id: "mail", slug: "mail", enabled: true }];
    let calls = 0;
    let apply = true;
    const rpc = async (route, input) => {
      calls++;
      if (route === "mcp/servers/list") return services;
      if (route === "mcp/servers/update") {
        assert.equal(input.config.enabled, false);
        if (apply) services.find((s) => s.id === input.id).enabled = false;
      } else assert.equal(route, "onboarding/ensureRecruiting");
    };
    delete process.env[key];
    await restrictReleaseIntegrations(rpc);
    assert.equal(calls, 0);
    process.env[key] = "private-test-enroller";
    await restrictReleaseIntegrations(rpc);
    assert.deepEqual(services.map((s) => s.enabled), [false, false]);
    apply = false;
    services[0].enabled = true;
    await assert.rejects(restrictReleaseIntegrations(rpc), /still has an external integration/);
  } finally {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  }
});
