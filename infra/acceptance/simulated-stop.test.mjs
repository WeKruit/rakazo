import assert from "node:assert/strict";
import test from "node:test";
import { composerChat, roleForStop } from "./simulated-ui.mjs";

test("an unaddressed browser message stays in the visible conversation, including a new empty role", () => {
  const role = { id: "c3636bfd-636d-4cb0-bb74-e38675996f25", name: "New role" };
  const main = { id: "recruiting-global-one", name: "Kruit" };
  const groups = [main, { ...role, id: "role-other" }, role];
  const screen = { chatComposerVisible: true, url: "/app/g/" + role.id + "?view=conversation" };
  assert.equal(composerChat(screen, groups), role);
  assert.equal(composerChat({ ...screen, url: "/app/g/" + main.id }, groups), main);
  assert.equal(composerChat({ ...screen, chatComposerVisible: false }, groups), undefined);
  assert.equal(composerChat({ ...screen, url: "/app?view=contacts" }, groups), undefined);
  assert.throws(() => composerChat(screen, [main]), /conversation/);
});

test("Stop resolves one intended role even when a different chat is working", () => {
  const main = { id: "recruiting-global", name: "Kruit", working: true };
  const first = { id: "c3636bfd-636d-4cb0-bb74-e38675996f25", roleId: "one", threadId: "thread-a", name: "Shanghai", working: false };
  const second = { id: "role-two", roleId: "two", threadId: "thread-b", name: "London", working: true };
  assert.equal(roleForStop([{ id: "role-other", name: first.name }, first], first.name), first);
  assert.equal(roleForStop([main, first, second], first.name), first);
  assert.equal(roleForStop([main, first, second], second.id), second);
  assert.equal(roleForStop([main, first, second]), null);
  assert.equal(roleForStop([first, { ...second, name:first.name }], first.name), null);
  assert.equal(roleForStop([main, first], "Missing"), null);
  assert.equal(roleForStop([main, first]), first);
});
