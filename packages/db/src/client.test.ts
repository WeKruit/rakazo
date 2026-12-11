import { EventEmitter } from "node:events";
import {
  createLogger,
  createTestSink,
  installLogger,
  runCorrelatedJob,
  runWithLogContext,
} from "@rakazo/logging";
import type { PoolClient } from "pg";
import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closePoolSessions,
  createDb,
  createPool,
  isTooManyDatabaseConnections,
  LOST_REPLY_MS,
  NAMED_STATEMENT_MIN_CHARS,
  Prisma,
  parsePositiveInteger,
  retryOnTooManyConnections,
} from "./client.js";

const pools: Array<{ end: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

describe("createDb", () => {
  it("admits a bounded remote checkout once while preserving the snapshot transaction", async () => {
    const { prisma, pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    const client = Object.assign(new EventEmitter(), {
      query: vi.fn(async (_query: { text: string }) => ({ rows: [], fields: [], rowCount: 0 })),
      release: vi.fn(),
    });
    const ready = new Promise<PoolClient>((resolve) =>
      setTimeout(() => resolve(client as unknown as PoolClient), 2_500),
    );
    const checkout = vi.spyOn(pool, "connect").mockImplementation(() => ready);
    const read = vi.fn(async () => "snapshot");
    try {
      await expect(
        prisma.$transaction(read, {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        }),
      ).resolves.toBe("snapshot");
      expect(checkout).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledOnce();
      expect(client.query.mock.calls.map(([query]) => query.text)).toEqual([
        "BEGIN",
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
        "COMMIT",
      ]);
      expect(client.release).toHaveBeenCalledOnce();
    } finally {
      await ready;
      await prisma.$disconnect();
    }
  });
  it("caps the pg pool and swallows idle-client errors so they cannot crash the process", () => {
    const { pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      poolMax: 3,
      applicationName: "rakazo-test",
    });
    pools.push(pool);

    expect(pool.options.max).toBe(3);
    expect(pool.options.connectionTimeoutMillis).toBe(10_000);
    expect(pool.options.idleTimeoutMillis).toBe(0);
    expect(pool.options.application_name).toBe("rakazo-test");
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
    expect(pool.listenerCount("connect")).toBeGreaterThan(0);

    expect(() => pool.emit("error", new Error("idle client lost"))).not.toThrow();
  });

  it("defaults to a four-connection pool", () => {
    const { pool } = createDb("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    expect(pool.options.max).toBe(4);
  });
});

describe("pool wait log", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    installLogger(createLogger({ service: "rakazo-test", level: "off", sinks: [] }));
  });

  it("summarizes slow checkouts once per minute and stays quiet when nothing waited", async () => {
    vi.useFakeTimers({ now: 0 });
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-test", sinks: [sink] }));
    let delay = 0;
    vi.spyOn(Pool.prototype, "connect").mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ release: () => undefined } as unknown as PoolClient), delay),
        ) as never,
    );
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      poolMax: 2,
      applicationName: "rakazo-worker",
    });
    const checkout = async () => {
      const pending = pool.connect();
      await vi.advanceTimersByTimeAsync(delay);
      await pending;
    };

    await checkout();
    vi.setSystemTime(61_000);
    await checkout();
    expect(sink.events.filter((event) => event.message === "db.pool.wait")).toEqual([]);

    delay = 400;
    await checkout();
    delay = 0;
    vi.setSystemTime(130_000);
    await checkout();
    const waits = sink.events.filter((event) => event.message === "db.pool.wait");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({
      pool: "rakazo-worker",
      max: 2,
      checkouts: 2,
      waited: 1,
      maxMs: 400,
    });
  });

  it("reports a minute of slow statements even when no checkout waited", async () => {
    vi.useFakeTimers({ now: 0 });
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-test", sinks: [sink] }));
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      applicationName: "rakazo-api",
    });
    pools.push(pool);
    const client = Object.assign(new EventEmitter(), {
      query: (_text: string, callback?: (error: Error | null) => void) => {
        if (callback) {
          setTimeout(() => callback(null), 150);
          return undefined;
        }
        return new Promise((resolve) => setTimeout(resolve, 150));
      },
    });
    pool.emit("connect", client);
    const statement = (viaCallback: boolean) =>
      viaCallback
        ? new Promise<void>((resolve) => client.query("select 1", () => resolve()))
        : (client.query("select 1") as Promise<void>);

    for (const viaCallback of [true, false, true]) {
      const pending = statement(viaCallback);
      await vi.advanceTimersByTimeAsync(150);
      await pending;
    }
    vi.setSystemTime(61_000);
    const last = statement(false);
    await vi.advanceTimersByTimeAsync(150);
    await last;

    const reports = sink.events.filter((event) => event.message === "db.pool.wait");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      pool: "rakazo-api",
      waited: 0,
      queries: 4,
      queryP50Ms: 150,
    });
  });

  it("names a transaction that held its session for a second, with the row locks it took", async () => {
    vi.useFakeTimers({ now: 0 });
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-test", sinks: [sink] }));
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    const client = Object.assign(new EventEmitter(), {
      query: (text: string) =>
        new Promise((resolve) => setTimeout(resolve, text.startsWith("SELECT r") ? 1_200 : 1)),
    });
    pool.emit("connect", client);
    const transaction = async (lockText: string) => {
      for (const text of ["BEGIN", 'SELECT id FROM threads WHERE id=$1 FOR NO KEY UPDATE', lockText, "COMMIT"]) {
        const pending = client.query(text);
        await vi.advanceTimersByTimeAsync(1_300);
        await pending;
      }
    };
    await runWithLogContext({ "tool.name": "recruiting_research:calibration_round" }, () =>
      transaction("SELECT r.id FROM recruiting_roles r FOR SHARE OF r"),
    );
    const held = sink.events.filter((event) => event.message === "db.tx.held");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      work: "recruiting_research:calibration_round",
      statements: 2,
      locks: "SELECT id FROM threads WHERE id=$1 FOR NO KEY UPDATE | SELECT r.id FROM recruiting_roles r FOR SHARE OF r",
      slowestMs: 1_200,
      slowest: "SELECT recruiting_roles",
    });
  });

  it("counts a job's statements under the line that sent them", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-test", sinks: [sink] }));
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    const client = Object.assign(new EventEmitter(), { query: async () => undefined });
    pool.emit("connect", client);
    await runCorrelatedJob({
      name: "run.continue",
      payload: { runId: "run-1" },
      run: async () => {
        await client.query();
        await client.query();
      },
    });
    expect(sink.events.at(-1)).toMatchObject({
      message: "job.completed",
      "db.statements": 2,
      "db.sites": expect.stringMatching(
        /^db\/src\/client\.test\.ts:\d+ ×1 \d+ms; db\/src\/client\.test\.ts:\d+ ×1 /,
      ),
    });
  });

  it("names the job and source line of sampled checkouts", async () => {
    vi.useFakeTimers({ now: 0 });
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-test", sinks: [sink] }));
    vi.spyOn(Pool.prototype, "connect").mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ release: () => undefined } as unknown as PoolClient), 100),
        ) as never,
    );
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", { poolMax: 2 });
    const checkout = async () => {
      const pending = pool.connect();
      await vi.advanceTimersByTimeAsync(100);
      await pending;
    };
    await runWithLogContext({ "job.type": "run.continue" }, async () => {
      for (let i = 0; i < 10; i += 1) await checkout();
    });
    vi.setSystemTime(61_000);
    await checkout();
    const [wait] = sink.events.filter((event) => event.message === "db.pool.wait");
    expect(wait?.callers).toMatch(/run\.continue db\/src\/client\.test\.ts:\d+ ×10/);
  });
});

describe("parsePositiveInteger", () => {
  it("falls back when the value is missing, zero, or not an integer", () => {
    expect(parsePositiveInteger(undefined, 8)).toBe(8);
    expect(parsePositiveInteger("0", 8)).toBe(8);
    expect(parsePositiveInteger("nope", 8)).toBe(8);
    expect(parsePositiveInteger("6", 8)).toBe(6);
  });
});

describe("closePoolSessions", () => {
  it("ends checked-out sessions too, and forgets ones that already ended", async () => {
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    const session = () =>
      Object.assign(new EventEmitter(), {
        end: vi.fn(async () => undefined),
        query: vi.fn(async () => undefined),
      });
    const held = session();
    const gone = session();
    pool.emit("connect", held);
    pool.emit("connect", gone);
    gone.emit("end");
    await closePoolSessions(pool);
    expect(held.end).toHaveBeenCalledOnce();
    expect(gone.end).not.toHaveBeenCalled();
  });
});

describe("isTooManyDatabaseConnections", () => {
  it("recognises Prisma P2037, Postgres 53300 and a full Supabase pooler", () => {
    expect(isTooManyDatabaseConnections({ code: "P2037" })).toBe(true);
    expect(isTooManyDatabaseConnections({ code: "53300" })).toBe(true);
    expect(
      isTooManyDatabaseConnections(
        new Error("Too many database connections opened: sorry, too many clients already"),
      ),
    ).toBe(true);
    expect(
      isTooManyDatabaseConnections(
        Object.assign(
          new Error(
            "(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15",
          ),
          { code: "XX000" },
        ),
      ),
    ).toBe(true);
    expect(isTooManyDatabaseConnections(new Error("Max client connections reached"))).toBe(true);
    expect(isTooManyDatabaseConnections(new Error("relation does not exist"))).toBe(false);
    expect(isTooManyDatabaseConnections(undefined)).toBe(false);
  });

  it("walks a nested cause, matching the pg-pool unhandledRejection shape", () => {
    const root = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
    expect(isTooManyDatabaseConnections(new Error("pool.connect failed", { cause: root }))).toBe(
      true,
    );
  });
});

describe("retryOnTooManyConnections", () => {
  it("retries 53300 and returns the first success", async () => {
    const sleep = vi.fn(async () => undefined);
    let attempts = 0;
    const result = await retryOnTooManyConnections(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
        }
        return "ok";
      },
      { sleep },
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry unrelated failures", async () => {
    const error = new Error("relation does not exist");
    await expect(
      retryOnTooManyConnections(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });
});

describe("lost database replies", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops a session whose statement never answers, so the caller fails instead of waiting forever", async () => {
    vi.useFakeTimers({ now: 0 });
    installLogger(createLogger({ service: "rakazo-test", sinks: [createTestSink()] }));
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo");
    pools.push(pool);
    const destroy = vi.fn();
    // A half-open socket after a pooler failover: the statement is sent and nothing ever comes back.
    const lost = Object.assign(new EventEmitter(), {
      connection: { stream: { destroy } },
      query: (_text: string) => new Promise(() => undefined),
    });
    const healthy = Object.assign(new EventEmitter(), {
      connection: { stream: { destroy: vi.fn() } },
      query: (_text: string) => new Promise((resolve) => setTimeout(resolve, 60_000)),
    });
    pool.emit("connect", lost);
    pool.emit("connect", healthy);

    void lost.query("select 1");
    const answered = healthy.query("select 1");
    await vi.advanceTimersByTimeAsync(60_000);
    await answered;
    // Postgres ends any statement at its own statement_timeout; past that, the reply is not coming.
    await vi.advanceTimersByTimeAsync(LOST_REPLY_MS - 60_000 - 1);
    expect(destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(destroy).toHaveBeenCalledOnce();
    expect(healthy.connection.stream.destroy).not.toHaveBeenCalled();
  });
});

describe("createPool", () => {
  it("builds a bounded pool with connect-retry and idle-error listeners", () => {
    const pool = createPool("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", {
      poolMax: 2,
      applicationName: "rakazo-pool-test",
    });
    pools.push(pool);
    expect(pool.options.max).toBe(2);
    expect(pool.options.connectionTimeoutMillis).toBe(10_000);
    expect(pool.options.idleTimeoutMillis).toBe(0);
    expect(pool.options.application_name).toBe("rakazo-pool-test");
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
    expect(pool.listenerCount("connect")).toBeGreaterThan(0);
    expect(() => pool.emit("error", new Error("idle client lost"))).not.toThrow();
  });

  it("names long statements once per text only when the URL asks for named statements", () => {
    const sent = (target: string, statement: { text: string; name?: string }) => {
      const pool = createPool(target);
      pools.push(pool);
      const query = vi.fn((_statement: unknown) => Promise.resolve({ rows: [] }));
      const client = Object.assign(new EventEmitter(), { query }) as unknown as PoolClient;
      pool.emit("connect", client);
      void client.query(statement);
      expect(pool.options.connectionString).not.toContain("named_statements");
      return query.mock.calls[0]?.[0] as { text: string; name?: string };
    };
    const long = { text: `SELECT 1 -- ${"x".repeat(NAMED_STATEMENT_MIN_CHARS)}` };
    const named = "postgres://rakazo:rakazo@127.0.0.1:9/rakazo?named_statements=1";

    const first = sent(named, long);
    expect(first.name).toMatch(/^rk_[0-9a-f]{24}$/);
    expect(sent(named, { ...long }).name).toBe(first.name);
    expect(sent(named, { text: `${long.text}y` }).name).not.toBe(first.name);
    expect(sent(named, { text: "SELECT 1" }).name).toBeUndefined();
    expect(sent(named, { ...long, name: "own" }).name).toBe("own");
    expect(sent("postgres://rakazo:rakazo@127.0.0.1:9/rakazo", long).name).toBeUndefined();
  });
});
