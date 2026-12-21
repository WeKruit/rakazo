import assert from "node:assert/strict";
import test from "node:test";
import { ownedRoleGroups } from "./owned-cleanup.mjs";

test("only a newly opened role tied to this play's recruiter message may be stopped or removed", () => {
  const home = "recruiting-global-account";
  const link = (groupId, openingRequestMessageId) => ({ kind: "role_link", groupId, openingRequestMessageId });
  const record = {
    home,
    previous: new Set(["role-existing"]),
    actions: [{ groupId: home, seq: 10 }, { groupId: "elsewhere", seq: 11 }],
    messages: [
      { role: "user", id: "mine", seq: 10, blocks: [] },
      { role: "user", id: "other", seq: 11, blocks: [] },
      { role: "bot", blocks: [
        link("role-existing", "mine"), link("role-someone-else", "other"),
        link("role-forwarded"), link("role-mine", "mine"), link("role-mine", "mine"),
      ] },
    ],
  };
  assert.deepEqual(ownedRoleGroups(record), ["role-mine"]);
  assert.deepEqual(ownedRoleGroups({ ...record, restored: true }), []);
  assert.deepEqual(ownedRoleGroups({ ...record, actions: [] }), []);
  assert.deepEqual(ownedRoleGroups({ ...record, actions: [{groupId: home, seq: 10, messageId: "other"}] }), []);
});

test("a read of a pre-existing group is never a creation receipt", () => {
  const snapshot = { groupId: "role-existing", threadId: "thread", messages: [] };
  assert.deepEqual(ownedRoleGroups({
    ...snapshot, home: "kruit", previous: new Set(), actions: [{ groupId: "kruit", seq: 1 }],
  }), []);
});

test("a verified template opening predates the conversation snapshot but belongs to this play", () => {
  const prepared = {
    groupId: "role-prepared", clientNonce: "nonce", requestId: "original",
    deliveryId: "delivery", openingReplyId: "receiver",
  };
  const record = { home: "kruit", previous: new Set([prepared.groupId]), actions: [], messages: [], prepared };
  assert.deepEqual(ownedRoleGroups(record), ["role-prepared"]);
  assert.deepEqual(ownedRoleGroups({ ...record, prepared: { groupId: "role-prepared" } }), []);
  assert.deepEqual(ownedRoleGroups({ ...record, restored: true }), []);
});
