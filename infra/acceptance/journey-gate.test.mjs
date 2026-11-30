import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  brokenTools,
  countedPlays,
  graduated,
  playNotRun,
  readHistory,
  serverFailure,
  sharedBrokenTools,
} from "./journey-gate.mjs";

const play = (scenario, pass, extra = {}) => ({ scenario, pass, ...extra });

test("a journey blocks releases only after it has passed in two runs", () => {
  const once = [[play("a", true), play("b", true)]];
  assert.deepEqual([...graduated(once)], []);
  const twice = [...once, [play("a", true), play("b", false)]];
  assert.deepEqual([...graduated(twice)], ["a"]);
});

test("a run counts as passed only when every play that ran passed", () => {
  const runs = [
    [play("a", true), play("a", false)],
    [play("a", true), play("a", true, { infra: true, pass: false })],
    [play("a", true)],
  ];
  // Run one had a failed play; run two's environment failure did not decide it.
  assert.deepEqual([...graduated(runs)], ["a"]);
  assert.deepEqual([...graduated(runs.slice(0, 2))], []);
});

test("history is read from each run's results file and --bench files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journey-gate-"));
  try {
    for (const [file, rows] of [
      ["gate-1/simulated/results.jsonl", [play("a", true)]],
      ["2026-11-29-abcd1234-simulated.jsonl", [play("a", true)]],
      ["gate-2/notes.txt", [play("a", true)]],
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(
        path.join(dir, file),
        `${rows.map((row) => JSON.stringify(row)).join("\n")}\nnot json\n`,
      );
    }
    const runs = readHistory(dir);
    assert.equal(runs.length, 2);
    assert.deepEqual([...graduated(runs)], ["a"]);
    assert.deepEqual(readHistory(path.join(dir, "missing")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a server error the app itself answered is a product failure, an edge error is not", () => {
  assert.equal(serverFailure(500, "application/json; charset=utf-8"), "product");
  assert.equal(serverFailure(500, "text/html"), "environment");
  assert.equal(serverFailure(502, "application/json"), "environment");
  assert.equal(serverFailure(429, "application/json"), "environment");
  assert.equal(serverFailure(undefined, undefined), "environment");
  assert.equal(serverFailure(400, "application/json"), undefined);
  assert.equal(serverFailure(200, "application/json"), undefined);
});

test("a play with no verdict is not run only when the environment broke it", () => {
  class EnvironmentError extends Error {}
  const environment = (error) => error instanceof EnvironmentError;
  assert.equal(playNotRun({ score: 3 }, undefined, environment), false);
  assert.equal(playNotRun(undefined, new EnvironmentError("502"), environment), true);
  assert.equal(playNotRun(undefined, new Error("threads/send 500: boom"), environment), false);
  assert.equal(playNotRun(undefined, undefined, environment), true);
});

const chat = (...steps) => [
  { messages: steps.map(([label, failed]) => ({ steps: [{ label, failed }] })) },
];

test("a tool is broken in a play only when it failed there and never worked", () => {
  const tools = brokenTools(
    chat(
      ["Delegate work", true],
      ["Delegate work", true],
      ["Web search", true],
      ["Web search", false],
    ),
  );
  assert.deepEqual([...tools], ["Delegate work"]);
  assert.deepEqual([...brokenTools(chat(["Memory", false]))], []);
});

test("the gate stops on one tool broken in two journeys, not on one journey's failure", () => {
  const one = new Map([
    ["a", new Set(["Delegate work"])],
    ["b", new Set(["Web search"])],
  ]);
  assert.deepEqual(sharedBrokenTools(one), []);
  const two = new Map([...one, ["c", new Set(["Delegate work"])]]);
  assert.deepEqual(sharedBrokenTools(two), [{ tool: "Delegate work", journeys: ["a", "c"] }]);
});

test("a play counts only when the environment check before and after its batch passed", () => {
  const rows = [
    play("canary", true, { batch: 0 }),
    play("a", false, { batch: 1 }),
    play("b", true, { batch: 1 }),
    play("c", false, { batch: 2 }),
  ];
  // Batch 1 ran on a healthy environment; a check during batch 2 found it broken mid-run.
  const checks = [
    { batch: -1, closes: true, ok: true },
    { batch: 0, closes: true, ok: true },
    { batch: 1, closes: true, ok: true },
    { batch: 2, ok: false },
  ];
  const counted = countedPlays(rows, checks);
  assert.deepEqual(
    counted.map((row) => [row.scenario, Boolean(row.environmentFault)]),
    [
      ["canary", false],
      ["a", false],
      ["b", false],
      ["c", true],
    ],
  );
  const fault = counted[3];
  assert.equal(fault.pass, false);
  assert.equal(fault.infra, true);
  assert.equal(fault.failures[0], "environment fault (not counted)");
  // The fault is not a product failure: graduation and blocking ignore it.
  assert.deepEqual([...graduated([counted, counted])].sort(), ["b", "canary"]);
  // A batch with no closing check (the run stopped before it) does not count either.
  assert.equal(countedPlays([play("d", true, { batch: 3 })], checks)[0].environmentFault, true);
  // A healthy check during a batch does not close it.
  const open = [{ batch: -1, closes: true, ok: true }, { batch: 0, ok: true }];
  assert.equal(countedPlays([play("e", true, { batch: 0 })], open)[0].environmentFault, true);
});
