import type { BackgroundJobHandlers } from "@rakazo/adapter-kit";
import {
  approvalVerificationJob,
  RECRUITING_CHECKIN_QUEUES,
  recruitingCheckinStartJob,
  sessionDriveJob,
} from "@rakazo/adapter-kit";
import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPostgresReconciliationLeadership } from "./job-reconciler.js";
import { GraphileJobPublisher, GraphileJobWorkerHost } from "./wakeup.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

let pool: Pool | undefined;
let leaderPool: Pool | undefined;
function testPool(): Pool {
  pool ??= new Pool({ connectionString: databaseUrl, max: 4 });
  return pool;
}
afterEach(async () => {
  await pool?.end();
  await leaderPool?.end();
  pool = undefined;
  leaderPool = undefined;
});

function handlers(overrides: Partial<BackgroundJobHandlers> = {}): BackgroundJobHandlers {
  return {
    "routine.wakeup": vi.fn(async () => undefined),
    "computer.update": vi.fn(async () => undefined),
    "computer.sleep": vi.fn(async () => undefined),
    "computer.control-expire": vi.fn(async () => undefined),
    "skill.teaching-expire": vi.fn(async () => undefined),
    "messaging.deliver": vi.fn(async () => undefined),
    "cloud_agent.poll": vi.fn(async () => undefined),
    "recruiting_checkin.start": vi.fn(async () => undefined),
    "recruiting_quick_search.run": vi.fn(async () => undefined),
    "recruiting_companies.read": vi.fn(async () => undefined),
    "recruiting_supplied_people.grade": vi.fn(async () => undefined),
    "recruiting_recheck.rejudge": vi.fn(async () => undefined),
    "recruiting_agent_run.wait": vi.fn(async () => undefined),
    "sending_mailbox.wait": vi.fn(async () => undefined),
    "email_lookup.wait": vi.fn(async () => undefined),
    "mailbox.order": vi.fn(async () => undefined),
    "recruiting_outreach.sync": vi.fn(async () => undefined),
    "recruiting_profile.project": vi.fn(async () => undefined),
    "recruiting_inbox.sent": vi.fn(async () => undefined),
    "recruiting_interviews.refresh": vi.fn(async () => undefined),
    "recruiting_contacts.build": vi.fn(async () => undefined),
    "recruiting_inbox.project": vi.fn(async () => undefined),
    "thread.reply_check": vi.fn(async () => undefined),
    "user_message.flag": vi.fn(async () => undefined),
    "admin_flag.missing_company_info": vi.fn(async () => undefined),
    "notification.retry": vi.fn(async () => undefined),
    "poll.close": vi.fn(async () => undefined),
    "discovery.warm": vi.fn(async () => undefined),
    "session.drive": vi.fn(async () => undefined),
    "session.cutover": vi.fn(async () => undefined),
    ...overrides,
  };
}

// Each test elects among its own workers.
let leaderLockId = 1_000 + (Date.now() % 100_000);
function jobLeader(lockId: number) {
  // Lock sessions come from their own pool, as in the worker, so they never starve the runner.
  leaderPool ??= new Pool({ connectionString: databaseUrl, max: 4 });
  return createPostgresReconciliationLeadership(leaderPool, { lockId });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(assertion: () => void, timeoutMs = 10_000): Promise<void> {
  await vi.waitFor(assertion, { timeout: timeoutMs, interval: 25 });
}

describePostgres("Graphile background jobs (PostgreSQL contract)", () => {
  it("runs reply check-ins once per conversation, a bounded few at a time, behind recruiters' turns", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 4, pollInterval: 25 });
    const stamp = Date.now();
    const threads = Array.from({ length: 6 }, (_, index) => `checkin-${stamp}-${index}`);
    const release = deferred();
    const started: string[] = [];
    let running = 0;
    let most = 0;
    const drove = deferred();
    const target = handlers({
      "recruiting_checkin.start": async ({ threadId }) => {
        started.push(threadId);
        running += 1;
        most = Math.max(most, running);
        await release.promise;
        running -= 1;
      },
      "session.drive": async () => drove.resolve(),
    });
    try {
      // A sweep and a burst of mail notices ask for the same conversations again.
      for (const threadId of [...threads, ...threads])
        await publisher.enqueue(recruitingCheckinStartJob({ threadId }));
      await host.start(target);
      await waitFor(() => expect(started.length).toBeGreaterThan(0));
      // A recruiter's turn still gets a worker slot while check-ins are running.
      await publisher.enqueue(sessionDriveJob(`drive-${stamp}`));
      await drove.promise;
      expect(running).toBeLessThanOrEqual(RECRUITING_CHECKIN_QUEUES);
      release.resolve();
      await waitFor(() => expect([...started].sort()).toEqual([...threads].sort()));
      expect(most).toBeLessThanOrEqual(RECRUITING_CHECKIN_QUEUES);
    } finally {
      release.resolve();
      await host.stop();
      await publisher.close();
    }
  });

  it("replaces a keyed delayed job without running the old payload or schedule", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    const received: string[] = [];
    const target = handlers({
      "computer.sleep": async ({ computerId }) => {
        received.push(computerId);
      },
    });
    const key = `contract:replacement:${Date.now()}`;

    try {
      await host.start(target);
      await publisher.enqueue({
        name: "computer.sleep",
        payload: { computerId: "old" },
        availableAt: new Date(Date.now() + 300),
        replaceKey: key,
      });
      await publisher.enqueue({
        name: "computer.sleep",
        payload: { computerId: "replacement" },
        availableAt: new Date(Date.now() + 800),
        replaceKey: key,
      });

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(received).toEqual([]);
      await waitFor(() => expect(received).toEqual(["replacement"]));
    } finally {
      await host.stop();
      await publisher.cancel(key).catch(() => undefined);
      await publisher.close();
    }
  });

  it("removes a keyed delayed job before a worker can run it", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    const target = handlers();
    const key = `contract:cancellation:${Date.now()}`;

    try {
      await host.start(target);
      await publisher.enqueue({
        name: "computer.sleep",
        payload: { computerId: "cancelled" },
        availableAt: new Date(Date.now() + 300),
        replaceKey: key,
      });
      await publisher.cancel(key);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(target["computer.sleep"]).not.toHaveBeenCalled();
    } finally {
      await host.stop();
      await publisher.close();
    }
  });

  it("runs a killed worker's locked job once the elected worker starts", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const received: string[] = [];
    const target = handlers({
      "computer.sleep": async ({ computerId }) => {
        received.push(computerId);
      },
    });
    const key = `contract:dead-lock:${Date.now()}`;
    await publisher.enqueue({
      name: "computer.sleep",
      payload: { computerId: "held" },
      replaceKey: key,
    });
    // A worker SIGKILLed mid-job leaves its job locked.
    await testPool().query(
      "update graphile_worker._private_jobs set locked_by = 'killed', locked_at = now() where key = $1",
      [key],
    );
    const host = new GraphileJobWorkerHost(testPool(), {
      concurrency: 1,
      pollInterval: 25,
      leader: jobLeader(++leaderLockId),
    });
    try {
      await host.start(target);
      await waitFor(() => expect(received).toEqual(["held"]));
    } finally {
      await host.stop();
      await publisher.close();
    }
  });

  it("a second worker waits for the leader and leaves the first worker's running job locked", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const lockId = ++leaderLockId;
    const running = deferred();
    const finish = deferred();
    const calls: string[] = [];
    const target = handlers({
      "computer.sleep": async ({ computerId }) => {
        calls.push(computerId);
        running.resolve();
        await finish.promise;
      },
    });
    const first = new GraphileJobWorkerHost(testPool(), {
      concurrency: 1,
      pollInterval: 25,
      leader: jobLeader(lockId),
    });
    const second = new GraphileJobWorkerHost(testPool(), {
      concurrency: 1,
      pollInterval: 25,
      leader: jobLeader(lockId),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50))),
    });
    const key = `contract:rolling:${Date.now()}`;
    let secondStarted = false;
    try {
      await first.start(target);
      await publisher.enqueue({ name: "computer.sleep", payload: { computerId: "long" }, replaceKey: key });
      await running.promise;
      const starting = second.start(target).then(() => {
        secondStarted = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(secondStarted).toBe(false);
      const { rows } = await testPool().query<{ locked_by: string | null }>(
        "select locked_by from graphile_worker._private_jobs where key = $1",
        [key],
      );
      expect(rows[0]?.locked_by).toBeTruthy();
      finish.resolve();
      await first.stop();
      await starting;
      expect(secondStarted).toBe(true);
      expect(calls).toEqual(["long"]);
    } finally {
      finish.resolve();
      await first.stop();
      await second.stop();
      await publisher.close();
    }
  });

  it("a restarted worker recovers a previously published verification for the original session and approval", async () => {
    const first = new GraphileJobPublisher(testPool());
    const payload = {
      sessionId: "verify-" + Date.now(),
      approvalEffectId: "original-" + Date.now(),
    };
    const job = approvalVerificationJob(payload.sessionId, payload.approvalEffectId, new Date());
    await first.enqueue(job);
    await first.close();
    await testPool().query(
      "update graphile_worker._private_jobs set locked_by = 'killed', locked_at = now() where key = $1",
      [job.replaceKey],
    );
    const received: unknown[] = [];
    const worker = new GraphileJobWorkerHost(testPool(), {
      concurrency: 1,
      pollInterval: 25,
      leader: jobLeader(++leaderLockId),
    });
    try {
      await worker.start(
        handlers({
          "session.drive": async (input) => {
            received.push(input);
          },
        }),
      );
      await waitFor(() => expect(received).toEqual([payload]));
    } finally {
      await worker.stop();
    }
  });
  it("keeps a failed drive's attempts and backoff when the drive is ensured again", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const sessionId = `contract-poison-${Date.now()}`;
    const job = sessionDriveJob(sessionId);
    const key = job.replaceKey ?? "";
    const host = new GraphileJobWorkerHost(testPool(), { concurrency: 1, pollInterval: 25 });
    try {
      await host.start(
        handlers({
          "session.drive": async () => {
            throw new Error("session open failed");
          },
        }),
      );
      await publisher.enqueue(job);
      await waitFor(async () => {
        const row = await keyedRow(key);
        expect(row?.attempts).toBe(1);
        expect(row?.lockedAt).toBeNull();
      });
      await host.stop();
      const failed = await keyedRow(key);
      // The reconciler sweep and every wake ask for the same drive again.
      await publisher.enqueue(sessionDriveJob(sessionId));
      await publisher.enqueue(sessionDriveJob(sessionId));
      const after = await keyedRow(key);
      expect(after?.attempts).toBe(1);
      expect(after?.runAt.getTime()).toBe(failed?.runAt.getTime());
    } finally {
      await host.stop();
      await publisher.cancel(key).catch(() => undefined);
      await publisher.close();
    }
  });

  it("fails a job still running at the shutdown deadline back to the queue, after aborting it", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const key = `contract:forceful:${Date.now()}`;
    const started = deferred();
    let aborted = false;
    const host = new GraphileJobWorkerHost(testPool(), {
      concurrency: 1,
      pollInterval: 25,
      shutdown: { abortAfterMs: 100, forceAfterMs: 300 },
    });
    try {
      await host.start(
        handlers({
          "computer.sleep": async (_payload, signal) => {
            started.resolve();
            signal.addEventListener("abort", () => {
              aborted = true;
            });
            // Ignores the abort, like a provider call that does not take a signal.
            await new Promise(() => undefined);
          },
        }),
      );
      await publisher.enqueue({
        name: "computer.sleep",
        payload: { computerId: "stuck" },
        replaceKey: key,
      });
      await started.promise;
      await host.stop();
      expect(aborted).toBe(true);
      const row = await keyedRow(key);
      expect(row?.lockedAt).toBeNull();
      expect(row?.attempts).toBe(1);
    } finally {
      await publisher.cancel(key).catch(() => undefined);
      await publisher.close();
    }
  }, 15_000);

  async function keyedRow(key: string): Promise<{
    attempts: number;
    maxAttempts: number;
    runAt: Date;
    lockedAt: Date | null;
    payload: string;
  } | null> {
    const result = await testPool().query<{
      attempts: number;
      max_attempts: number;
      run_at: Date;
      locked_at: Date | null;
      payload: unknown;
    }>(
      "select attempts, max_attempts, run_at, locked_at, payload from graphile_worker._private_jobs where key = $1",
      [key],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      runAt: new Date(row.run_at),
      lockedAt: row.locked_at,
      payload: JSON.stringify(row.payload),
    };
  }
});
