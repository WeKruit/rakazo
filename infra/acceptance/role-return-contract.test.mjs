import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./product-role-return.mjs", import.meta.url), "utf8");
const fixture = readFileSync(
  new URL("./fixtures/recruiting-instruction-delivery.mjs", import.meta.url),
  "utf8",
);
const threads = readFileSync(
  new URL("../../apps/api/src/routes/conversations/threads.ts", import.meta.url),
  "utf8",
);

test("the role-return simulation imports the conversation session interface", () => {
  assert.match(source, /packages\/domain\/conversations\/session-inputs\.ts/);
  assert.match(fixture, /packages\/domain\/conversations\/session-inputs\.ts/);
  assert.doesNotMatch(source, /packages\/db\/src\/session-inputs\.ts/);
  assert.doesNotMatch(fixture, /packages\/db\/src\/session-inputs\.ts/);
  assert.match(source, /wakeSessions\(\{ jobs: app\.jobs \}/);
});

test("the role-return simulation calls procedures the threads route still exposes", () => {
  for (const name of ["answer", "send", "stop", "get", "messages"]) {
    assert.match(source, new RegExp(`threads/${name}`));
    assert.match(threads, new RegExp(`${name}:`));
  }
});
