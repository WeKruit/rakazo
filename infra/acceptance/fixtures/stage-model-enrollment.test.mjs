import assert from "node:assert/strict";
import test from "node:test";
import { releaseAccountCleanup, releaseFixtureLabel, restrictReleaseIntegrations } from "./stage-model-enrollment.mjs";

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

test("only the opted-in release fixtures use metered addresses", () => {
  const operator = { RAKAZO_STAGE_MODEL_ENROLL_COMMAND: "private-test-enroller" };
  const wave = { RAKAZO_STAGE_MODEL_WAVE: "tab" };
  for (const name of ["memory", "template-then-send"]) {
    assert.equal(releaseFixtureLabel(name, {}), name);
    assert.equal(releaseFixtureLabel(name, operator), name);
    assert.throws(() => releaseFixtureLabel(name, wave), /enrollment/);
    assert.equal(releaseFixtureLabel(name, { ...wave, ...operator }), "leased-" + name);
  }
  assert.throws(() => releaseFixtureLabel("other", { ...wave, ...operator }), /fixture/);
});

test("a fresh account survives until cleanup and is removed only once after failed setup", async () => {
  const rows = new Set(["created", "other"]);
  let signedIn;
  const user = {
    auth: async () => { signedIn = "created"; },
    cookie: () => signedIn,
    rpc: async () => ({ userId: signedIn }),
    deleteAccount: async () => { assert.ok(rows.delete(signedIn)); },
  };
  const remove = releaseAccountCleanup(user, { userId: "created" }, "fixture", "unused");
  assert.equal(rows.size, 2);
  await Promise.all([remove(), remove()]);
  assert.deepEqual([...rows], ["other"]);
});

test("teardown refuses a mismatched session and reports incomplete cleanup without credentials", async () => {
  const rows = new Set(["created", "other"]);
  const user = {
    cookie: () => "session",
    rpc: async () => ({ userId: "other" }),
    deleteAccount: async () => { rows.delete("other"); },
  };
  const account = { userId: "created" };
  await assert.rejects(releaseAccountCleanup(user, account, "fixture", "unused")(), /identity/);
  assert.equal(rows.size, 2);
  user.rpc = async () => account;
  user.deleteAccount = async () => { throw Error("sensitive details"); };
  await assert.rejects(releaseAccountCleanup(user, account, "fixture", "unused")(),
    (error) => /cleanup/i.test(error.message) && !error.message.includes("sensitive"));
});
