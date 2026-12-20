import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireLease, resourceKey, schedulePlays } from "./play-scheduler.mjs";

test("A1 and B overlap, A1 and A2 do not, and a second session cannot take the same account", async () => {
  const account = resourceKey("local", "account", "Account-A");
  assert.equal(account, resourceKey("local", "account", "account-a"));
  assert.equal(
    resourceKey("stage", "mailbox", "Admin1+play@wekruit.com"),
    resourceKey("stage", "mailbox", "admin1@wekruit.com"),
  );
  const running = new Set();
  const seen = [];
  let releaseA1;
  const a1 = new Promise((resolve) => {
    releaseA1 = resolve;
  });
  const events = schedulePlays(
    [
      { id: "A1", resources: [account] },
      { id: "A2", resources: [account] },
      { id: "B", resources: [] },
    ],
    {
      workers: 2,
      run: async (task) => {
        running.add(task.id);
        seen.push([...running]);
        if (task.id === "A1") await a1;
        running.delete(task.id);
      },
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(seen.some((batch) => batch.includes("A1") && batch.includes("B")));
  assert.equal(seen.some((batch) => batch.includes("A1") && batch.includes("A2")), false);
  releaseA1();
  await events;
  assert.equal(seen.some((batch) => batch.includes("A1") && batch.includes("A2")), false);

  const dir = await mkdtemp(path.join(os.tmpdir(), "rakazo-lease-"));
  try {
    const first = await acquireLease(dir, account, "session-a");
    const second = await acquireLease(dir, account, "session-b");
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.equal(second.holder, "session-a");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
