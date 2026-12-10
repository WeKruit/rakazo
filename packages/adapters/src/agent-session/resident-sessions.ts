import { readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { getLogger } from "@rakazo/logging";

/**
 * The agent sessions this worker holds open. Each one is a Claude Code subprocess (about 580 MB
 * resident on stage, 12-09), so the number a worker can hold is set by its memory: the Agent SDK
 * hosting guide sizes a host as (host RAM − overhead) / per-session peak, and spins idle sessions
 * down to resume them from the session store when the user returns
 * (https://code.claude.com/docs/en/agent-sdk/hosting#scaling-and-concurrency). Stage 12-09: eight
 * open sessions filled a 4 GiB worker, it restarted, and the turns in flight were left stuck.
 */
type Resident = {
  /** No turn is running and no input waits for the model. */
  idle: () => boolean;
  lastActivity: () => number;
  close: () => void;
};

const residents = new Map<string, Resident>();

const MIB = 1024 * 1024;
/** The web server and job worker processes sharing the host (1.7 GB measured on stage, 12-09). */
const OVERHEAD_BYTES = 1792 * MIB;
/** One session's subprocess at its peak, measured on stage (12-09), with headroom. */
const SESSION_BYTES = 640 * MIB;

function memoryLimitBytes(): number {
  for (const path of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    try {
      const value = Number(readFileSync(path, "utf8").trim());
      // cgroup v2 writes "max" and v1 a huge number when the container has no limit.
      if (Number.isFinite(value) && value > 0 && value < totalmem()) return value;
    } catch {
      // Not in a container with this cgroup file.
    }
  }
  return totalmem();
}

/** How many sessions this host holds open at once. */
export function residentSessionLimit(limitBytes = memoryLimitBytes()): number {
  return Math.max(2, Math.floor((limitBytes - OVERHEAD_BYTES) / SESSION_BYTES));
}

/** Close idle sessions, longest idle first, until the open ones fit the limit. */
export function makeRoomForSessions(limit = residentSessionLimit(), keep?: string) {
  const idle = [...residents.entries()]
    .filter(([id, resident]) => id !== keep && resident.idle())
    .sort(([, a], [, b]) => a.lastActivity() - b.lastActivity());
  let over = residents.size - limit;
  for (const [id, resident] of idle) {
    if (over <= 0) break;
    residents.delete(id);
    getLogger().info("agent.session.evicted", {
      sessionId: id,
      idleMs: Date.now() - resident.lastActivity(),
      open: residents.size,
      limit,
    });
    resident.close();
    over--;
  }
}

/** Counts a session as open before its subprocess starts; the returned call releases it. */
export function admitResidentSession(id: string, resident: Resident, limit?: number) {
  residents.set(id, resident);
  makeRoomForSessions(limit, id);
  return () => {
    if (residents.get(id) === resident) residents.delete(id);
  };
}
