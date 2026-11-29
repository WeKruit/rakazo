import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCardDeadlines } from "./card-deadlines.mjs";

test("live card regression: a waiting card shows no deadline", () => {
  const run = { id: "run", status: "waiting_input", updatedAt: "2026-10-30T12:00:00.000Z" };
  const snapshot = {
    run,
    messages: [{ runId: "run", blocks: [{ kind: "ask", status: "pending" }] }],
  };
  assert.doesNotThrow(() => assertCardDeadlines(snapshot, []));
  assert.throws(
    () => assertCardDeadlines(snapshot, ["2026-10-31T12:00:00.000Z"]),
    /shows a deadline/,
  );
  assert.throws(
    () => assertCardDeadlines({ ...snapshot, messages: [] }, []),
    /unanswered test card/,
  );
});
