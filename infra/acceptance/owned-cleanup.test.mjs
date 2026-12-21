import assert from "node:assert/strict";
import test from "node:test";
import { cleanupOwned, createOwned, rememberCreated } from "./owned-cleanup.mjs";

test("session A cleanup never stops or denies session B", async () => {
  const a = createOwned("session-a");
  rememberCreated(a, "recruiting/newRole", { id: "role-a", threadId: "thread-a" });
  rememberCreated(a, "threads/send", { messageId: "card-a", runId: "run-a" });
  const b = createOwned("session-b");
  rememberCreated(b, "recruiting/newRole", { id: "role-b", threadId: "thread-b" });
  rememberCreated(b, "threads/send", { messageId: "card-b", runId: "run-b" });
  const touched = [];
  const result = await cleanupOwned(a, {
    holder: "session-a",
    stopGroup: async (id) => touched.push(["stop", id]),
    denyCard: async (id) => touched.push(["deny", id]),
  });
  assert.equal(result.preserved, false);
  const ids = touched.map(([, id]) => id);
  for (const id of ["role-b", "thread-b", "card-b", "run-b"]) assert.equal(ids.includes(id), false);
  assert.ok(ids.includes("role-a"));
  assert.ok(ids.includes("thread-a"));
  const refused = await cleanupOwned(a, { holder: "session-b", stopGroup: async (id) => touched.push(["stop", id]) });
  assert.equal(refused.preserved, true);
  assert.equal(touched.filter(([, id]) => id === "role-b").length, 0);
});
