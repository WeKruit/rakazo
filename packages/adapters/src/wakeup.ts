import { EventEmitter } from "node:events";
import {
  type BackgroundJob,
  type BackgroundJobHandlers,
  dispatchBackgroundJob,
  type JobPublisher,
  type JobWorkerHost,
} from "@rakazo/adapter-kit";
import { isDatabaseUnreachable } from "@rakazo/db";
import { getLogger, runCorrelatedJob, unwrapJobPayload, wrapJobPayload } from "@rakazo/logging";
import type { JobHelpers, Runner, WorkerEvents, WorkerPool, WorkerUtils } from "graphile-worker";
import { makeWorkerUtils, run } from "graphile-worker";
import type { Pool } from "pg";

/** Automation runs queue behind a recruiter's turn when every worker slot is busy; graphile runs lower priority numbers first. */
const BACKGROUND_PRIORITY = 10;

// Share the caller's pg.Pool instead of opening a separate connectionString-based
// pool per graphile-worker component: three independent pools per worker process
// (Prisma + publisher + runner) triples the connection footprint against Postgres'
// max_connections for no benefit, since they never need isolation from each other.
export class GraphileJobPublisher implements JobPublisher {
  private utils: Promise<WorkerUtils> | undefined;
  private closed = false;

  constructor(private readonly pgPool: Pool) {}

  async enqueue(job: BackgroundJob): Promise<void> {
    const utils = await this.getUtils();
    const priority = this.priority(job);
    const key = job.replaceKey;
    if (!job.keepExisting || !key) {
      await utils.addJob(job.name, wrapJobPayload(job.payload), {
        runAt: job.availableAt,
        jobKey: key,
        maxAttempts: job.maxAttempts,
        ...(priority ? { priority } : {}),
        ...(job.queue ? { queueName: job.queue } : {}),
      });
      return;
    }
    // One transaction: the row lock orders this decision against get_job's
    // FOR UPDATE SKIP LOCKED, so a job cannot start between the read and add_job.
    await utils.withPgClient(async (client) => {
      await client.query("begin");
      try {
        const found = await client.query<KeptJobRow>(
          "select attempts, max_attempts, locked_at from graphile_worker._private_jobs where key = $1 for update",
          [key],
        );
        await client.query(
          `select graphile_worker.add_job(
             identifier => $1::text, payload => $2::json, run_at => $3::timestamptz,
             max_attempts => $4::int, job_key => $5::text, priority => $6::int,
             job_key_mode => $7::text, queue_name => $8::text)`,
          [
            job.name,
            JSON.stringify(wrapJobPayload(job.payload)),
            job.availableAt?.toISOString() ?? null,
            job.maxAttempts ?? null,
            key,
            priority || null,
            keepExistingMode(found.rows[0]),
            job.queue ?? null,
          ],
        );
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      }
    });
  }

  private priority(job: BackgroundJob): number {
    // Staging 11-16: about 20,000 routine wakeups due in one hour queued ahead of recruiters'
    // turns at the same priority, and a first reply waited 12 s to start. Staging 11-30: reply
    // check-ins held the pool and a new role's first input waited 21 s.
    return job.name === "routine.wakeup" || job.name === "recruiting_checkin.start"
      ? BACKGROUND_PRIORITY
      : 0;
  }

  async cancel(key: string): Promise<void> {
    const utils = await this.getUtils();
    await utils.withPgClient(async (client) => {
      await client.query("select graphile_worker.remove_job($1::text)", [key]);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.utils) await (await this.utils).release();
  }

  private getUtils(): Promise<WorkerUtils> {
    if (this.closed) throw new Error("Background job publisher is closed");
    // Publishing shares the query pool, which may be a transaction-mode pooler; those hand each
    // statement to any backend, so a prepared statement may not exist where it runs.
    this.utils ??= makeWorkerUtils({ pgPool: this.pgPool, noPreparedStatements: true });
    return this.utils;
  }
}

interface KeptJobRow {
  attempts: number;
  max_attempts: number;
  locked_at: Date | null;
}

/**
 * unsafe_dedupe only in graphile's safe window (job-key docs): a job that has not started and has
 * attempts left, including one waiting out its retry backoff, is kept with its attempts and run_at.
 * replace otherwise: an exhausted row would stay queued forever under unsafe_dedupe, and a started
 * job may already have read the state this request is about, or belong to a worker that died.
 */
function keepExistingMode(existing: KeptJobRow | undefined): "unsafe_dedupe" | "replace" {
  if (!existing || Number(existing.attempts) >= Number(existing.max_attempts)) return "replace";
  if (existing.locked_at) return "replace";
  return "unsafe_dedupe";
}

/** How often a waiting worker asks for the job leader lock during a rolling deploy. */
const LEADER_RETRY_MS = 2_000;

/** Same bounded backoff the worker uses around jobHost.start for 53300. */
export function databaseCapacityBackoffMs(attempt: number): number {
  return Math.min(30_000, 200 * 2 ** Math.min(attempt, 8));
}

export class GraphileJobWorkerHost implements JobWorkerHost {
  private runner: Runner | undefined;
  private workerPool: WorkerPool | undefined;
  private handlers: BackgroundJobHandlers | undefined;
  private stopping = false;
  private superviseTask: Promise<void> | undefined;
  private wakeSleep: (() => void) | undefined;

  constructor(
    private readonly pgPool: Pool,
    private readonly options: {
      concurrency?: number;
      pollInterval?: number;
      noHandleSignals?: boolean;
      /**
       * Elects the one process that runs jobs. During a rolling deploy the new container's worker
       * starts while the old one still runs jobs, so start waits until it holds this lock (the old
       * worker releases it once its jobs have stopped). Holding it, no other live worker holds a
       * job lock: any lock left is a killed worker's, and start releases it. stop releases it last.
       */
      leader?: { tryAcquire(): Promise<boolean>; release(): Promise<void> };
      /**
       * One shutdown timeline from stop(): graphile's gracefulShutdown stops fetching and waits;
       * each running job's signal aborts at `abortAfterMs` (gracefulShutdownAbortTimeout); at
       * `forceAfterMs` forcefulShutdown fails the jobs still running back to the queue, where they
       * retry with backoff. Omitted, stop() waits for every running job.
       */
      shutdown?: { abortAfterMs: number; forceAfterMs: number };
      /** Test seam: delay between 53300 restart attempts. */
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {}

  async start(handlers: BackgroundJobHandlers): Promise<void> {
    if (this.runner || this.superviseTask) return;
    this.stopping = false;
    this.handlers = handlers;
    const leader = this.options.leader;
    if (leader) {
      let waited = false;
      while (!(await leader.tryAcquire())) {
        if (this.stopping) return;
        if (!waited) getLogger().info("jobs.waiting_for_leader");
        waited = true;
        await this.delay(LEADER_RETRY_MS);
      }
      if (this.stopping) return void (await leader.release());
      if (waited) getLogger().info("jobs.leader_acquired");
      await releaseDeadWorkerLocks(this.pgPool);
    }
    await this.launchRunner();
    // run() resolves once the runner is up; runner.promise can still reject later
    // (e.g. Postgres 53300). Observe it so a dead runner cannot leave the worker
    // process idle forever while unhandledRejection swallows that same error.
    this.superviseTask = this.supervise();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.wakeSleep?.();
    try {
      const runner = this.runner;
      const forceAfterMs = this.options.shutdown?.forceAfterMs;
      if (runner && forceAfterMs !== undefined) {
        const graceful = runner.stop();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"deadline">((resolve) => {
          timer = setTimeout(() => resolve("deadline"), forceAfterMs);
        });
        const outcome = await Promise.race([graceful.then(() => "stopped" as const), deadline]);
        clearTimeout(timer);
        // A job that ignores its abort never settles, and graceful shutdown waits on it; after
        // forcefulShutdown has failed it back to the queue there is nothing left to wait for.
        // runner.kill() is not used: once gracefulShutdown has deactivated the pool, 0.17.3's
        // kill() skips forcefulShutdown.
        if (outcome === "deadline") {
          void graceful.catch(() => undefined);
          await this.workerPool?.forcefulShutdown("Shutdown deadline reached");
        }
      } else {
        await runner?.stop();
      }
    } finally {
      await this.superviseTask?.catch(() => undefined);
      this.runner = undefined;
      this.workerPool = undefined;
      this.superviseTask = undefined;
      this.handlers = undefined;
      // Last: the next worker may release every job lock once it holds this.
      await this.options.leader?.release();
    }
  }

  private async launchRunner(): Promise<void> {
    const handlers = this.handlers;
    if (!handlers) throw new Error("Background job worker has no handlers");
    const taskList = Object.fromEntries(
      Object.keys(handlers).map((name) => [
        name,
        async (payload: unknown, helpers: JobHelpers) => {
          const unpacked = unwrapJobPayload(payload);
          await runCorrelatedJob({
            name,
            payload: unpacked.payload,
            correlation: unpacked.correlation,
            run: () => dispatchBackgroundJob(handlers, name, unpacked.payload, helpers.abortSignal),
          });
        },
      ]),
    );
    const concurrency = this.options.concurrency ?? 4;
    // The runner does not expose its pool; graphile hands it out on `pool:create`.
    const events = new EventEmitter() as WorkerEvents;
    events.on("pool:create", ({ workerPool }) => {
      this.workerPool = workerPool;
    });
    const runner = await run({
      events,
      pgPool: this.pgPool,
      concurrency,
      pollInterval: this.options.pollInterval ?? idlePollInterval(concurrency),
      noHandleSignals: this.options.noHandleSignals,
      ...(this.options.shutdown
        ? { gracefulShutdownAbortTimeout: this.options.shutdown.abortAfterMs }
        : {}),
      taskList,
    });
    runner.events.on("job:failed", ({ job, error }) => {
      // The queue will not try this job again: one error line the deployment owner can alert on.
      // Runs are not lost with it; the reconciler re-queues any run still waiting.
      if (job.attempts >= job.max_attempts)
        getLogger().error("job.exhausted", error, {
          "job.type": job.task_identifier,
          "job.attempts": job.attempts,
        });
    });
    if (this.stopping) {
      await runner.stop().catch(() => undefined);
      return;
    }
    this.runner = runner;
  }

  private delay(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const sleep =
      this.options.sleep ??
      ((wait: number) => new Promise<void>((resolve) => setTimeout(resolve, wait)));
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.wakeSleep = undefined;
        resolve();
      };
      this.wakeSleep = finish;
      void Promise.resolve(sleep(ms)).then(finish, finish);
    });
  }

  private async supervise(): Promise<void> {
    for (;;) {
      const runner = this.runner;
      if (!runner || this.stopping) return;
      try {
        await runner.promise;
        return;
      } catch (error) {
        if (this.stopping) return;
        if (this.runner === runner) this.runner = undefined;
        if (!isDatabaseUnreachable(error)) throw error;
        // Back off after every lifecycle 53300 (runner death or failed relaunch),
        // not only when launchRunner rejects — otherwise a runner that starts then
        // dies again under saturation reconnects with no delay.
        for (let attempt = 0; ; attempt += 1) {
          if (this.stopping) return;
          await this.delay(databaseCapacityBackoffMs(attempt));
          if (this.stopping) return;
          try {
            await this.launchRunner();
            if (this.stopping || !this.runner) return;
            break;
          } catch (startError) {
            if (!isDatabaseUnreachable(startError)) throw startError;
          }
        }
      }
    }
  }
}

/**
 * Graphile's open-source worker holds a killed worker's jobs (and any named queue) locked for four
 * hours, so a worker killed mid-job leaves those jobs unretried that long. Its documented remedy
 * is forceUnlockWorkers for workers known to be dead (Worker Pro finds them by heartbeat). A sole
 * worker that has not started yet knows every lock holder is dead.
 */
export async function releaseDeadWorkerLocks(pgPool: Pool): Promise<void> {
  const utils = await makeWorkerUtils({ pgPool });
  try {
    await utils.migrate();
    const { rows } = await pgPool.query<{ locked_by: string }>(
      `SELECT locked_by FROM graphile_worker._private_jobs WHERE locked_by IS NOT NULL
       UNION SELECT locked_by FROM graphile_worker._private_job_queues WHERE locked_by IS NOT NULL`,
    );
    if (rows.length === 0) return;
    await utils.forceUnlockWorkers(rows.map((row) => row.locked_by));
    getLogger().warn("jobs.dead_worker_locks_released", { "worker.count": rows.length });
  } finally {
    await utils.release();
  }
}

/**
 * New jobs arrive at once through graphile's LISTEN; polling only picks up scheduled jobs and
 * missed notifications. Every idle slot polls on its own, so the interval grows with the slots to
 * keep idle polling near 5 fetches a second: 50 slots at 2 s were 25 a second, which kept the
 * worker's 4 session connections busy and queued every job fetch and completion behind them.
 */
export function idlePollInterval(concurrency: number): number {
  return Math.max(2_000, concurrency * 200);
}

/** Graphile's default when a job sets no cap. */
const DEFAULT_JOB_MAX_ATTEMPTS = 25;

/** The in-process queue has no shutdown deadline: close() waits for every running job. */
const IN_PROCESS_SIGNAL = new AbortController().signal;

interface QueuedJob {
  name: BackgroundJob["name"];
  payload: unknown;
  availableAt?: Date;
  replaceKey?: string;
  attempts: number;
  maxAttempts: number;
}

function toQueuedJob(job: BackgroundJob): QueuedJob {
  return {
    name: job.name,
    payload: wrapJobPayload(job.payload),
    availableAt: job.availableAt,
    replaceKey: job.replaceKey,
    attempts: 0,
    maxAttempts: job.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS,
  };
}

export class InMemoryJobQueue implements JobPublisher, JobWorkerHost {
  private handlers: BackgroundJobHandlers | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly scheduled = new Map<ReturnType<typeof setTimeout>, QueuedJob>();
  private readonly keyed = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly active = new Set<Promise<void>>();
  /** The last started job of each serial key; the next one waits for it. */
  private readonly failures = new Map<BackgroundJob["name"], number>();
  private readonly closingJobs: QueuedJob[] = [];
  private draining: Promise<void> | undefined;
  private closed = false;
  private stopped = false;
  private closing = false;
  private acceptingClosingJobs = false;
  private closeRequested = false;

  async enqueue(job: BackgroundJob): Promise<void> {
    const stored = toQueuedJob(job);
    if (this.closed) throw new Error("Background job publisher is closed");
    if (this.stopped) throw new Error("Background job publisher is stopped");
    // Keep a keyed job only while attempts remain. An exhausted row stays
    // queued in Graphile and would never run again under unsafe_dedupe.
    const existing = this.existingJob(stored.replaceKey);
    if (job.keepExisting && existing && existing.attempts < existing.maxAttempts) {
      return;
    }
    if (this.closing) {
      this.enqueueWhileClosing(stored);
      return;
    }
    if (stored.replaceKey) {
      await this.cancel(stored.replaceKey);
      if (this.closed) throw new Error("Background job publisher is closed");
      if (this.stopped) throw new Error("Background job publisher is stopped");
      if (this.closing) {
        this.enqueueWhileClosing(stored);
        return;
      }
    }
    const delay = stored.availableAt ? Math.max(0, stored.availableAt.getTime() - Date.now()) : 0;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.scheduled.delete(timer);
      if (stored.replaceKey && this.keyed.get(stored.replaceKey) === timer) {
        this.keyed.delete(stored.replaceKey);
      }
      const handlers = this.handlers;
      if (!handlers) return;
      void this.dispatch(handlers, stored);
    }, delay);
    this.timers.add(timer);
    this.scheduled.set(timer, stored);
    if (stored.replaceKey) this.keyed.set(stored.replaceKey, timer);
  }

  async cancel(replaceKey: string): Promise<void> {
    const closing = this.closingJobs.findIndex((job) => job.replaceKey === replaceKey);
    if (closing >= 0) this.closingJobs.splice(closing, 1);
    const timer = this.keyed.get(replaceKey);
    if (!timer) return;
    clearTimeout(timer);
    this.keyed.delete(replaceKey);
    this.timers.delete(timer);
    this.scheduled.delete(timer);
  }

  /** Attempts and schedule for a keyed job that is still queued. */
  keyedJob(
    replaceKey: string,
  ): { attempts: number; maxAttempts: number; availableAt?: Date } | undefined {
    const job = this.existingJob(replaceKey);
    if (!job) return undefined;
    return {
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      availableAt: job.availableAt ? new Date(job.availableAt.getTime()) : undefined,
    };
  }

  /** Count one failed attempt on a keyed job that is still queued. */
  recordFailedAttempt(replaceKey: string): void {
    const job = this.existingJob(replaceKey);
    if (!job) throw new Error("No keyed background job");
    job.attempts += 1;
  }

  private existingJob(replaceKey: string | undefined): QueuedJob | undefined {
    if (!replaceKey) return undefined;
    const timer = this.keyed.get(replaceKey);
    const scheduled = timer ? this.scheduled.get(timer) : undefined;
    if (scheduled) return scheduled;
    return this.closingJobs.find((queued) => queued.replaceKey === replaceKey);
  }

  async start(handlers: BackgroundJobHandlers): Promise<void> {
    this.handlers = handlers;
    this.stopped = false;
  }

  async stop(): Promise<void> {
    await this.drain();
  }

  /** Wait for due work and its immediate descendants without closing the queue. */
  async awaitIdle(): Promise<void> {
    for (;;) {
      const handlers = this.handlers;
      if (!handlers) return;
      for (const [timer, job] of this.scheduled) {
        if (job.availableAt && job.availableAt.getTime() > Date.now()) continue;
        clearTimeout(timer);
        this.timers.delete(timer);
        this.scheduled.delete(timer);
        if (job.replaceKey && this.keyed.get(job.replaceKey) === timer) {
          this.keyed.delete(job.replaceKey);
        }
        void this.dispatch(handlers, job);
      }
      if (this.active.size === 0) return;
      await Promise.all([...this.active]);
    }
  }

  /** Payloads and error text remain private; verification can inspect failed job kinds. */
  failureCounts(): Array<{ name: BackgroundJob["name"]; count: number }> {
    return [...this.failures].map(([name, count]) => ({ name, count }));
  }

  private dispatch(handlers: BackgroundJobHandlers, job: QueuedJob): Promise<void> {
    const unpacked = unwrapJobPayload(job.payload);
    const run = () =>
      runCorrelatedJob({
        name: job.name,
        payload: unpacked.payload,
        correlation: unpacked.correlation,
        run: () => dispatchBackgroundJob(handlers, job.name, unpacked.payload, IN_PROCESS_SIGNAL),
      }).catch(() => {
        this.failures.set(job.name, (this.failures.get(job.name) ?? 0) + 1);
      });
    const active = run();
    this.active.add(active);
    void active.finally(() => this.active.delete(active));
    return active;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closeRequested = true;
    await this.drain();
  }

  private enqueueWhileClosing(job: QueuedJob): void {
    if (job.replaceKey) {
      const existing = this.closingJobs.findIndex((queued) => queued.replaceKey === job.replaceKey);
      if (existing >= 0) this.closingJobs.splice(existing, 1);
    }
    if (job.availableAt && job.availableAt.getTime() > Date.now()) {
      // Delayed in-memory jobs are intentionally discarded on shutdown; durable
      // schedulers reconcile them after restart. Never run them early.
      return;
    }
    if (!this.acceptingClosingJobs) throw new Error("Background job publisher is closing");
    this.closingJobs.push(job);
  }

  private async drain(): Promise<void> {
    if (this.draining) return this.draining;
    const draining = this.performDrain();
    this.draining = draining;
    try {
      await draining;
    } finally {
      if (this.draining === draining) this.draining = undefined;
    }
  }

  private async performDrain(): Promise<void> {
    this.closing = true;
    this.acceptingClosingJobs = true;
    for (const timer of this.timers) {
      clearTimeout(timer);
      const job = this.scheduled.get(timer);
      if (job) this.enqueueWhileClosing(job);
    }
    this.timers.clear();
    this.scheduled.clear();
    this.keyed.clear();
    await Promise.all(this.active);
    this.acceptingClosingJobs = false;
    const handlers = this.handlers;
    const closingJobs = this.closingJobs.splice(0);
    if (!handlers && closingJobs.length > 0) {
      throw new Error("Background job publisher is closing");
    }
    if (handlers) {
      for (const job of closingJobs) void this.dispatch(handlers, job);
    }
    await Promise.all(this.active);
    this.handlers = undefined;
    this.closed = this.closeRequested;
    this.stopped = !this.closeRequested;
    this.closing = false;
  }
}

const QUEUE_REPORT_MS = 60_000;

/** The job queue's backlog: ready jobs, the oldest one's wait, running and exhausted jobs. */
export async function readJobQueue(pool: Pick<Pool, "query">) {
  const { rows } = await pool.query<Record<string, string | number | null>>(
    `select
       count(*) filter (where j.is_available and j.run_at <= now()) as ready,
       count(*) filter (where j.is_available and j.run_at <= now()
         and t.identifier = 'session.drive') as "readyChats",
       coalesce(extract(epoch from now() - min(j.run_at)
         filter (where j.is_available and j.run_at <= now())), 0)::int as "oldestReadySeconds",
       count(*) filter (where j.locked_at is not null) as running,
       count(*) filter (where j.attempts >= j.max_attempts and j.last_error is not null)
         as exhausted
     from graphile_worker._private_jobs j
     join graphile_worker._private_tasks t on t.id = j.task_id`,
  );
  const row = rows[0] ?? {};
  return {
    ready: Number(row.ready ?? 0),
    readyChats: Number(row.readyChats ?? 0),
    oldestReadySeconds: Number(row.oldestReadySeconds ?? 0),
    running: Number(row.running ?? 0),
    exhausted: Number(row.exhausted ?? 0),
  };
}

/**
 * Logs one `jobs.queue` line a minute: jobs ready but not yet started, how long the oldest has
 * waited, conversation drives (`session.drive`) among them, and jobs running now against the slot
 * count. A conversation drive that waits here means every worker slot is busy.
 */
export function startJobQueueReporter(pool: Pool, slots: number, signal: AbortSignal): void {
  const report = async () => {
    const queue = await readJobQueue(pool);
    // Resident size beside the JavaScript heap: a gap that only grows is native memory kept.
    const memory = process.memoryUsage();
    getLogger().info("jobs.queue", {
      rssMb: Math.round(memory.rss / 1e6),
      heapUsedMb: Math.round(memory.heapUsed / 1e6),
      externalMb: Math.round(memory.external / 1e6),
      slots,
      ...queue,
    });
  };
  const timer = setInterval(() => {
    void report().catch((error: unknown) =>
      getLogger().warn("jobs.queue report failed", { error: String(error) }),
    );
  }, QUEUE_REPORT_MS);
  timer.unref();
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
