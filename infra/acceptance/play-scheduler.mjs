import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

/** One key per real resource. A plus-alias of an inbox is the same mailbox. */
export function resourceKey(env, kind, id) {
  return `${env}:${kind}:${canonicalId(id)}`;
}

function canonicalId(id) {
  const value = String(id).trim().toLowerCase();
  const at = value.lastIndexOf("@");
  if (at < 0) return value;
  const local = value.slice(0, at);
  const plus = local.indexOf("+");
  return `${plus < 0 ? local : local.slice(0, plus)}@${value.slice(at + 1)}`;
}

export function samplePlan({ requested, sharedFixture }) {
  if (sharedFixture && requested > 1)
    return {
      count: 1,
      note: `shared fixture: 1 of ${requested} samples; the rest are not independent`,
    };
  return { count: requested, note: null };
}

// One local transaction claims the entire resource set or none. An in-memory
// database applies the same rules for runs without a shared lease directory.
function openLeases(dir) {
  if (dir) mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dir ? path.join(dir, "leases.sqlite") : ":memory:");
  db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, owner TEXT, expires INTEGER)");
  return db;
}

function claim(db, resources, anyOf, owner, ttlMs, now = Date.now()) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM leases WHERE expires <= ?").run(now);
    const holder = db.prepare("SELECT owner FROM leases WHERE key = ?");
    const occupied = resources.map((key) => holder.get(key)).find(Boolean);
    if (occupied) return { ok: false, holder: occupied.owner };
    const assigned = anyOf.find((key) => !holder.get(key));
    if (anyOf.length && !assigned) return { ok: false };
    const keys = new Set(assigned ? [...resources, assigned] : resources);
    const insert = db.prepare("INSERT INTO leases VALUES (?, ?, ?)");
    for (const key of keys) insert.run(key, owner, now + ttlMs);
    db.exec("COMMIT");
    return { ok: true, assigned: assigned ?? null, size: keys.size };
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

export async function acquireLease(dir, key, owner, { ttlMs = 30_000, now } = {}) {
  const db = openLeases(dir);
  try {
    return claim(db, [key], [], owner, ttlMs, now);
  } finally {
    db.close();
  }
}

/** Scan past blocked tasks. A lease covers one play, including its cleanup. */
export async function schedulePlays(tasks, { workers, run, leaseDir, owner, ttlMs = 30_000 } = {}) {
  if (!Number.isInteger(workers) || workers < 1) throw new Error("workers must be at least 1");
  const db = openLeases(leaseDir);
  const pending = [...tasks];
  const inflight = new Set();
  const finished = [];
  const release = db.prepare("DELETE FROM leases WHERE owner = ?");
  const renew = db.prepare("UPDATE leases SET expires = ? WHERE owner = ? AND expires > ?");
  async function execute(task, token, lease) {
    let lost;
    const beats = lease.size && setInterval(() => {
      try {
        const now = Date.now();
        if (renew.run(now + ttlMs, token, now).changes !== lease.size) lost = Error(`lease lost for ${task.id}`);
      } catch (error) {
        lost = error;
      }
    }, Math.max(1, Math.floor(ttlMs / 3)));
    try {
      const value = await run({ ...task, assigned: lease.assigned });
      if (lost) throw lost;
      return { id: task.id, value };
    } finally {
      if (beats) clearInterval(beats);
      release.run(token);
    }
  }
  try {
    while (pending.length || inflight.size) {
      for (let i = 0; i < pending.length && inflight.size < workers;) {
        const task = pending[i];
        const token = `${owner}:${randomUUID()}`;
        const lease = claim(db, task.resources ?? [], task.anyOf ?? [], token, ttlMs);
        if (!lease.ok) {
          i++;
          continue;
        }
        pending.splice(i, 1);
        const job = execute(task, token, lease).finally(() => inflight.delete(job));
        inflight.add(job);
        finished.push(job);
      }
      if (!inflight.size) throw new Error(`no free worker can start: ${pending.map((t) => t.id).join(", ")}`);
      await Promise.race(inflight);
    }
    return await Promise.all(finished);
  } finally {
    await Promise.allSettled(finished);
    db.close();
  }
}
