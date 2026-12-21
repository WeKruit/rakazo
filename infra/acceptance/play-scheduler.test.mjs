import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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

test("a busy lease skips to another mailbox and releases a partial claim before other work", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sim-leases-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prefix = "same-host-name".repeat(4);
  const busy = prefix + "a";
  const idle = prefix + "b";
  await acquireLease(dir, busy, "other");
  const started = [];
  await assert.rejects(schedulePlays([
    { id: "blocked", resources: ["calendar", busy] },
    { id: "available", resources: ["calendar"], anyOf: [busy, idle] },
  ], {
    workers: 2, owner: "this-run", leaseDir: dir,
    run: async (task) => started.push(task.assigned),
  }), /blocked/);
  assert.deepEqual(started, [idle]);
  assert.equal((await acquireLease(dir, "calendar", "next")).ok, true);
  assert.equal((await acquireLease(dir, busy, "next")).ok, false);
});

test("cross-process resources stay claimed together and a failed play releases them", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sim-leases-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(schedulePlays([{ id: "one", resources: ["account", "calendar"] }], {
    workers: 1, leaseDir: dir, owner: "A", ttlMs: 180,
    run: async () => {
      await new Promise((resolve) => setTimeout(resolve, 310));
      assert.equal((await acquireLease(dir, "calendar", "B")).ok, false);
      throw Error("play failed");
    },
  }), /play failed/);
  assert.equal((await acquireLease(dir, "account", "next")).ok, true);
  assert.equal((await acquireLease(dir, "calendar", "next")).ok, true);
});

test("two independent processes competing for an expired lease have one winner", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sim-leases-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await acquireLease(dir, "account", "previous", { now: 0 });
  const script = `
    import { acquireLease } from ${JSON.stringify(new URL("./play-scheduler.mjs", import.meta.url).href)};
    const lease = await acquireLease(process.argv[1], "account", process.argv[2]);
    console.log(lease.ok);
  `;
  const claims = await Promise.all(["A", "B"].map(async (owner) => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dir, owner]);
    return stdout.trim();
  }));
  assert.deepEqual(claims.sort(), ["false", "true"]);
});
