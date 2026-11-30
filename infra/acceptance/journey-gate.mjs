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

/**
 * The tools that failed in a play and never worked there, from the structured outcome of the steps
 * its chats show (a step's status, never words). One tool broken like that in two journeys is a
 * shared cause, not two product failures (gate 5e7c736: one missing database identity failed 53 of
 * 61 hand-offs, and the gate played on for an hour).
 */
export function brokenTools(chats) {
  const outcome = new Map();
  for (const step of chats.flatMap((chat) => chat.messages ?? []).flatMap((m) => m.steps ?? [])) {
    const seen = outcome.get(step.label) ?? { failed: 0, worked: 0 };
    seen[step.failed ? "failed" : "worked"] += 1;
    outcome.set(step.label, seen);
  }
  return new Set([...outcome].filter(([, seen]) => seen.failed && !seen.worked).map(([l]) => l));
}

/** Each tool broken in at least `min` journeys, with those journeys (`byJourney`: name → tools). */
export function sharedBrokenTools(byJourney, min = 2) {
  const journeys = new Map();
  for (const [name, tools] of byJourney)
    for (const tool of tools) journeys.set(tool, [...(journeys.get(tool) ?? []), name]);
  return [...journeys]
    .filter(([, names]) => new Set(names).size >= min)
    .map(([tool, names]) => ({ tool, journeys: [...new Set(names)].sort() }));
}

export const ENVIRONMENT_FAULT = "environment fault (not counted)";

/**
 * Plays whose result counts: a play in batch b counts only when the check that closed batch b-1
 * (batch -1: the check before the gate started) and the one that closed batch b both passed, and
 * no check during batch b failed. Any other play is an environment fault, not a failure (a backup
 * left the database pool on an empty search_path one night and its 500s read as journey fails).
 * `checks`: [{ batch, ok, closes }], `closes` for the check taken once a batch ended.
 */
export function countedPlays(rows, checks) {
  const closed = (batch) =>
    checks.some((check) => check.batch === batch && check.closes);
  return rows.map((row) => {
    const around = checks.filter(
      (c) => c.batch === row.batch || (c.batch === row.batch - 1 && c.closes),
    );
    if (
      closed(row.batch - 1) &&
      closed(row.batch) &&
      around.every((check) => check.ok)
    )
      return row;
    return {
      ...row,
      pass: false,
      infra: true,
      notRun: true,
      environmentFault: true,
      failures: [ENVIRONMENT_FAULT, ...(row.failures ?? [])],
    };
  });
}
