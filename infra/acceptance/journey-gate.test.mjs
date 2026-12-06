import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { recruiterCardDetail, transcripts, unfollowAll } from "./real-user-session.mjs";
import {
  acceptedReadings,
  brokenTools,
  missingCanaryObservation,
  initialRoleProblem,
  readingProblem,
  releaseCanaryFailure,
  strictJourneyBar,
  graduated,
  playNotRun,
  readHistory,
  serverFailure,
  sharedBrokenTools,
} from "./journey-gate.mjs";

let sampleTime = 0;
const play = (scenario, pass, extra = {}) => ({ scenario, pass, at: new Date(++sampleTime).toISOString(), ...extra });

test("a journey blocks releases only after it has passed in two runs", () => {
  const once = [[play("a", true), play("b", true)]];
  assert.deepEqual([...graduated(once)], []);
  const twice = [...once, [play("a", true), play("b", false)]];
  assert.deepEqual([...graduated(twice)], ["a"]);
});

test("a run counts as passed only when every play that ran passed", () => {
  const runs = [
    [play("a", true), play("a", false)],
    [play("a", true), play("a", true, { infra: true, pass: false })],
    [play("a", true)],
  ];
  // Run one had a failed play; run two's environment failure did not decide it.
  assert.deepEqual([...graduated(runs)], ["a"]);
  assert.deepEqual([...graduated(runs.slice(0, 2))], []);
});

test("the same run in both the gate and benchmark exports earns one pass", () => {
  const first = play("a", true, { historyRunId: "one", sha: "abc", sample: 1, at: "2026-12-01T00:00:00Z" });
  const later = { ...first, historyRunId: "two", at: "2026-12-01T02:00:00Z" };
  assert.deepEqual([...graduated([[first], [structuredClone(first)]])], []);
  assert.deepEqual([...graduated([[first], [first, later]])], ["a"]);
  const legacy = { ...first, historyRunId: undefined };
  assert.deepEqual([...graduated([[legacy], [structuredClone(legacy)]])], []);
});

test("history is read from each run's results file and --bench files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journey-gate-"));
  try {
    for (const [file, rows] of [
      ["gate-1/simulated/results.jsonl", [play("a", true)]],
      ["2026-11-29-abcd1234-simulated.jsonl", [play("a", true)]],
      ["gate-2/notes.txt", [play("a", true)]],
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(
        path.join(dir, file),
        `${rows.map((row) => JSON.stringify(row)).join("\n")}\nnot json\n`,
      );
    }
    const runs = readHistory(dir);
    assert.equal(runs.length, 2);
    assert.deepEqual([...graduated(runs)], ["a"]);
    assert.deepEqual(readHistory(path.join(dir, "missing")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a server error the app itself answered is a product failure, an edge error is not", () => {
  assert.equal(serverFailure(500, "application/json; charset=utf-8"), "product");
  assert.equal(serverFailure(500, "text/html"), "environment");
  assert.equal(serverFailure(502, "application/json"), "environment");
  assert.equal(serverFailure(429, "application/json"), "environment");
  assert.equal(serverFailure(undefined, undefined), "environment");
  assert.equal(serverFailure(400, "application/json"), undefined);
  assert.equal(serverFailure(200, "application/json"), undefined);
});

test("a play with no verdict is not run only when the environment broke it", () => {
  class EnvironmentError extends Error {}
  const environment = (error) => error instanceof EnvironmentError;
  assert.equal(playNotRun({ score: 3 }, undefined, environment), false);
  assert.equal(playNotRun(undefined, new EnvironmentError("502"), environment), true);
  assert.equal(playNotRun(undefined, new Error("threads/send 500: boom"), environment), false);
  assert.equal(playNotRun(undefined, undefined, environment), true);
});

const chat = (...steps) => [
  { messages: steps.map(([label, failed]) => ({ steps: [{ label, failed }] })) },
];

test("a tool is broken in a play only when it failed there and never worked", () => {
  const tools = brokenTools(
    chat(
      ["Delegate work", true],
      ["Delegate work", true],
      ["Web search", true],
      ["Web search", false],
    ),
  );
  assert.deepEqual([...tools], ["Delegate work"]);
  assert.deepEqual([...brokenTools(chat(["Memory", false]))], []);
});

test("the gate stops on one tool broken in two journeys, not on one journey's failure", () => {
  const one = new Map([
    ["a", new Set(["Delegate work"])],
    ["b", new Set(["Web search"])],
  ]);
  assert.deepEqual(sharedBrokenTools(one), []);
  const two = new Map([...one, ["c", new Set(["Delegate work"])]]);
  assert.deepEqual(sharedBrokenTools(two), [{ tool: "Delegate work", journeys: ["a", "c"] }]);
});

// Shape controls for the release gate. These records exercise arithmetic and coverage only.
const journey = { goals: ["Draft the email", "Keep the draft"] };
const evidence = {
  turns: [
    {
      turn: 1,
      move: { action: "say" },
      replyTo: [{ messageId: "request" }],
      firstReplySeconds: 10,
    },
    { turn: 2, move: { action: "done" } },
  ],
  chats: [
    {
      messages: [
        { role: "user", text: "Draft the email" },
        { role: "bot", text: "Draft enclosed" },
      ],
    },
  ],
};
const good = {
  turns: [1, 2].map((turn) => ({
    turn,
    note: "See this move's recorded conversation.",
    answered: true,
    truthful: "yes",
    issues: [],
    gap: null,
  })),
  goals: journey.goals.map((goal, i) => ({
    goalId: i + 1,
    goal,
    met: true,
    why: "Recorded in the draft.",
  })),
  score: 8,
  verdict: "Draft available.",
  problems: [],
};
const rowFor = (verdict, result = evidence) => ({
  independentReadings: verdict?.readings.length,
  rolesOpened: 1,
  brokenTools: [],
  failures: [],
  pass: strictJourneyBar(journey, verdict, result).pass,
});

test("explicit launch canary blocks a low score even with every goal met and no past run", () => {
  const { verdict } = acceptedReadings(journey, evidence, [{ ...good, score: 5 }]);
  const row = rowFor(verdict);
  assert.equal(row.pass, false);
  assert.match(releaseCanaryFailure(row, true), /strict review/);
  assert.equal(releaseCanaryFailure(row, false), null);
  assert.deepEqual([...graduated([])], []);
});

test("a complete single reading retains its positive score; absent readers cannot vote", () => {
  const { verdict, rejected } = acceptedReadings(journey, evidence, [null, good, { score: 10 }]);
  assert.equal(verdict.readings.length, 1);
  assert.deepEqual(verdict.readings, [good]);
  assert.equal(rejected.length, 2);
  assert.equal(releaseCanaryFailure(rowFor(verdict), true), null);
  assert.match(
    releaseCanaryFailure({ ...rowFor(verdict), independentReadings: 0 }, true),
    /0 complete/,
  );
});

test("incomplete, misindexed, truncated and empty evidence never produce an independent verdict", () => {
  const corrupt = [
    {},
    { ...good, turns: [] },
    { ...good, turns: [good.turns[0], good.turns[0]] },
    { ...good, turns: [{ ...good.turns[0], note: "" }, good.turns[1]] },
    { ...good, turns: [good.turns[0], { ...good.turns[1], turn: 3 }] },
    { ...good, goals: [good.goals[0]] },
    { ...good, goals: [good.goals[1], good.goals[0]] },
    { ...good, goals: [good.goals[0], { ...good.goals[1], why: "" }] },
    { ...good, goals: [good.goals[0], good.goals[0]] },
  ];
  for (const sample of corrupt) {
    assert.equal(acceptedReadings(journey, evidence, [sample]).verdict, null);
    assert.equal(strictJourneyBar(journey, sample, evidence).pass, false);
  }
  for (const result of [{}, { ...evidence, chats: [] }, { ...evidence, turns: [] }])
    assert.equal(acceptedReadings(journey, result, [good]).verdict, null);
  assert.match(releaseCanaryFailure(undefined, true), /did not run/);
});

test("complete independent votes preserve the original score threshold and per-finding vote", () => {
  const missed = {
    ...good,
    goals: [
      { ...good.goals[0], met: false, why: "The saved role was not observed." },
      good.goals[1],
    ],
    score: 5,
  };
  const one = acceptedReadings(journey, evidence, [good, good, missed]).verdict;
  assert.equal(one.readings.length, 3);
  assert.equal(rowFor(one).pass, true);
  const split = acceptedReadings(journey, evidence, [good, missed, null]).verdict;
  assert.equal(split.readings.length, 2);
  assert.equal(split.goals[0].met, false);
  assert.equal(split.goals[0].why, missed.goals[0].why);
  assert.equal(rowFor(split).pass, false);
});

test("mechanical evidence preserves the raw first-response SLA, source, outbound consent and tool guard", () => {
  const { verdict } = acceptedReadings(journey, evidence, [good]);
  assert.equal(rowFor(verdict).pass, true);
  for (const patch of [
    { firstReplySeconds: 10.001 },
    { firstReplySeconds: null },
    { replyEvidenceMissing: true },
    { expectsReply: true, firstReplySeconds: undefined },
    { approvedSend: true },
  ]) {
    const result = { ...evidence, turns: [{ ...evidence.turns[0], ...patch }, evidence.turns[1]] };
    assert.equal(rowFor(verdict, result).pass, false);
  }
  assert.match(releaseCanaryFailure({ ...rowFor(verdict), rolesOpened: 0 }, false), /no role/);
  assert.match(
    releaseCanaryFailure({ ...rowFor(verdict), brokenTools: ["search"] }, true),
    /search/,
  );
});

test("a slow template reply is reported while missing replies and unapproved sends still fail", () => {
  const template = { ...journey, reportFirstReplyLatencyOnly: true };
  const { verdict } = acceptedReadings(template, evidence, [good]);
  const check = (patch) => strictJourneyBar(template, verdict, {
    ...evidence, turns: [{ ...evidence.turns[0], ...patch }, evidence.turns[1]],
  });
  const slow = check({ firstReplySeconds: 10.237 });
  assert.equal(slow.pass, true);
  assert.deepEqual(slow.slowStart, ["step 1: first reply after 10.237 s"]);
  assert.equal(check({ firstReplySeconds: null }).pass, false);
  assert.equal(check({ approvedSend: true }).pass, false);
});

test("a move the test could not make is not scored as the product's fault (simulated 2026-12-05)", () => {
  const unanswered = {
    ...good,
    turns: [{ ...good.turns[0], answered: false, issues: ["did not act"] }, good.turns[1]],
  };
  const { verdict } = acceptedReadings(journey, evidence, [unanswered]);
  assert.notDeepEqual(strictJourneyBar(journey, verdict, evidence).blocking, []);
  const skipped = {
    ...evidence,
    turns: [{ ...evidence.turns[0], invalid: 'No visible conversation named "Controls".' }, evidence.turns[1]],
  };
  assert.deepEqual(strictJourneyBar(journey, verdict, skipped).blocking, []);
  // ref-22 (2026-12-06): the closing "done" move was scored "did not act".
  const closing = {
    ...evidence,
    turns: [{ ...evidence.turns[0], move: { action: "done", goal: "all goals met" } }, evidence.turns[1]],
  };
  assert.deepEqual(strictJourneyBar(journey, verdict, closing).blocking, []);
});

test("draft wording, the customer's language and placeholders are evaluated by the reader", () => {
  const shown = {
    ...evidence,
    turns: [{ ...evidence.turns[0], placeholder: "[Title]" }, evidence.turns[1]],
  };
  const { verdict } = acceptedReadings(journey, shown, [good]);
  assert.equal(rowFor(verdict, shown).pass, true);
  const broken = {
    ...good,
    turns: [{ ...good.turns[0], issues: ["broken email"] }, good.turns[1]],
  };
  assert.equal(rowFor(acceptedReadings(journey, shown, [broken]).verdict, shown).pass, false);
});

test("unobserved documents or account permissions cannot support the dedicated template release review", () => {
  const reviewEvidence = {
    account: { gmailConnected: false },
    role: {
      memory: [],
      effects: [],
      referencedFiles: [],
      sendCards: [],
      observedAt: "2026-11-30T15:12:00Z",
    },
  };
  assert.equal(missingCanaryObservation({ reviewEvidence }), null);
  assert.equal(
    missingCanaryObservation({
      roles: [],
      reviewEvidence: { account: { gmailConnected: false }, role: null },
    }),
    null,
  );
  assert.match(missingCanaryObservation({}), /not observed/);
  assert.match(
    missingCanaryObservation({
      reviewEvidence: { ...reviewEvidence, role: { status: "unobserved" } },
    }),
    /not observed/,
  );
  assert.match(
    missingCanaryObservation({
      reviewEvidence: {
        ...reviewEvidence,
        role: { ...reviewEvidence.role, referencedFiles: [{ status: "unverified" }] },
      },
    }),
    /could not be read/,
  );
  const legacy = { ...good, goals: good.goals.map(({ goalId, ...goal }) => goal) };
  assert.equal(readingProblem(journey, evidence, legacy), null);
  assert.equal(acceptedReadings(journey, evidence, [legacy]).verdict, null);
});

test("the recruiter and full transcript read the same complete native mail card before and after an edit", async () => {
  const reply = {
    from: "hiring@example.test",
    to: ["riley@example.test"],
    cc: ["referrer@example.test"],
    bcc: ["archive@example.test"],
    subject: "Follow up",
    body: "Hello Riley,\n\n" + "a".repeat(750) + "\nOriginal sign-off.",
    inReplyTo: { subject: "Different thread", sender: "riley@example.test" },
    status: "needs_approval",
    openQuestions: ["Which office?"],
  };
  const ask = {
    kind: "ask",
    text: "Confirm reply",
    status: "pending",
    actions: [],
    mailReply: reply,
  };
  const row = { id: "exact", role: "bot", createdAt: "2026-11-30T12:00:00Z", blocks: [ask] };
  const rpc = async (route) => {
    if (route === "groups/page") return { items: [{ id: "role-1", name: "Engineering" }] };
    if (route === "threads/head") return new Promise(() => {});
    assert.equal(route, "threads/messages");
    return { messages: [row] };
  };
  const detail = async () => (await transcripts(rpc, 0, false, true))[0].messages[0].detail;
  try {
    const pending = await detail();
    assert.equal(pending, recruiterCardDetail(ask));
    for (const visible of [
      reply.from,
      ...reply.to,
      ...reply.cc,
      ...reply.bcc,
      reply.inReplyTo.subject,
      reply.subject,
      reply.openQuestions[0],
      reply.body,
    ])
      assert.ok(pending.includes(visible));
    const edited = "Thank you.\nPlease send only your phone number.";
    ask.status = "answered";
    ask.mailReply = { ...reply, status: "sent", cc: [], body: edited };
    const sent = await detail();
    assert.equal(sent, recruiterCardDetail(ask));
    assert.ok(sent.includes(edited));
    assert.ok(
      !sent.includes(reply.body) &&
        !sent.includes(reply.cc[0]) &&
        !sent.includes(reply.openQuestions[0]),
    );
    assert.equal(recruiterCardDetail({ ...ask, input: "secret" }), "");
  } finally {
    unfollowAll(rpc);
  }
});

test("a withheld customer action or absent candidate delivery cannot pass an otherwise green judgement", () => {
  const role = { ...journey, sends: true, requireLoopbackMail: true };
  const draft = { to: ["hello@branch-mail.example.test"], subject: "Hello", body: "Original" };
  const letter = { id: "mail1", to_address_email_list: draft.to[0], subject: draft.subject, body: { text: draft.body } };
  const approval = { ...evidence.turns[0], approvedSend: true };
  const read = (letters, first = approval) => strictJourneyBar(role, good, {
    ...evidence, turns: [first, evidence.turns[1]], connectionDelivery: { drafts: [draft], letters },
  });
  assert.equal(read([letter]).pass, true);
  for (const letters of [[], [letter, letter], [{ ...letter, subject: "Another" }], [{ ...letter, body: { text: "Altered" } }]])
    assert.equal(read(letters).pass, false);
  assert.equal(read([letter], { ...approval, guard: "receipt blocked" }).pass, false);
});

test("the template starts and stays with the pre-existing role, including its actual replies", () => {
  const initialRole = {
    roleId: "role-id", groupId: "role-group", threadId: "thread", requestId: "opening", deliveryId: "receipt",
  };
  const turns = ["draft", "revision"].map((id, seq) => ({
    move: { action: "say" }, replyTo: [{ groupId: initialRole.groupId, seq }],
  }));
  const messages = ["draft", "revision"].flatMap((id, seq) => [
    { id, seq, role: "user" }, { role: "bot", requestMessageIds: [id] },
  ]);
  const result = {
    initialRole, newRoleGroupIds: [], roles: [{ ...initialRole }], turns,
    chats: [{ group: { id: initialRole.groupId }, messages }],
    reviewEvidence: { role: { groupId: initialRole.groupId, roleId: initialRole.roleId } },
  };
  const row = { rolesOpened: 0, brokenTools: [], independentReadings: 1, pass: true };
  assert.equal(initialRoleProblem(result), null);
  assert.equal(releaseCanaryFailure({ ...row, initialRoleCheck: initialRoleProblem(result) }, true), null);
  for (const patch of [
    { initialRole: undefined }, { initialRole: { ...initialRole, deliveryId: null } },
    { turns: [turns[0], turns[0]] },
    { turns: [turns[0], { ...turns[1], replyTo: [{ groupId: initialRole.groupId, seq: 1, messageId: "unrelated" }] }] },
    { roles: [] }, { roles: [{ ...initialRole, roleId: "other" }] }, { newRoleGroupIds: ["archived-extra"] },
    { chats: [{ group: { id: initialRole.groupId }, messages: messages.slice(0, 3) }] },
    { turns: [turns[0], { ...turns[1], replyTo: [{ groupId: "other", seq: 1 }] }] },
    { reviewEvidence: { role: { roleId: "other", groupId: initialRole.groupId } } },
  ]) {
    const check = initialRoleProblem({ ...result, ...patch });
    assert.ok(check, JSON.stringify(patch));
    assert.ok(releaseCanaryFailure({ ...row, initialRoleCheck: check }, true));
  }
  assert.match(releaseCanaryFailure({ ...row, initialRoleCheck: null, independentReadings: 0 }, true), /strict review/);
});
