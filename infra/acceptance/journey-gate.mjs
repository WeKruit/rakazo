// Which journeys may block a release, and which plays count as not run.
// A journey graduates from capability to regression once it has passed in two separate runs
// (Anthropic, "Demystifying evals for AI agents": capability evals that saturate graduate into the
// regression suite that gates; development standard rule 4: "blocks releases only after passing
// twice"). Only a failure of the test environment is "not run" (standard rule 6); a product that
// answers with a server error has failed.
import fs from "node:fs";
import path from "node:path";

/** Plays a run records, one JSON row per line: `results.jsonl` in a run's folder, or a --bench file. */
const RUN_FILE = /(^results\.jsonl$|-simulated\.jsonl$)/;

/** Every run file under `dir`, up to three folders deep (eval/gate-<sha>/simulated/results.jsonl). */
export function historyFiles(dir, depth = 3) {
  if (!dir || !fs.existsSync(dir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && RUN_FILE.test(entry.name)) files.push(full);
    else if (entry.isDirectory() && depth > 0) files.push(...historyFiles(full, depth - 1));
  }
  return files;
}

/** Each run's rows, one array per file; unreadable lines are skipped. */
export function readHistory(dir) {
  return historyFiles(dir).map((file) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      }),
  );
}

/**
 * Journeys that passed in at least two runs. A journey passed a run when at least one of its plays
 * ran there and every play that ran passed.
 */
export function graduated(runs) {
  const passes = new Map();
  for (const rows of runs) {
    const byJourney = Map.groupBy(
      rows.filter((row) => row.scenario && !row.infra),
      (row) => row.scenario,
    );
    for (const [name, plays] of byJourney)
      if (plays.every((row) => row.pass)) passes.set(name, (passes.get(name) ?? 0) + 1);
  }
  return new Set([...passes].filter(([, count]) => count >= 2).map(([name]) => name));
}

/**
 * Who failed a request the simulated recruiter's browser made: "environment" for no answer, a rate
 * limit or an edge/proxy error (no JSON body from the app); "product" when the app itself answered
 * with a server error; undefined when the request did not fail on the server side.
 */
export function serverFailure(status, contentType) {
  if (status === undefined) return "environment";
  if (status === 429 || status === 502 || status === 503 || status === 504) return "environment";
  if (status >= 500) return /\bjson\b/i.test(contentType ?? "") ? "product" : "environment";
  return undefined;
}

/** A play with no verdict is not run only when the environment broke it; anything else failed. */
export function playNotRun(verdict, error, isEnvironmentError) {
  if (verdict) return false;
  return !error || isEnvironmentError(error);
}
