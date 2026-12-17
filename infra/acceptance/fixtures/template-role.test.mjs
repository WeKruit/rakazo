import assert from "node:assert/strict";
import test from "node:test";
import { JOURNEYS } from "../simulated-journeys.mjs";
import { newRoleGroups, prepareTemplateRole, verifyPreparedRole } from "./template-role.mjs";

test("the setup waits for the receiver's receipt on the opening request made in this account", async () => {
  let request;
  let poll = 0;
  let waited = 0;
  const rpc = async (route, args) => {
    if (route === "onboarding/ensureRecruiting") return { groupId: "recruiting-crew" };
    if (route === "groups/page") return { items: [{ id: "recruiting-crew" }, { id: "recruiting-global-user" }] };
    if (route === "threads/followUp") {
      assert.equal(args.groupId, "recruiting-global-user");
      assert.equal(args.newRole, true);
      request = args;
      return {};
    }
    if (route === "threads/messages") {
      poll++;
      const link = { kind: "role_link", groupId: "role-a", openingRequestMessageId: "original" };
      return { messages: [
        { id: "original", role: "user", blocks: [] },
        { role: "bot", blocks: [{ ...link, openedFromClientNonce: "unrelated", assignmentDeliveryId: "other" }] },
        { role: "bot", blocks: [{ ...link, openedFromClientNonce: request.clientNonce,
          ...(poll === 2 ? { assignmentDeliveryId: "delivered" } : {}) }] },
      ] };
    }
    if (route === "threads/get") {
      assert.equal(args.groupId, "role-a");
      return { threadId: "original-thread" };
    }
    assert.equal(route, "recruiting/getWorkspace");
    assert.equal(args.threadId, "original-thread");
    return { role: { id: "original-role", title: "Data engineer", sourceThreadId: "original-thread" } };
  };
  const initial = await prepareTemplateRole(rpc, { title: "Data engineer", brief: "Remote." }, async () => { waited++; });
  assert.equal(waited, 1);
  assert.equal(initial.roleId, "original-role");
  assert.equal(initial.deliveryId, "delivered");
  assert.equal(initial.requestId, "original");
  assert.equal(initial.clientNonce, request.clientNonce);
});

test("the final inventory detects even an empty or subsequently archived additional recruiting role", async () => {
  const rpc = async (route, { archived, offset, rolesOnly }) => {
    assert.equal(route, "groups/page");
    assert.equal(rolesOnly, true);
    if (archived) return { items: [{ id: "archived-extra" }], nextOffset: null };
    if (offset === 0) return { items: [{ id: "existing" }], nextOffset: 1 };
    return { items: [{ id: "empty-extra" }], nextOffset: null };
  };
  assert.deepEqual(await newRoleGroups(rpc, new Set(["existing"])), ["empty-extra", "archived-extra"]);
});


test("candidate correspondence starts in the same existing role described to the recruiter", () => {
  const journey = JOURNEYS.find(item => item.name === "candidate-interest-original-thread");
  const tag = "unique-tag";
  const { title, brief } = journey.initialRole(tag);
  assert.ok(title.includes(tag));
  assert.ok(journey.facts(["recipient@example.test"], tag).includes(title));
  assert.ok(brief.includes(title));
});

test("an opening is ready only once the receiving role is idle and has answered that original", async () => {
  let polls = 0;
  const role = { groupId: "role-a", requestId: "original" };
  const rpc = async (route, args) => {
    if (route === "groups/page") {
      polls++;
      return { items: polls === 1 ? [] : [{ id: role.groupId, working: polls === 2 }] };
    }
    assert.equal(route, "threads/messages");
    assert.equal(args.includeReplySources, true);
    return { messages: [
      { id: "unrelated", role: "bot", requestMessageIds: ["older"] },
      { id: "hidden", role: "bot", internal: true, requestMessageIds: ["original"] },
      ...(polls === 4 ? [{ id: "reply", role: "bot", requestMessageIds: ["original"] }] : []),
    ] };
  };
  assert.deepEqual(await verifyPreparedRole(rpc, role, async () => {}), { ...role, openingReplyId: "reply" });
  assert.equal(polls, 4);
});

test("an opening also counts as answered when the role replies to its forwarded copy", async () => {
  const role = { groupId: "role-a", requestId: "original" };
  const rpc = async (route) => route === "groups/page"
    ? { items: [{ id: role.groupId }] }
    : { messages: [
        { id: "copy", role: "user", forwardedFromKruit: true },
        { id: "reply", role: "bot", requestMessageIds: ["copy"] },
      ] };
  assert.deepEqual(await verifyPreparedRole(rpc, role, async () => {}), { ...role, openingReplyId: "reply" });
});
