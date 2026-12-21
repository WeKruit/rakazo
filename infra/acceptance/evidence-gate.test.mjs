import assert from "node:assert/strict";
import test from "node:test";
import {
  foreignReadAfterSelf,
  isolationGate,
  keepFirstFailure,
  sampleCoverage,
} from "./evidence-gate.mjs";

test("a 500, a missing self-read, or a 1/2 sample does not pass", () => {
  assert.equal(foreignReadAfterSelf({ selfStatus: 500, selfEmpty: true }).status, "product_fail");
  assert.equal(
    foreignReadAfterSelf({ selfStatus: 200, selfEmpty: true, foreignStatus: 404 }).status,
    "uncovered",
  );
  assert.equal(
    foreignReadAfterSelf({ selfStatus: 200, selfEmpty: true, naReason: "no rows of this kind exist" }).exitCode,
    0,
  );
  assert.equal(foreignReadAfterSelf({ selfStatus: 200, selfEmpty: false, foreignStatus: 404 }).status, "pass");
  assert.equal(sampleCoverage(1, 2).detail, "1/2");
  assert.equal(sampleCoverage(1, 2).exitCode, 1);
  assert.equal(sampleCoverage(2, 2).status, "pass");
  const gate = isolationGate({
    checks: [],
    unexercised: [],
    samples: [{ ran: 1, required: 2 }],
  });
  assert.equal(gate.status, "product_fail");
  assert.notEqual(gate.exitCode, 0);
  const kept = keepFirstFailure([
    { status: "product_fail", exitCode: 1, detail: "first" },
    { status: "pass", exitCode: 0 },
  ]);
  assert.equal(kept.status, "product_fail");
  assert.equal(kept.kept, "first");
});

test("an early pass cannot hide a failure in a later parallel attempt", () => {
  const pass = { status: "pass", exitCode: 0 };
  const failure = { status: "product_fail", exitCode: 1, detail: "second" };
  const kept = keepFirstFailure([pass, failure, pass]);
  assert.equal(kept.detail, "second");
  assert.equal(kept.exitCode, 1);
  assert.deepEqual(kept.later, [pass]);
});
