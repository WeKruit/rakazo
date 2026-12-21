import assert from "node:assert/strict";
import test from "node:test";
import { actionReplyTimes, activeGroupsOf, follows, unfollowAll, watchFrom } from "./real-user-session.mjs";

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

test("S4 12-16: the live progress line of a run started for the action is the first usable reply; a run already working is not", async () => {
  const at = (s) => new Date(Date.parse("2026-12-16T21:00:00Z") + s * 1000).toISOString();
  const since = Date.parse(at(0));
  const role = "role-email-lookup";
  const ask = { role: "user", seq: 40, id: "ask", blocks: [{ kind: "text", text: "find their emails" }] };
  const reply = (s, runId) => ({
    role: "bot",
    createdAt: at(s),
    requestMessageIds: ["ask"],
    blocks: [{ kind: "text", text: "Found 3 of 5 emails." }],
    runId,
  });
  const event = (seq, type, runId, createdAt, payload = {}) => ({ seq, type, runId, createdAt, payload });
  let messages = [ask, reply(91, "lookup")];
  // Replayed history (seq ≤ head) and a live event after the stream opens.
  const events = [
    event(38, "run.started", "earlier", at(-60)),
    event(39, "agent.tool.called", "earlier", at(-59), { startedAt: at(-59) }),
    event(41, "run.started", "lookup", at(0.4)),
    event(42, "agent.tool.called", "lookup", at(1.1), { name: "find_emails", startedAt: at(1.0) }),
  ];
  const rpc = async (route, input) => {
    if (route === "threads/head") return { cursor: 42 };
    assert.equal(route, "threads/messages");
    return { messages, olderCursor: null };
  };
  rpc.stream = async function* (route, input, signal) {
    assert.equal(route, "threads/subscribe");
    assert(input.cursor < 38, "a chat opened late replays its recent events");
    yield* events;
    yield event(43, "agent.tool.called", "earlier", at(2), { startedAt: at(2) });
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
  };
  try {
    follows(rpc, [{ id: role }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await actionReplyTimes(rpc, since, [{ groupId: role, seq: 40 }]), {
      firstSeconds: 1,
      firstTextSeconds: 91,
      doneSeconds: 91,
      firstStepSeconds: 1,
    });
    // A steer into a run that was already working: its later steps show earlier work.
    messages = [ask, reply(15, "earlier")];
    assert.deepEqual(await actionReplyTimes(rpc, since, [{ groupId: role, seq: 40 }]), {
      firstSeconds: 15,
      firstTextSeconds: 15,
      doneSeconds: 15,
    });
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

test("liveDX: a retry that fails before any reply belongs only to its own message and role", async () => {
  const since = Date.parse("2026-12-21T13:40:57Z");
  const at = (s) => new Date(since + s * 1000).toISOString();
  const messages = [
    { role: "user", seq: 4, id: "original", createdAt: at(-20) },
    { role: "user", seq: 5, id: "retry", createdAt: at(0) },
    { role: "user", seq: 6, id: "empty", createdAt: at(0) },
  ];
  const rpc = async (route) => {
    if (route === "threads/head") return { cursor: 20 };
    assert.equal(route, "threads/messages");
    return { messages };
  };
  rpc.stream = async function* (_, { groupId }, signal) {
    for (const [id, sourceMessageId] of [["retry", "retry"], ["old", "original"], ["empty", "empty"]]) {
      const runId = groupId + "-" + id;
      yield { type: "run.started", runId, createdAt: at(1), payload: { trigger: "user", sourceMessageId } };
      if (id !== "empty") yield { type: "agent.tool.called", runId, createdAt: at(id === "retry" ? 1.25 : 1.1) };
      yield { type: "run.failed", runId, createdAt: at(2), payload: { error: "Stopped" } };
    }
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
  };
  try {
    follows(rpc, [{ id: "role" }, { id: "other" }]);
    await new Promise(setImmediate);
    const retry = [{ groupId: "role", seq: 5 }];
    const failed = [{ runId: "role-retry", seconds: 2, error: "Stopped" }];
    assert.deepEqual(await actionReplyTimes(rpc, since, [{ groupId: "role", seq: 6 }]), {
      firstSeconds: null, firstTextSeconds: null, doneSeconds: null,
      runFailures: [{ runId: "role-empty", seconds: 2, error: "Stopped" }],
    });
    assert.deepEqual(await actionReplyTimes(rpc, since, retry), {
      firstSeconds: null, firstTextSeconds: null, doneSeconds: null, firstStepSeconds: 1.25, runFailures: failed,
    });
    const reply = (s, runId) => ({
      role: "bot", createdAt: at(s), requestMessageIds: ["retry"], runId,
      blocks: [{ kind: "text", text: "Done" }],
    });
    messages.push(reply(1.5, "role-retry"), reply(4, "next"));
    assert.deepEqual(await actionReplyTimes(rpc, since, retry), {
      firstSeconds: 1.5, firstTextSeconds: 1.5, doneSeconds: 4, firstStepSeconds: 1.25, runFailures: failed,
    });
  } finally {
    unfollowAll(rpc);
  }
});

test("liveCL step 5: a run that failed after only a tool step is a structured failure, and a later retry keeps it", async () => {
  const at = (s) => new Date(Date.parse("2026-12-20T10:00:00Z") + s * 1000).toISOString();
  const since = Date.parse(at(0));
  const role = "role-livecl";
  const ask = { role: "user", seq: 50, id: "ask", blocks: [{ kind: "text", text: "继续找" }] };
  const steps = (s, runId) => ({
    role: "bot", createdAt: at(s), requestMessageIds: ["ask"], runId,
    blocks: [{ kind: "steps", steps: [{ label: "Searching", status: "failed" }] }],
  });
  let messages = [ask, steps(3.6, "first"), steps(9, "second")];
  const event = (seq, type, runId, s, payload = {}) => ({ seq, type, runId, createdAt: at(s), payload });
  const events = [
    event(51, "run.started", "first", 0.3),
    event(52, "agent.tool.called", "first", 3.509, { startedAt: at(3.509) }),
    event(53, "run.failed", "first", 4, { error: "The reply stopped. Try again." }),
    event(54, "run.started", "second", 8),
    event(55, "run.failed", "second", 9.5, { error: "The reply stopped. Try again." }),
    event(56, "run.started", "retry", 30),
    event(57, "agent.tool.called", "retry", 32, { startedAt: at(32) }),
  ];
  const rpc = async (route) => {
    if (route === "threads/head") return { cursor: 50 };
    assert.equal(route, "threads/messages");
    return { messages, olderCursor: null };
  };
  rpc.stream = async function* (route, input, signal) {
    yield* events;
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
  };
  const failed = [
    { runId: "first", seconds: 4, error: "The reply stopped. Try again." },
    { runId: "second", seconds: 9.5, error: "The reply stopped. Try again." },
  ];
  try {
    follows(rpc, [{ id: role }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Keep S4's observed progress separately from a reply the user never received.
    assert.deepEqual(await actionReplyTimes(rpc, since, [{ groupId: role, seq: 50 }]), {
      firstSeconds: null,
      firstTextSeconds: null,
      doneSeconds: null,
      firstStepSeconds: 3.509,
      runFailures: failed,
    });
    // The recruiter's manual retry answers later; the earlier failures stay on the move.
    messages = [...messages, { role: "bot", createdAt: at(40), requestMessageIds: ["ask"], runId: "retry", blocks: [{ kind: "text", text: "找到 3 位" }] }];
    const retried = await actionReplyTimes(rpc, since, [{ groupId: role, seq: 50 }]);
    assert.equal(retried.firstTextSeconds, 40);
    // The failed runs' progress stays reviewable but does not speed up the move; the accepted
    // retry's own progress line still counts as its first reply (S4).
    assert.equal(retried.firstStepSeconds, 3.509);
    assert.equal(retried.firstSeconds, 32);
    assert.deepEqual(retried.runFailures, failed);
  } finally {
    unfollowAll(rpc);
  }
});
