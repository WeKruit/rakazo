import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";

export type LocalScope = {
  runId: string;
  shard: string;
  caseName: string;
  sampleIndex: number;
  attempt: number;
};

export function newRunId() {
  return randomBytes(8).toString("hex");
}

export function executionScope(
  runId: string,
  shard: string,
  caseName: string,
  sampleIndex: number,
  attempt: number,
): LocalScope {
  if (!/^[a-zA-Z0-9_-]+$/.test(caseName)) throw new Error("Invalid case name");
  return { runId, shard, caseName, sampleIndex, attempt };
}

/** Postgres identifiers are 63 bytes. The name is unique per execution unit and starts with a letter. */
export function isolatedDatabaseName(scope: LocalScope, prefix = "l") {
  const digest = createHash("sha256")
    .update([scope.runId, scope.shard, scope.caseName, scope.sampleIndex, scope.attempt].join("\n"))
    .digest("hex")
    .slice(0, 24);
  const name = `${prefix}_${digest}`;
  if (name.length > 63) throw new Error("database name exceeds 63 characters");
  return name;
}

export function isolatePaths(root: string, scope: LocalScope) {
  const id = [scope.runId, scope.shard, scope.caseName, scope.sampleIndex, scope.attempt].join("/");
  return {
    dataDir: `${root}/data/${id}`,
    home: `${root}/home/${id}`,
    reportDir: `${root}/report/${id}`,
  };
}

const EXTERNAL_KEYS = [
  "OPENROUTER_API_KEY",
  "MODEL_API_KEY",
  "ANTHROPIC_API_KEY",
  "EXA_API_KEY",
  "INSTANTLY_API_KEY",
  "CURSOR_API_KEY",
  "OPENAI_API_KEY",
  "COMPOSIO_API_KEY",
  "E2B_API_KEY",
  "DAYTONA_API_KEY",
  "BOX_API_KEY",
] as const;

export function offlineEnv(env: Record<string, string | undefined>) {
  const next: Record<string, string | undefined> = {
    ...env,
    RAKAZO_OFFLINE: "1",
    CLOUD_AGENT_PROVIDER: "emulator",
    SIGNUP_ALLOWLIST: env.SIGNUP_ALLOWLIST ?? "",
  };
  for (const key of EXTERNAL_KEYS) next[key] = "";
  return next;
}

/** A host that was not recorded in this run's fixtures fails before any network call. */
export function requireFixture(url: string, recorded: readonly string[]) {
  const host = new URL(url).host;
  if (!recorded.includes(host)) throw new Error(`missing fixture: ${host}`);
}

export function bindEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

/** Create the shared actor role once. A later run must not rotate its password. */
export function actorRoleSql(password: string, shared: boolean) {
  const safe = password.replaceAll("'", "''");
  if (shared)
    return `DO $role$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
        CREATE ROLE rakazo_actor LOGIN PASSWORD '${safe}' NOINHERIT;
      END IF;
    END $role$;`;
  return `DO $role$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
      CREATE ROLE rakazo_actor NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS;
    END IF;
    ALTER ROLE rakazo_actor LOGIN PASSWORD '${safe}';
  END $role$;`;
}

export type StageTiming = {
  resourceWaitMs: number;
  dbCloneMs: number;
  firstResponseMs: number;
  runMs: number;
  gradeMs: number;
  cleanupMs: number;
};

export function emptyTiming(): StageTiming {
  return {
    resourceWaitMs: 0,
    dbCloneMs: 0,
    firstResponseMs: 0,
    runMs: 0,
    gradeMs: 0,
    cleanupMs: 0,
  };
}
