// One local invocation: pnpm test:local -- --cases steer,queued-stop --workers 2
// Each case gets its own database cloned from a migrated template, its own data, home, report
// directory, and ports. External API keys are cleared. Unrecorded hosts fail as a missing fixture.

import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { keepFirstFailure } from "../../../../infra/acceptance/evidence-gate.mjs";
import { schedulePlays } from "../../../../infra/acceptance/play-scheduler.mjs";
import {
  actorRoleSql,
  bindEphemeralPort,
  emptyTiming,
  executionScope,
  isolatedDatabaseName,
  isolatePaths,
  newRunId,
  offlineEnv,
  type StageTiming,
} from "./local-isolation.js";

const args = process.argv.slice(2);
const option = (name: string, fallback?: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const flag = (name: string) => args.includes(name);

const cases = (option("--cases", "") ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
const workers = Math.min(4, Math.max(2, Number(option("--workers", "2")) || 2));
const attempts = Math.max(1, Number(option("--attempts", "1")) || 1);
const dryRun = flag("--dry-run");
const runId = newRunId();
const root = path.resolve("test-report", "local", runId);
const template = process.env.LOCAL_DATABASE_URL ?? process.env.INTEGRATION_DATABASE_URL;

type Unit = {
  id: string;
  caseName: string;
  sampleIndex: number;
  attempt: number;
  database: string;
  timing: StageTiming;
};

function units(): Unit[] {
  return cases.flatMap((caseName, shard) =>
    Array.from({ length: attempts }, (_, attempt) => {
      const scope = executionScope(runId, String(shard), caseName, 0, attempt + 1);
      return {
        id: `${caseName}#${attempt + 1}`,
        caseName,
        sampleIndex: 0,
        attempt: attempt + 1,
        database: isolatedDatabaseName(scope, "product_role"),
        timing: emptyTiming(),
      };
    }),
  );
}

function adminUrl(databaseUrl: string) {
  const admin = new URL(databaseUrl);
  admin.pathname = "/postgres";
  return admin;
}

async function psql(databaseUrl: string, statement: string) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  await promisify(execFile)("psql", [
    adminUrl(databaseUrl).toString(),
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    statement,
  ]);
}

async function main() {
  if (!cases.length) {
    console.error("Usage: pnpm test:local -- --cases steer,queued-stop --workers 2");
    process.exit(2);
  }
  const planned = units();
  console.log(JSON.stringify({ runId, workers, cases: planned.map((unit) => unit.database) }));
  if (dryRun) return;
  if (!template) {
    console.error("env_error: set LOCAL_DATABASE_URL to a migrated local template database");
    process.exit(2);
  }
  const parsed = new URL(template);
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname)) {
    console.error("env_error: LOCAL_DATABASE_URL must be a local database");
    process.exit(2);
  }
  const actorPassword = process.env.RAKAZO_ACTOR_PASSWORD ?? runId;
  const waitStarted = Date.now();
  await psql(template, actorRoleSql(actorPassword, true));
  const resourceWaitMs = Date.now() - waitStarted;
  const created: string[] = [];
  try {
    const results = await schedulePlays(planned, {
      workers,
      run: async (task) => runUnit(task as Unit, resourceWaitMs, created),
    });
    const byCase = new Map<string, { status: string; exitCode: number }[]>();
    for (const result of results) {
      const value = result.value as { caseName: string; status: string; exitCode: number };
      const list = byCase.get(value.caseName) ?? [];
      list.push(value);
      byCase.set(value.caseName, list);
    }
    let exitCode = 0;
    for (const [caseName, attemptsForCase] of byCase) {
      const kept = keepFirstFailure(attemptsForCase);
      console.log(`${caseName}: ${kept.status}`);
      if (kept.exitCode) exitCode = kept.exitCode;
    }
    process.exitCode = exitCode;
  } finally {
    for (const name of created) {
      await psql(
        template,
        `DROP DATABASE IF EXISTS "${name.replaceAll('"', "")}" WITH (FORCE)`,
      ).catch(() => undefined);
    }
  }
}

async function runUnit(unit: Unit, resourceWaitMs: number, created: string[]) {
  unit.timing.resourceWaitMs = resourceWaitMs;
  const paths = isolatePaths(
    root,
    executionScope(runId, "0", unit.caseName, unit.sampleIndex, unit.attempt),
  );
  await mkdir(paths.dataDir, { recursive: true });
  await mkdir(paths.home, { recursive: true });
  await mkdir(paths.reportDir, { recursive: true });
  const templateName = new URL(template!).pathname.slice(1).replaceAll('"', '""');
  const cloneStarted = Date.now();
  await psql(template!, `CREATE DATABASE "${unit.database}" TEMPLATE "${templateName}"`);
  created.push(unit.database);
  unit.timing.dbCloneMs = Date.now() - cloneStarted;
  const databaseUrl = new URL(template!);
  databaseUrl.pathname = `/${unit.database}`;
  const port = await bindEphemeralPort();
  const env = offlineEnv({
    ...process.env,
    DATABASE_URL: databaseUrl.toString(),
    REALTIME_DATABASE_URL: databaseUrl.toString(),
    DATA_DIR: paths.dataDir,
    HOME: paths.home,
    RAKAZO_RUN_ID: runId,
    RAKAZO_LOCAL: "1",
    API_PORT: String(port),
    PLAYWRIGHT_OUTPUT_DIR: paths.reportDir,
  });
  const runStarted = Date.now();
  const code = await new Promise<number>((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "infra/acceptance/product-role-return.mjs", unit.caseName],
      {
        env: env as NodeJS.ProcessEnv,
        stdio: "inherit",
      },
    );
    child.on("exit", (status) => resolve(status ?? 1));
  });
  unit.timing.runMs = Date.now() - runStarted;
  const cleanupStarted = Date.now();
  await rm(paths.dataDir, { recursive: true, force: true });
  unit.timing.cleanupMs = Date.now() - cleanupStarted;
  console.log(JSON.stringify({ id: unit.id, timing: unit.timing, code }));
  const status = code === 0 ? "pass" : "product_fail";
  return { caseName: unit.caseName, status, exitCode: code === 0 ? 0 : 1 };
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
});
