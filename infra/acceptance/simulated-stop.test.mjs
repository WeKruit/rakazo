import assert from "node:assert/strict";
import test from "node:test";
import { roleForStop } from "./simulated-ui.mjs";

test("Stop resolves one intended role even when a different chat is working", () => {
  const main = { id: "recruiting-global", name: "Kruit", working: true };
  const first = { id: "role-one", name: "Shanghai", working: false };
  const second = { id: "role-two", name: "London", working: true };
  assert.equal(roleForStop([main, first, second], first.name), first);
  assert.equal(roleForStop([main, first, second], second.id), second);
  assert.equal(roleForStop([main, first, second]), null);
  assert.equal(roleForStop([first, { ...second, name:first.name }], first.name), null);
  assert.equal(roleForStop([main, first], "Missing"), null);
  assert.equal(roleForStop([main, first]), first);
});
