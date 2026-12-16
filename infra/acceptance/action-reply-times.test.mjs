import assert from "node:assert/strict";
import test from "node:test";
import { actionReplyTimes, activeGroupsOf, unfollowAll, watchFrom } from "./real-user-session.mjs";

test("87d11c30 main-to-role times exclude unrelated outputs, including a late output from an old run in the same role", async () => {
  const at = (clock) => "2026-11-30T" + clock + "Z";
  const time = (clock) => Date.parse(at(clock));
  const text = (body) => ({ kind: "text", text: body });
  const bot = (clock, sources, blocks, runId) => ({
    role: "bot",
    createdAt: at(clock),
    requestMessageIds: sources,
    blocks,
    runId,
  });
  const main = "recruiting-global-sample",
    role = "role-sample",
    other = "role-elsewhere";
  const original = { role: "user", seq: 0, id: "original", blocks: [text("draft")] };
  const newer = { role: "user", seq: 17, id: "revision", blocks: [text("the same wording")] };
  const pages = {
    [main]: [
      original,
      bot("17:31:29.744", ["original"], [text("Open the role?")], "initial"),
      bot(
        "17:32:04.553",
        ["original", "answer", "card"],
        [{ kind: "role_link", groupId: role, title: "Role" }],
        "after-confirm",
      ),
      bot("17:32:12.871", ["original", "answer", "card"], [text("Opened")], "after-confirm"),
      bot("17:31:57.100", ["different-question"], [text("Unrelated old run")], "old-main"),
    ],
    [role]: [
      bot("17:32:20.960", ["copied-answer", "answer", "card"], [text("Role draft")], "native-role"),
      newer,
      bot("17:32:50.368", ["revision"], [text("Revised")], "revised-role"),
      bot("17:32:43.700", ["old-request"], [text("Earlier role run finished late")], "old-role"),
      bot(
        "17:32:44.001",
        ["revision"],
        [{ kind: "bot_message_received", text: "private" }],
        "revised-role",
      ),
      { ...bot("17:32:44.002", ["revision"], [text("internal")], "revised-role"), internal: true },
      bot("17:32:55.000", ["unrelated"], [text("Later unrelated result")], "other-role-run"),
    ],
    [other]: [
      bot(
        "17:31:57.010",
        ["different-question"],
        [{ kind: "role_link", groupId: "irrelevant", title: "Other" }],
        "unrelated",
      ),
      bot("17:32:52.300", ["elsewhere"], [text("Other role response")], "overlap"),
    ],
  };
  const groupReads = [];
  let paged = false;
  const later = bot("17:32:58.500", ["unrelated"], [text("More unrelated work")], "sibling");
  const rpc = async (route, input) => {
    if (route === "groups/page") return { items: [{ id: main }, { id: other }], nextOffset: null };
    if (route === "threads/head") return new Promise(() => {});
    assert.equal(route, "threads/messages");
    assert.equal(input.includeReplySources, true);
    assert.equal(input.includePeerRuns, undefined);
    groupReads.push(input.groupId);
    if (paged && input.before === undefined) return { messages: [later], olderCursor: 99 };
    return { messages: pages[input.groupId], olderCursor: null };
  };
  try {
    assert.deepEqual(
      await actionReplyTimes(rpc, time("17:31:56.959"), [{ groupId: main, cardId: "card" }]),
      {
        firstSeconds: 7.594,
        firstTextSeconds: 15.912,
        doneSeconds: 24.001,
      },
    );
    assert(
      groupReads.includes(role),
      "follow the authenticated role card before the sidebar refreshes",
    );
    paged = true;
    assert.deepEqual(
      await actionReplyTimes(rpc, time("17:31:56.959"), [{ groupId: main, cardId: "card" }]),
      {
        firstSeconds: 7.594,
        firstTextSeconds: 15.912,
        doneSeconds: 24.001,
      },
    );
    paged = false;
    groupReads.length = 0;
    assert.deepEqual(
      await actionReplyTimes(rpc, time("17:32:43.556"), [{ groupId: role, seq: 17 }]),
      {
        firstSeconds: 6.812,
        firstTextSeconds: 6.812,
        doneSeconds: 6.812,
      },
    );
    assert.deepEqual(groupReads, [role]);
    assert.deepEqual(
      await actionReplyTimes(rpc, time("17:32:43.556"), [{ groupId: role, seq: 999 }]),
      {
        firstSeconds: null,
        firstTextSeconds: null,
        doneSeconds: null,
      },
    );
  } finally {
    unfollowAll(rpc);
  }
});


test("the recruiter's next decision includes a newly opened role even while the sidebar poll is cached", async () => {
  const main = { id: "recruiting-global-test" };
  const role = { id: "role-new", needsInput: true };
  const groups = [main];
  let reads = 0;
  const rpc = async (route) => {
    if (route === "threads/head") return new Promise(() => {});
    assert.equal(route, "groups/page");
    reads++;
    return { items: [...groups], nextOffset: null };
  };
  try {
    watchFrom(rpc, Date.now());
    assert.deepEqual(await activeGroupsOf(rpc), [main]);
    groups.push(role);
    assert.deepEqual(await activeGroupsOf(rpc, { refresh: true }), [main, role]);
    assert.deepEqual(await activeGroupsOf(rpc), [main, role]);
    assert.equal(reads, 2);
  } finally {
    unfollowAll(rpc);
  }
});

test("a card answered after its paused call ended is linked through the recruiter's answer message (t16 12-16)", async () => {
  const at = (clock) => "2026-12-16T" + clock + "Z";
  const role = "role-sample";
  const messages = [
    { role: "bot", id: "card", createdAt: at("21:53:30.000"), blocks: [{ kind: "ask", status: "answered" }] },
    { role: "user", id: "answer", replyToMessageId: "card", createdAt: at("21:53:50.490"), blocks: [{ kind: "text", text: "Keep counting them" }] },
    { role: "bot", id: "list", createdAt: at("21:53:51.399"), requestMessageIds: [], blocks: [{ kind: "text", text: "1 person this round" }] },
    { role: "bot", id: "reply", createdAt: at("21:53:58.771"), requestMessageIds: ["answer"], blocks: [{ kind: "text", text: "Understood" }] },
  ];
  const rpc = async (route) => {
    assert.equal(route, "threads/messages");
    return { messages, olderCursor: null };
  };
  const times = await actionReplyTimes(rpc, Date.parse(at("21:53:49.829")), [{ groupId: role, cardId: "card" }]);
  assert.equal(times.firstSeconds, 8.942);
});
