import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

function leaseFile(dir, key) {
  return path.join(dir, Buffer.from(key).toString("hex").slice(0, 80) + ".lease.json");
}

export async function acquireLease(dir, key, owner, { ttlMs = 30_000, now = Date.now() } = {}) {
  await mkdir(dir, { recursive: true });
  const file = leaseFile(dir, key);
  const body = { key, owner, expires: now + ttlMs };
  try {
    await writeFile(file, JSON.stringify(body), { flag: "wx" });
    return { ok: true, file };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const current = JSON.parse(await readFile(file, "utf8"));
    if (current.owner === owner || current.expires <= now) {
      const next = path.join(dir, `${path.basename(file)}.${owner}.next`);
      await writeFile(next, JSON.stringify(body));
      const again = JSON.parse(await readFile(file, "utf8"));
      if (again.owner !== current.owner && again.expires > now) {
        await rm(next, { force: true });
        return { ok: false, holder: again.owner };
      }
      await rename(next, file);
      return { ok: true, file };
    }
    return { ok: false, holder: current.owner };
  }
}

export async function heartbeatLease(dir, key, owner, ttlMs, now = Date.now()) {
  const file = leaseFile(dir, key);
  const current = JSON.parse(await readFile(file, "utf8"));
  if (current.owner !== owner) return false;
  await writeFile(file, JSON.stringify({ ...current, expires: now + ttlMs }));
  return true;
}

export async function releaseLease(dir, key, owner) {
  const file = leaseFile(dir, key);
  try {
    const current = JSON.parse(await readFile(file, "utf8"));
    if (current.owner !== owner) return false;
    await rm(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Workers pull tasks whose resources are free. A task waiting on a busy account, mailbox, or
 * calendar stays queued and does not occupy a worker. `anyOf` claims one free resource from a pool.
 */
export async function schedulePlays(tasks, { workers, run, leaseDir, owner, ttlMs = 30_000 } = {}) {
  if (!Number.isInteger(workers) || workers < 1) throw new Error("workers must be at least 1");
  const pending = tasks.map((task) => ({
    resources: [],
    anyOf: [],
    ...task,
  }));
  const held = new Map();
  const inflight = new Set();
  const finished = [];

  const free = (key) => !held.has(key);
  const claimable = (task) =>
    task.resources.every(free) && (task.anyOf.length === 0 || task.anyOf.some(free));

  async function hold(task) {
    const chosen = task.anyOf.find(free);
    const keys = [...task.resources, ...(chosen ? [chosen] : [])];
    if (leaseDir) {
      for (const key of keys) {
        const lease = await acquireLease(leaseDir, key, owner, { ttlMs });
        if (!lease.ok) return null;
      }
    }
    for (const key of keys) held.set(key, task.id);
    task.assigned = chosen ?? null;
    return keys;
  }

  function release(task, keys) {
    for (const key of keys) if (held.get(key) === task.id) held.delete(key);
    if (!leaseDir) return;
    return Promise.all(keys.map((key) => releaseLease(leaseDir, key, owner)));
  }

  while (pending.length || inflight.size) {
    let started = false;
    while (inflight.size < workers) {
      const index = pending.findIndex(claimable);
      if (index < 0) break;
      const task = pending[index];
      const keys = await hold(task);
      if (!keys) break;
      pending.splice(index, 1);
      started = true;
      const beats = leaseDir
        ? setInterval(() => {
            heartbeatLease(leaseDir, keys[0], owner, ttlMs).catch(() => undefined);
          }, Math.max(1_000, ttlMs / 3))
        : null;
      const job = Promise.resolve()
        .then(() => run(task))
        .finally(() => {
          if (beats) clearInterval(beats);
          return release(task, keys);
        })
        .finally(() => inflight.delete(job));
      inflight.add(job);
      finished.push(job.then((value) => ({ id: task.id, value })));
    }
    if (inflight.size) {
      await Promise.race(inflight);
      continue;
    }
    if (!started) {
      const waiting = pending.map((task) => task.id).join(", ");
      throw new Error(`no free worker can start: ${waiting}`);
    }
  }
  return Promise.all(finished);
}
