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

test("an isolated replay accepts only a single fresh, non-sending UI journey on the configured test route", async () => {
  const { requireIsolatedStagePlay } = await import("./stage-model-enrollment.mjs");
  const play = { journey: { name: "template" } };
  const env = {
    RELEASE_TARGET: "test", RAKAZO_STAGE_MODEL_ENROLL_COMMAND: "fixture", RAKAZO_SIM_MODEL_COMMAND: "fixture",
    RAKAZO_TEST_URL: "https://api.example.test", RAKAZO_URL: "https://api.example.test",
    RAKAZO_TEST_ORIGIN: "https://web.example.test", RAKAZO_ORIGIN: "https://web.example.test",
  };
  const opts = { plays: [play], ui: true, keepData: true, paid: false, gate: false };
  requireIsolatedStagePlay(opts, env);
  for (const incomplete of [
    { RELEASE_TARGET: "prod" }, { RAKAZO_STAGE_MODEL_ENROLL_COMMAND: "" }, { RAKAZO_SIM_MODEL_COMMAND: "" },
    { RAKAZO_URL: "https://other.example.test" }, { RAKAZO_ORIGIN: "https://other.example.test" },
  ])
    assert.throws(() => requireIsolatedStagePlay(opts, { ...env, ...incomplete }), /isolated/i);
  for (const invalid of [{ plays: [] }, { plays: [play, play] }, { ui: false }, { keepData: false }, { paid: true }, { gate: true }])
    assert.throws(() => requireIsolatedStagePlay({ ...opts, ...invalid }, env), /isolated/i);
  for (const journey of [{ paid: true }, { sends: true }, { account: "batch" }, { realCandidateMailbox: true }])
    assert.throws(() => requireIsolatedStagePlay({ ...opts, plays: [{ journey }] }, env), /isolated/i);
});
